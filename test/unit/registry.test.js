import assert from 'node:assert/strict'
import test from 'node:test'
import { handleForDistro } from '../../src/core.js'
import { WslHostRegistry } from '../../src/registry.js'
import { createExecHostRegistryFake, createLoggerFake, distro } from '../../test-support/fakes.js'

function setup({ discover, intervalMs = 60_000 } = {}) {
  const execHosts = createExecHostRegistryFake()
  const { info, warn, logger } = createLoggerFake()
  const transports = []
  const registry = new WslHostRegistry({
    execHosts,
    transportFactory(name) {
      const transport = { distro: name }
      transports.push(transport)
      return transport
    },
    discover: discover ?? (async () => []),
    logger,
    intervalMs,
  })
  return { execHosts, registry, transports, info, warn }
}

test('registers each WSL2 distribution once with a stable handle and transport', async () => {
  const { execHosts, transports, registry } = setup({
    discover: async () => [distro('Debian'), distro('My Linux')],
  })
  assert.equal(await registry.refresh(), true)
  assert.deepEqual(execHosts.registerCalls.map(call => call.info), [
    { handle: handleForDistro('Debian'), displayName: 'WSL · Debian' },
    { handle: handleForDistro('My Linux'), displayName: 'WSL · My Linux' },
  ])
  assert.deepEqual(transports.map(item => item.distro), ['Debian', 'My Linux'])
  assert.equal(execHosts.list().length, 2)

  assert.equal(await registry.refresh(), true)
  assert.equal(execHosts.registerCalls.length, 2)
  await registry.dispose()
})

test('skips WSL1 distributions', async () => {
  const { execHosts, registry } = setup({
    discover: async () => [distro('Modern'), distro('Legacy', { version: 1, supported: false })],
  })
  await registry.refresh()
  assert.deepEqual(execHosts.list().map(host => host.displayName), ['WSL · Modern'])
  await registry.dispose()
})

test('removes a distribution whose WSL version changed or that disappeared', async () => {
  let rows = [distro('Debian'), distro('Ubuntu')]
  const { execHosts, registry } = setup({ discover: async () => rows })
  await registry.refresh()
  rows = [distro('Debian', { version: 1, supported: false })]
  await registry.refresh()
  assert.deepEqual(execHosts.list().map(host => host.displayName), [])
  await registry.dispose()
})

test('a failed discovery retains current registrations', async () => {
  let fail = false
  const { execHosts, registry, warn } = setup({
    discover: async () => {
      if (fail) throw new Error('wsl.exe unavailable')
      return [distro('Debian')]
    },
  })
  await registry.refresh()
  fail = true
  assert.equal(await registry.refresh(), false)
  assert.equal(execHosts.list().length, 1)
  assert.match(warn.at(-1), /keeping existing hosts.*wsl\.exe unavailable/u)
  await registry.dispose()
})

test('never takes over a handle already owned by another provider', async () => {
  const { execHosts, registry, transports } = setup({ discover: async () => [distro('Debian')] })
  const foreignDispose = execHosts.register({ handle: handleForDistro('Debian'), displayName: 'Other provider' }, {})
  await registry.refresh()
  assert.equal(transports.length, 0)
  assert.equal(execHosts.entries.get(handleForDistro('Debian')).displayName, 'Other provider')
  foreignDispose()
  await registry.dispose()
})

test('concurrent refreshes share one discovery attempt', async () => {
  let release
  let calls = 0
  const { execHosts, registry } = setup({
    discover: () => {
      calls++
      return new Promise(resolve => { release = () => resolve([distro('Debian')]) })
    },
  })
  const first = registry.refresh()
  const second = registry.refresh()
  assert.equal(first, second)
  assert.equal(calls, 1)
  release()
  assert.equal(await first, true)
  assert.equal(execHosts.list().length, 1)
  await registry.dispose()
})

test('start schedules periodic refreshes and dispose is idempotent and clears the timer', async () => {
  let callback
  let cleared = 0
  const execHosts = createExecHostRegistryFake()
  const scheduled = new WslHostRegistry({
    execHosts,
    transportFactory: () => ({}),
    discover: async () => [distro('Debian')],
    intervalMs: 1000,
    setInterval(fn) { callback = fn; return { unref() {}, id: 'timer' } },
    clearInterval() { cleared++ },
  })
  await scheduled.start()
  assert.equal(typeof callback, 'function')
  assert.equal(execHosts.list().length, 1)
  await scheduled.dispose()
  await scheduled.dispose()
  assert.equal(cleared, 1)
  assert.equal(execHosts.list().length, 0)
  await assert.rejects(async () => scheduled.start(), /disposed/u)
})

test('a discovery that resolves after disposal cannot register anything', async () => {
  let release
  const { execHosts, registry } = setup({
    discover: () => new Promise(resolve => { release = () => resolve([distro('Debian')]) }),
  })
  const refreshing = registry.refresh()
  const disposing = registry.dispose()
  release()
  await Promise.all([refreshing, disposing])
  assert.equal(execHosts.list().length, 0)
  await registry.dispose()
})
