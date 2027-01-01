/** WSL execution-host transport: bootstrap DSH's daemon and expose its stdio channel. */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import v8 from 'node:v8'
import semver from 'semver'
import { decodeWslOutput, WSL_PLUGIN_DIRECTORY } from './core.js'
import { loadInstalledDaemon } from './daemon-artifact.js'
import { resolveWslExecutable, runWsl } from './wsl-command.js'

// Keep lookup results out of command substitution: on some WSL shells that
// substitution was empty despite `type -P` resolving the executable directly.
const PROBE_SCRIPT = 'printf "__DSH_WSL_PROBE_BEGIN__\\nNODE="; type -P node 2>/dev/null || true; printf "\\nHOME=%s\\nRG=" "$HOME"; type -P rg 2>/dev/null || true; printf "\\nPATH=%s\\n__DSH_WSL_PROBE_END__" "$PATH"'
const PROBE_BEGIN = '__DSH_WSL_PROBE_BEGIN__'
const PROBE_END = '__DSH_WSL_PROBE_END__'
const MIN_RIPGREP = '14.0.0'
const DEFAULT_CLOSE_GRACE_MS = 2000
const DEFAULT_OUTPUT_TAIL_BYTES = 8192
const HOST_SERIALIZATION_VERSION = Buffer.from(v8.serialize(undefined))[1]

/** Transport-local failure with a stable code and no Windows credentials in its message. */
export class WslExecHostError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: unknown }} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'WslExecHostError'
    this.code = code
  }
}

/**
 * Generate a preload that bridges a one-step V8 value-serialization version
 * difference between the Electron host and the official Node.js runtime in
 * WSL. DSH's daemon protocol, framing and artifact remain unchanged. A newer
 * decoder reads older frames; only the direction an older decoder cannot read
 * has its two-byte format prefix adjusted. Larger differences are refused by
 * the transport instead of being guessed.
 *
 * @param {number} hostVersion V8 serialization version of the DSH Host.
 * @param {number} daemonVersion V8 serialization version of the WSL Node.js.
 * @returns {string | undefined} preload source, or undefined when no bridge is needed.
 */
export function serializationCompatibilityShim(hostVersion, daemonVersion) {
  if (!Number.isInteger(hostVersion) || !Number.isInteger(daemonVersion)
    || hostVersion < 1 || hostVersion > 255 || daemonVersion < 1 || daemonVersion > 255) {
    throw new RangeError('V8 serialization versions must be bytes')
  }
  if (hostVersion === daemonVersion) return undefined
  if (Math.abs(hostVersion - daemonVersion) !== 1) {
    throw new WslExecHostError('EXEC_HOST_WSL_SERIALIZATION_INCOMPATIBLE', `The DSH Host uses V8 serialization version ${hostVersion}, while WSL Node.js uses version ${daemonVersion}. This plugin only bridges a one-version difference and will not guess compatibility.`)
  }
  if (hostVersion > daemonVersion) {
    return [
      "import v8 from 'node:v8'",
      "import { syncBuiltinESMExports } from 'node:module'",
      `const FROM = ${hostVersion}`,
      `const TO = ${daemonVersion}`,
      'const original = v8.deserialize',
      'v8.deserialize = (value, options) => {',
      '  if (ArrayBuffer.isView(value) && value.byteLength >= 2) {',
      '    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)',
      '    if (bytes[0] === 0xff && bytes[1] === FROM) {',
      '      const copy = Buffer.from(bytes)',
      '      copy[1] = TO',
      '      return original(copy, options)',
      '    }',
      '  }',
      '  return original(value, options)',
      '}',
      'syncBuiltinESMExports()',
      '',
    ].join('\n')
  }
  return [
    "import v8 from 'node:v8'",
    "import { syncBuiltinESMExports } from 'node:module'",
    `const TO = ${hostVersion}`,
    'const original = v8.serialize',
    'v8.serialize = (value) => {',
    '  const bytes = original(value)',
    `  bytes[1] = TO`,
    '  return bytes',
    '}',
    'syncBuiltinESMExports()',
    '',
  ].join('\n')
}

