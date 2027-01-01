import assert from 'node:assert/strict'
import test from 'node:test'
import { WslAgentShells } from '../../src/agent-shell.js'
import { handleForDistro } from '../../src/core.js'

const wslHost = handleForDistro('Debian')

function agent(id, host, { existingBash = false } = {}) {
  const calls = { plugins: [], dispose: 0, restrict: [], release: 0 }
  const fiber = {
    async dispose() { calls.dispose++ },
  }
  const value = {
    id,
    session: { id: `session-${id}`, host },
    calls,
    ctx: {
      plugin(plugin) {
        calls.plugins.push(plugin)
        return fiber
      },
      tools: {
        restrict(filter) {
          calls.restrict.push(filter)
          return () => { calls.release++ }
        },
      },
    },
  }
  value.existingBash = existingBash
  return value
}

function setup() {
  const imports = []
  const unwraps = []
  const toolBash = { name: 'tool-bash', inject: ['tools'], apply() {} }
  const tools = {
    getRegistration(name, scope) {
      return name === 'bash' && scope.existingBash ? { name: 'bash' } : undefined
    },
  }
  const loader = {
    async import(name) {
      imports.push(name)
      return { module: toolBash }
    },
    unwrapExports(namespace) {
      unwraps.push(namespace)
      return namespace.module
    },
  }
  const info = []
  const warnings = []
  const shells = new WslAgentShells({
    workingDirectory: { host: session => session.host },
    tools,
    loader,
    logger: { info(message) { info.push(message) }, warn(message) { warnings.push(message) } },
  })
  return { shells, imports, unwraps, logs: { info, warnings } }
}

test('mounts DSH bash and hides local pwsh only for WSL-backed Agents', async () => {
  const { shells, imports, logs } = setup()
  const wsl = agent('wsl-session', { id: wslHost, cwd: '/home/dev/app' })
  const local = agent('local-session', undefined)
  const ssh = agent('ssh-session', { id: 'ssh:build', cwd: '/srv/app' })

  await shells.ensure(wsl)
  await shells.ensure(local)
  await shells.ensure(ssh)

  assert.deepEqual(imports, ['@deepseek-ai/dsh-tool-bash'])
  assert.equal(wsl.calls.plugins.length, 1)
  assert.equal(wsl.calls.plugins[0].name, 'tool-bash')
  assert.deepEqual(wsl.calls.restrict, [{ deny: ['pwsh'] }])
  assert.equal(local.calls.plugins.length, 0)
  assert.equal(ssh.calls.plugins.length, 0)
  assert.equal(logs.warnings.length, 0)
  assert.equal(logs.info.length, 1)
  await shells.dispose()
})

test('shares one installation per Agent and skips presets that already offer bash', async () => {
  const { shells, imports } = setup()
  const wsl = agent('wsl-session', { id: wslHost, cwd: '/home/dev/app' })
  await Promise.all([shells.ensure(wsl), shells.ensure(wsl), shells.ensure(wsl)])
  assert.equal(imports.length, 1)
  assert.equal(wsl.calls.plugins.length, 1)
  assert.deepEqual(wsl.calls.restrict, [{ deny: ['pwsh'] }])

  const already = agent('custom-session', { id: wslHost, cwd: '/home/dev/app' }, { existingBash: true })
  await shells.ensure(already)
  assert.equal(already.calls.plugins.length, 0)
  assert.equal(already.calls.restrict.length, 0)
  await shells.dispose()
})

test('disposal and Agent removal release the tool and the per-Agent tool restriction', async () => {
  const { shells } = setup()
  const first = agent('first', { id: wslHost, cwd: '/home/dev/app' })
  const second = agent('second', { id: wslHost, cwd: '/home/dev/other' })
  await shells.ensure(first)
  await shells.ensure(second)

  await shells.forget(first)
  assert.equal(first.calls.dispose, 1)
  assert.equal(first.calls.release, 1)

  await shells.dispose()
  await shells.dispose()
  assert.equal(second.calls.dispose, 1)
  assert.equal(second.calls.release, 1)

  const afterDispose = agent('late', { id: wslHost, cwd: '/home/dev/late' })
  await shells.ensure(afterDispose)
  assert.equal(afterDispose.calls.plugins.length, 0)
})

test('a failed mount is logged and does not break Session creation', async () => {
  const warnings = []
  const wsl = agent('wsl-session', { id: wslHost, cwd: '/home/dev/app' })
  const shells = new WslAgentShells({
    workingDirectory: { host: () => ({ id: wslHost, cwd: '/home/dev/app' }) },
    tools: { getRegistration: () => undefined },
    loader: { import: async () => { throw new Error('tool package missing') } },
    logger: { info() {}, warn(message) { warnings.push(message) } },
  })
  await shells.ensure(wsl)
  assert.equal(wsl.calls.plugins.length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not enable Linux Bash.*tool package missing/u)
})
