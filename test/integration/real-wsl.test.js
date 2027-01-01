import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { handleForDistro } from '../../src/core.js'
import { loadInstalledDaemon } from '../../src/daemon-artifact.js'

const live = process.platform === 'win32'
  && process.env.DSH_WSL_INTEGRATION === '1'
  && process.versions.electron !== undefined
  && typeof process.env.DSH_INSTALL_DIR === 'string'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitForHost(execHosts, handle, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (execHosts.list().some(host => host.handle === handle)) return true
    await sleep(100)
  }
  return false
}

test('the plugin registers a real WSL2 host and runs file and process calls through DSH', {
  skip: live ? false : 'set DSH_WSL_INTEGRATION=1 and run under DSH Desktop Electron with DSH_INSTALL_DIR',
  timeout: 90_000,
}, async t => {
  const nodeModules = resolve(process.env.DSH_INSTALL_DIR, '..', '..')
  const packages = join(nodeModules, '@deepseek-ai')
  const { Context } = await import(pathToFileURL(join(packages, 'cordis', 'lib', 'index.js')).href)
  const { ExecHostRegistry } = await import(pathToFileURL(join(packages, 'dsh-exec-host', 'lib', 'index.js')).href)
  const plugin = await import(pathToFileURL(resolve('src/index.js')).href)
  const distro = process.env.DSH_WSL_TEST_DISTRO ?? 'debian'

  const ctx = new Context()
  const services = ctx.plugin(ExecHostRegistry, ExecHostRegistry.Config({}))
  await services
  let pluginFiber
  try {
    pluginFiber = ctx.plugin(plugin)
    await pluginFiber
    const handle = ctx.execHosts.handle(handleForDistro(distro))
    assert.equal(await waitForHost(ctx.execHosts, handle), true, `WSL distribution "${distro}" was not registered`)

    const stages = []
    const logs = []
    const signal = new AbortController().signal
    const capabilities = await ctx.execHosts.capabilities(handle, {
      signal,
      progress: {
        stage(stage) { stages.push(stage) },
        log(level, message) { logs.push({ level, message }) },
      },
    })
    assert.equal(capabilities.platform, 'linux')
    assert.match(capabilities.home, /^\//u)
    assert.ok(capabilities.sandbox.runners.includes('bwrap'))
    assert.equal(capabilities.sandbox.enforcement, 'full')
    assert.ok(stages.includes('connect'))
    assert.ok(stages.includes('ripgrep'))
    assert.ok(stages.includes('start'))

    const daemon = await loadInstalledDaemon()
    const remote = ctx.execHosts.define(async (args, host) => {
      const directory = await host.fs.mkdtemp(host.path.join('/tmp', args.prefix))
      try {
        const file = host.path.join(directory, "quote ' 数据.txt")
        await host.fs.writeFile(file, args.content, 'utf8')
        const text = await host.fs.readFile(file, 'utf8')
        const command = await host.exec(['/bin/sh', '-c', 'printf "%s" "$(uname -s)"'])
        const nodeOnDaemonPath = await host.exec(['/usr/bin/env', 'bash', '-c', 'command -v node'])
        const daemonArtifact = await host.fs.stat(host.path.join(host.cwd, args.daemonRelativePath))
        return {
          directory,
          file,
          text,
          platform: host.platform,
          uname: command.stdout,
          exitCode: command.exitCode,
          nodeOnDaemonPath: nodeOnDaemonPath.stdout.trim(),
          nodeProbeExitCode: nodeOnDaemonPath.exitCode,
          daemonInsidePluginDirectory: daemonArtifact.isFile(),
        }
      } finally {
        await host.fs.rm(directory, { recursive: true, force: true })
      }
    }, {
      result: {
        safeParse(value) {
          return value !== null && typeof value === 'object'
            ? { success: true, data: value }
            : { success: false, error: new Error('expected an object') }
        },
      },
    })
    const content = 'written through DSH exec host\n数据\n'
    const result = await remote(handle, {
      prefix: 'dsh-wsl-integration-',
      content,
      daemonRelativePath: `.dsh_desktop_wsl/exec-host/${daemon.digest}/daemon.js`,
    }, { signal })
    assert.equal(result.platform, 'linux')
    assert.equal(result.uname, 'Linux')
    assert.equal(result.exitCode, 0)
    assert.equal(result.nodeProbeExitCode, 0)
    assert.match(result.nodeOnDaemonPath, /^\//u)
    assert.equal(result.text, content)
    assert.equal(result.daemonInsidePluginDirectory, true)
    assert.match(result.directory, /^\/tmp\/dsh-wsl-integration-/u)
    assert.match(result.file, /quote ' 数据\.txt$/u)

    // The remote function removed its directory before returning; nothing was
    // created under the Windows workspace by this test.
    assert.deepEqual(logs.filter(entry => entry.level === 'error'), [])
  } finally {
    if (pluginFiber !== undefined) await pluginFiber.dispose()
    await services.dispose()
  }
})