function describe(result) {
  const stderr = decodeWslOutput(result.stderr ?? Buffer.alloc(0)).trim()
  const bounded = stderr.length > 2000 ? `${stderr.slice(0, 2000)}…` : stderr
  return `${result.exitCode === null ? `terminated by ${String(result.signal)}` : `exited with code ${result.exitCode}`}${bounded === '' ? '' : `: ${bounded}`}`
}

/**
 * Read NODE, HOME and optional RG from one login shell. Login banners may
 * surround the markers, so only the marked block is interpreted.
 *
 * @param {Uint8Array} bytes
 * @returns {{ nodePath: string, home: string, loginPath: string, rgPath?: string }}
 */
export function parseProbeOutput(bytes) {
  // The probe is produced by a Linux command and is UTF-8. The UTF-16LE
  // heuristic is only for wsl.exe's own administration tables.
  const text = Buffer.from(bytes).toString('utf8')
  const begin = text.lastIndexOf(PROBE_BEGIN)
  const end = begin < 0 ? -1 : text.indexOf(PROBE_END, begin + PROBE_BEGIN.length)
  if (begin < 0 || end < begin) {
    throw new WslExecHostError('EXEC_HOST_WSL_PROBE_FAILED', 'The WSL login environment did not return the expected Node.js probe.')
  }
  const fields = new Map()
  for (const line of text.slice(begin + PROBE_BEGIN.length, end).split(/\r?\n/u)) {
    const split = line.indexOf('=')
    if (split > 0) fields.set(line.slice(0, split), line.slice(split + 1))
  }
  const nodePath = fields.get('NODE') ?? ''
  const home = fields.get('HOME') ?? ''
  const rgPath = fields.get('RG') ?? ''
  const loginPath = fields.get('PATH') ?? ''
  if (nodePath !== '' && (!posix.isAbsolute(nodePath) || /[\0\r\n]/u.test(nodePath))) {
    throw new WslExecHostError('EXEC_HOST_WSL_PROBE_FAILED', 'The WSL login environment returned an invalid NODE value.')
  }
  if (!posix.isAbsolute(home) || /[\0\r\n]/u.test(home)) {
    throw new WslExecHostError('EXEC_HOST_WSL_PROBE_FAILED', 'The WSL login environment returned an invalid HOME value.')
  }
  if (loginPath === '' || /[\0\r\n]/u.test(loginPath)) {
    throw new WslExecHostError('EXEC_HOST_WSL_PROBE_FAILED', 'The WSL login environment returned an invalid PATH value.')
  }
  return {
    nodePath,
    home,
    loginPath,
    ...(rgPath === '' || !posix.isAbsolute(rgPath) || /[\0\r\n]/u.test(rgPath) ? {} : { rgPath }),
  }
}

function tailBuffer(limit) {
  let data = Buffer.alloc(0)
  return {
    push(chunk) {
      data = Buffer.concat([data, Buffer.from(chunk)])
      if (data.length > limit) data = data.subarray(data.length - limit)
    },
    text() {
      return data.toString('utf8')
    },
  }
}

/**
 * Create a transport for one enumerated WSL distribution. Calling the returned
 * open method contacts WSL. Constructing the transport is side-effect free.
 *
 * @param {string} distro exact distribution name obtained from WSL enumeration.
 * @param {{
 *   executable?: string,
 *   run?: typeof runWsl,
 *   spawn?: typeof spawn,
 *   loadDaemon?: typeof loadInstalledDaemon,
 *   readStageScript?: () => Promise<string>,
 *   closeGraceMs?: number,
 *   hostSerializationVersion?: number,
 *   logger?: { info(message: string): void, warn(message: string): void },
 * }} [options]
 * @returns {{ open(context: any): Promise<any> }}
 */
