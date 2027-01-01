/** Host-side execution of wsl.exe without a Windows shell. */

import { spawn } from 'node:child_process'
import { win32 as windowsPath } from 'node:path'

/** Failure to run or complete a bounded WSL administration command. */
export class WslCommandError extends Error {
  /**
   * @param {string} code stable machine-readable category.
   * @param {string} message safe operator-facing message.
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'WslCommandError'
    this.code = code
    Object.assign(this, details)
  }
}

/**
 * Locate the inbox WSL launcher without consulting PATH.
 *
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [facts]
 * @returns {string}
 */
export function resolveWslExecutable({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return 'wsl.exe'
  return windowsPath.join(env.SystemRoot === undefined || env.SystemRoot === '' ? 'C:\\Windows' : env.SystemRoot, 'System32', 'wsl.exe')
}

/**
 * Keep the newest bytes of a stream within a byte budget.
 *
 * @param {number} limit
 */
function boundedCollector(limit) {
  let chunks = []
  let size = 0
  return {
    push(chunk) {
      const bytes = Buffer.from(chunk)
      chunks.push(bytes)
      size += bytes.length
      while (size > limit && chunks.length > 0) {
        const excess = size - limit
        if (chunks[0].length <= excess) {
          size -= chunks[0].length
          chunks.shift()
        } else {
          chunks[0] = chunks[0].subarray(excess)
          size -= excess
        }
      }
    },
    bytes() {
      return Buffer.concat(chunks, size)
    },
  }
}

/**
 * Run one bounded wsl.exe invocation. Non-zero exits resolve so callers can
 * classify them with their own context; spawn failures, aborts and timeouts
 * reject.
 *
 * @param {string} executable
 * @param {readonly string[]} args
 * @param {{ input?: Uint8Array | string, timeoutMs?: number, signal?: AbortSignal, maxOutputBytes?: number }} [options]
 * @returns {Promise<{ stdout: Buffer, stderr: Buffer, exitCode: number | null, signal: NodeJS.Signals | null }>}
 */
export function runWsl(executable, args, options = {}) {
  const { input, timeoutMs = 15_000, signal, maxOutputBytes = 2 * 1024 * 1024 } = options
  return new Promise((resolve, reject) => {
    let settled = false
    let timedOut = false
    const stdout = boundedCollector(maxOutputBytes)
    const stderr = boundedCollector(maxOutputBytes)
    const child = spawn(executable, [...args], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const finish = (outcome, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      child.stdout?.removeAllListeners()
      child.stderr?.removeAllListeners()
      child.removeAllListeners()
      if (outcome === 'resolve') resolve(value)
      else reject(value)
    }

    const stop = (code, message, cause) => {
      if (settled) return
      try { child.kill() } catch { /* the process may already be gone */ }
      finish('reject', new WslCommandError(code, message, cause === undefined ? {} : { cause }))
    }

    const onAbort = () => stop('WSL_COMMAND_ABORTED', 'The WSL command was cancelled.')
    const timer = setTimeout(() => {
      timedOut = true
      stop('WSL_COMMAND_TIMEOUT', `The WSL command did not finish within ${timeoutMs}ms.`)
    }, timeoutMs)
    timer.unref?.()

    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', chunk => stdout.push(chunk))
    child.stderr?.on('data', chunk => stderr.push(chunk))
    child.stdin?.on('error', error => {
      // A process that exits before consuming stdin reports EPIPE here. Its
      // exit status and stderr remain the useful diagnosis.
      if (error.code !== 'EPIPE') stderr.push(Buffer.from(`stdin: ${error.message}\n`))
    })
    child.once('error', error => {
      if (error.code === 'ENOENT') {
        finish('reject', new WslCommandError('WSL_UNAVAILABLE', 'Windows Subsystem for Linux (wsl.exe) is not available.', { cause: error }))
      } else {
        finish('reject', new WslCommandError('WSL_COMMAND_FAILED', `Could not start wsl.exe: ${error.message}`, { cause: error }))
      }
    })
    child.once('close', (exitCode, closeSignal) => {
      if (timedOut) return
      finish('resolve', { stdout: stdout.bytes(), stderr: stderr.bytes(), exitCode, signal: closeSignal })
    })

    if (input === undefined) child.stdin?.end()
    else child.stdin?.end(input)
  })
}