export function createWslTransport(distro, options = {}) {
  if (typeof distro !== 'string' || distro === '' || /[\0\r\n]/u.test(distro)) {
    throw new TypeError('WSL distribution name must be a non-empty single-line string')
  }
  const {
    executable = resolveWslExecutable(),
    run = runWsl,
    spawn: spawnImpl = spawn,
    loadDaemon = loadInstalledDaemon,
    readStageScript = () => readFile(new URL('./stage-daemon.mjs', import.meta.url), 'utf8'),
    closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
    hostSerializationVersion = HOST_SERIALIZATION_VERSION,
    logger = { info() {}, warn() {} },
  } = options

  return {
    async open(context) {
      const { signal, progress } = context
      signal.throwIfAborted()
      progress.stage('connect')
      progress.log('info', `Probing the WSL2 login environment of "${distro}"`)

      let bundle
      try {
        bundle = await loadDaemon()
      } catch (cause) {
        throw new WslExecHostError('EXEC_HOST_WSL_DAEMON_UNAVAILABLE', cause instanceof Error ? cause.message : String(cause), { cause })
      }
      signal.throwIfAborted()

      const command = (args, extra = {}) => run(executable, args, {
        timeoutMs: 15_000,
        ...extra,
        signal,
      })
      let probe
      try {
        probe = await command(['-d', distro, '--exec', 'bash', '-lc', PROBE_SCRIPT])
      } catch (error) {
        if (signal.aborted) throw error
        throw new WslExecHostError('EXEC_HOST_WSL_UNREACHABLE', `Cannot start or probe WSL distribution "${distro}": ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
      if (probe.exitCode !== 0) {
        throw new WslExecHostError('EXEC_HOST_WSL_UNREACHABLE', `WSL distribution "${distro}" could not run its login shell: ${describe(probe)}`)
      }
      const environment = parseProbeOutput(probe.stdout)
      if (environment.nodePath === '') {
        throw new WslExecHostError('EXEC_HOST_WSL_NODE_NOT_FOUND', `WSL distribution "${distro}" has no Node.js in its default user's login PATH. Install Node.js ${bundle.node} inside WSL and make it available on PATH.`)
      }
      progress.log('info', `Using Node.js at ${environment.nodePath} in WSL distribution "${distro}"`)
      progress.stage('node')

      let versionResult
      try {
        versionResult = await command([
          '-d', distro, '--cd', environment.home, '--exec', environment.nodePath,
          '-p', 'JSON.stringify({version:process.version,platform:process.platform,serialization:process.getBuiltinModule("node:v8").serialize(undefined)[1]})',
        ])
      } catch (error) {
        if (signal.aborted) throw error
        throw new WslExecHostError('EXEC_HOST_WSL_NODE_UNSUPPORTED', `Cannot run the Node.js found in WSL distribution "${distro}": ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
      let nodeIdentity
      try {
        nodeIdentity = JSON.parse(decodeWslOutput(versionResult.stdout).trim())
      } catch {
        nodeIdentity = undefined
      }
      if (versionResult.exitCode !== 0 || nodeIdentity === null || typeof nodeIdentity !== 'object'
        || typeof nodeIdentity.version !== 'string' || typeof nodeIdentity.platform !== 'string'
        || !Number.isInteger(nodeIdentity.serialization)) {
        throw new WslExecHostError('EXEC_HOST_WSL_NODE_UNSUPPORTED', `Could not read the Node.js version from WSL distribution "${distro}": ${describe(versionResult)}`)
      }
      if (nodeIdentity.platform !== 'linux') {
        throw new WslExecHostError('EXEC_HOST_WSL_NODE_UNSUPPORTED', `The Node.js at ${environment.nodePath} in WSL distribution "${distro}" reported platform "${nodeIdentity.platform}". Install a Linux Node.js inside WSL instead of invoking a Windows executable.`)
      }
      const foundVersion = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(nodeIdentity.version)
      if (foundVersion === null || !semver.satisfies(foundVersion[1], bundle.node, { includePrerelease: true })) {
        throw new WslExecHostError('EXEC_HOST_WSL_NODE_UNSUPPORTED', `WSL distribution "${distro}" has Node.js ${nodeIdentity.version}, but this DSH execution daemon requires Node.js ${bundle.node}. Install a supported Linux Node.js in WSL and make it available in the default user's login PATH.`)
      }
      let compatibilitySource
      try {
        compatibilitySource = serializationCompatibilityShim(hostSerializationVersion, nodeIdentity.serialization)
      } catch (error) {
        if (error instanceof WslExecHostError) throw error
        throw new WslExecHostError('EXEC_HOST_WSL_SERIALIZATION_INCOMPATIBLE', `Could not compare V8 serialization versions: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (compatibilitySource !== undefined) {
        progress.log('warn', `DSH Desktop uses V8 serialization version ${hostSerializationVersion}, while WSL Node.js uses ${nodeIdentity.serialization}; using a one-version preload compatibility shim for DSH daemon frames`)
      }

      let rgPath = environment.rgPath
      if (rgPath !== undefined) {
        progress.stage('ripgrep')
        try {
          const rgVersion = await command(['-d', distro, '--cd', environment.home, '--exec', rgPath, '--version'])
          const parsedRg = /^ripgrep (\d+\.\d+\.\d+)/u.exec(decodeWslOutput(rgVersion.stdout))
          if (rgVersion.exitCode !== 0 || parsedRg === null || !semver.satisfies(parsedRg[1], `>=${MIN_RIPGREP}`)) {
            progress.log('warn', `Ignoring unsupported ripgrep reported by WSL distribution "${distro}"; search tools will report it unavailable`)
            rgPath = undefined
          }
        } catch (error) {
          if (signal.aborted) throw error
          progress.log('warn', `Could not verify ripgrep in WSL distribution "${distro}"; search tools will report it unavailable`)
          rgPath = undefined
        }
      } else {
        progress.log('info', `No ripgrep was found in the login PATH of WSL distribution "${distro}"; file and process tools remain available`)
      }

      progress.stage('daemon')
      signal.throwIfAborted()
      const daemonPath = posix.join(environment.home, WSL_PLUGIN_DIRECTORY, 'exec-host', bundle.digest, 'daemon.js')
      let stageSource
      try {
        stageSource = await readStageScript()
      } catch (error) {
        throw new WslExecHostError('EXEC_HOST_WSL_STAGE_FAILED', `Cannot read the daemon staging launcher: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
      const stageFile = async (target, content, expected, label) => {
        signal.throwIfAborted()
        let stagedResult
        try {
          stagedResult = await command([
            '-d', distro, '--exec', environment.nodePath, '--input-type=module', '-e', stageSource, '--', target, expected,
          ], { input: Buffer.from(content, 'utf8'), timeoutMs: 30_000 })
        } catch (error) {
          if (signal.aborted) throw error
          throw new WslExecHostError('EXEC_HOST_WSL_STAGE_FAILED', `Cannot place ${label} in WSL distribution "${distro}": ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
        if (stagedResult.exitCode !== 0) {
          throw new WslExecHostError('EXEC_HOST_WSL_STAGE_FAILED', `Cannot place ${label} in WSL distribution "${distro}": ${describe(stagedResult)}`)
        }
        let parsed
        try {
          parsed = JSON.parse(decodeWslOutput(stagedResult.stdout).trim())
        } catch {
          parsed = undefined
        }
        if (parsed === null || typeof parsed !== 'object' || (parsed.status !== 'staged' && parsed.status !== 'reused') || parsed.path !== target) {
          throw new WslExecHostError('EXEC_HOST_WSL_STAGE_FAILED', `WSL distribution "${distro}" did not confirm installation of ${label}.`)
        }
      }
      await stageFile(daemonPath, bundle.source, bundle.digest, 'the execution daemon')
      let compatibilityPath
      if (compatibilitySource !== undefined) {
        const compatibilityDigest = createHash('sha256').update(compatibilitySource, 'utf8').digest('hex')
        compatibilityPath = posix.join(posix.dirname(daemonPath), `compat-${compatibilityDigest}.mjs`)
        await stageFile(compatibilityPath, compatibilitySource, compatibilityDigest, 'the V8 serialization compatibility preload')
      }

      signal.throwIfAborted()
      progress.stage('start')
      const args = [
        '-d', distro, '--cd', environment.home, '--exec',
        '/usr/bin/env', `PATH=${environment.loginPath}`,
        environment.nodePath,
        ...(compatibilityPath === undefined ? [] : ['--import', compatibilityPath]),
        daemonPath, 'serve', '--stdio',
        ...(rgPath === undefined ? [] : ['--ripgrep', rgPath]),
      ]
      progress.log('info', `Starting the execution daemon in WSL distribution "${distro}" over stdio`)
      return openChannel({ executable, args, distro, spawnImpl, signal, closeGraceMs, logger })
    },
  }
}

function openChannel({ executable, args, distro, spawnImpl, signal, closeGraceMs, logger }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnImpl(executable, args, {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(new WslExecHostError('EXEC_HOST_WSL_CHANNEL_FAILED', `Could not start the WSL execution channel for "${distro}": ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      return
    }
    if (child.stdout === undefined || child.stdin === undefined) {
      try { child.kill() } catch { /* already gone */ }
      reject(new WslExecHostError('EXEC_HOST_WSL_CHANNEL_FAILED', `The WSL execution channel for "${distro}" did not expose stdio.`))
      return
    }

    let opened = false
    let openingCancelled = false
    let exited = false
    let closeRequested = false
    let forcedKill
    let endedWith
    let settleEnded
    const ended = new Promise(resolveEnded => { settleEnded = resolveEnded })
    const stderr = tailBuffer(DEFAULT_OUTPUT_TAIL_BYTES)
    const end = error => {
      if (endedWith !== undefined) return
      endedWith = error
      settleEnded(error)
    }
    const abortBeforeOpen = () => {
      if (opened) return
      openingCancelled = true
      reject(new WslExecHostError('EXEC_HOST_WSL_CHANNEL_FAILED', `Opening the WSL execution channel for "${distro}" was cancelled.`))
      try { child.kill() } catch { /* already gone */ }
    }

    signal?.addEventListener('abort', abortBeforeOpen, { once: true })
    if (signal?.aborted === true) {
      abortBeforeOpen()
      return
    }
    child.once('spawn', () => {
      if (openingCancelled) {
        try { child.kill() } catch { /* already gone */ }
        return
      }
      opened = true
      signal?.removeEventListener('abort', abortBeforeOpen)
      resolve({
        input: child.stdout,
        output: child.stdin,
        security: { kind: 'authenticated-transport' },
        ended,
        close() {
          if (closeRequested) return
          closeRequested = true
          try { child.stdin.end() } catch { /* already closed */ }
          if (exited) return
          forcedKill = setTimeout(() => {
            if (exited) return
            logger.warn(`dsh-desktop-wsl: WSL channel for "${distro}" did not exit after stdin closed; terminating only the wsl.exe process this plugin started`)
            try { child.kill() } catch { /* already gone */ }
          }, closeGraceMs)
          forcedKill.unref?.()
        },
      })
    })
    child.once('error', error => {
      const failure = new WslExecHostError('EXEC_HOST_WSL_CHANNEL_FAILED', `The WSL execution channel for "${distro}" failed: ${error.message}`, { cause: error })
      if (!opened) {
        signal?.removeEventListener('abort', abortBeforeOpen)
        reject(failure)
      }
      end(failure)
    })
    child.stderr?.on('data', chunk => stderr.push(chunk))
    child.stdin?.on('error', () => {
      // The daemon may stop reading while DSH closes the connection. stdout EOF
      // and the process exit status carry the meaningful diagnosis.
    })
    child.once('close', (code, exitSignal) => {
      exited = true
      if (forcedKill !== undefined) clearTimeout(forcedKill)
      const detail = stderr.text().trim()
      const bounded = detail.length > 2000 ? `${detail.slice(0, 2000)}…` : detail
      const status = code === null ? `terminated by ${String(exitSignal)}` : `exited with code ${code}`
      end(new Error(`Execution daemon for WSL distribution "${distro}" ${status}${bounded === '' ? '' : `: ${bounded}`}`))
      if (!opened) {
        signal?.removeEventListener('abort', abortBeforeOpen)
        reject(new WslExecHostError('EXEC_HOST_WSL_CHANNEL_FAILED', `The WSL execution channel for "${distro}" closed before it opened.`))
      }
    })
  })
}
