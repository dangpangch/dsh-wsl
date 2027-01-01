import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createWslTransport, parseProbeOutput, serializationCompatibilityShim } from '../../src/transport.js'

const digest = 'a'.repeat(64)
const bundle = {
  source: '// daemon source sent to WSL\n',
  version: '0.4.0-rc.2',
  protocol: { major: 1, minor: 0 },
  capabilities: [],
  node: '^24.22.3 || >=26.13.1',
  digest,
}

function result(stdout = '', stderr = '', exitCode = 0) {
  return { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), exitCode, signal: null }
}

function probe({ node = '/usr/bin/node', home = '/home/tester', rg = '', path = '/usr/bin:/home/tester/.local/bin' } = {}) {
  return `login banner\n__DSH_WSL_PROBE_BEGIN__\nNODE=${node}\nHOME=${home}\nRG=${rg}\nPATH=${path}\n__DSH_WSL_PROBE_END__\n`
}

function fakeRun(options = {}) {
  const calls = []
  const run = async (executable, args, runOptions = {}) => {
    calls.push({ executable, args, options: runOptions })
    if (args.includes('bash')) return result(probe(options))
    if (args.includes('-p') && args.some(arg => arg.includes('process.version'))) {
      return result(JSON.stringify({
        version: options.nodeVersion ?? 'v24.22.3',
        platform: options.platform ?? 'linux',
        serialization: options.serialization ?? 15,
      }))
    }
    if (args.includes('--version')) return result(options.rgVersion ?? 'ripgrep 14.1.1\n')
    if (args.includes('--input-type=module')) {
      if (options.stageFailure === true) return result('', 'stage exploded', 3)
      return result(JSON.stringify({ status: options.stageStatus ?? 'staged', path: args.at(-2) }))
    }
    return result('', 'unexpected command', 9)
  }
  return { run, calls }
}

function context() {
  const stages = []
  const logs = []
  return {
    stages,
    logs,
    value: {
      signal: new AbortController().signal,
      progress: {
        stage(stage) { stages.push(stage) },
        log(level, message) { logs.push({ level, message }) },
      },
    },
  }
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false

  kill() {
    if (this.killed) return
    this.killed = true
    this.emit('close', null, 'SIGTERM')
  }
}

function fakeSpawn() {
  const calls = []
  let child
  const spawn = (executable, args, options) => {
    child = new FakeChild()
    calls.push({ executable, args, options })
    queueMicrotask(() => child.emit('spawn'))
    return child
  }
  return { spawn, calls, child: () => child }
}

function transportOptions(run, extra = {}) {
  return {
    executable: 'wsl.exe',
    run,
    loadDaemon: async () => bundle,
    readStageScript: async () => 'stage source',
    closeGraceMs: 20,
    ...extra,
  }
}

test('parses the UTF-8 marked probe despite login banners and trailing output', () => {
  assert.deepEqual(parseProbeOutput(Buffer.from(probe())), {
    nodePath: '/usr/bin/node', home: '/home/tester', loginPath: '/usr/bin:/home/tester/.local/bin',
  })
  assert.deepEqual(parseProbeOutput(Buffer.from(probe({ rg: '/usr/bin/rg' }))), {
    nodePath: '/usr/bin/node', home: '/home/tester', loginPath: '/usr/bin:/home/tester/.local/bin', rgPath: '/usr/bin/rg',
  })
  assert.equal(parseProbeOutput(Buffer.from(probe({ node: '' }))).nodePath, '')
  assert.throws(() => parseProbeOutput(Buffer.from('no marker')), /did not return the expected Node\.js probe/u)
  assert.throws(() => parseProbeOutput(Buffer.from(probe({ node: 'relative/node' }))), /invalid NODE/u)
  assert.throws(() => parseProbeOutput(Buffer.from(probe({ home: '' }))), /invalid HOME/u)
  assert.throws(() => parseProbeOutput(Buffer.from(probe({ path: '' }))), /invalid PATH/u)
})

test('opens stdio to DSH\'s unmodified daemon in WSL and reports stages', async () => {
  const run = fakeRun()
  const spawn = fakeSpawn()
  const observed = context()
  const transport = createWslTransport('My Linux', transportOptions(run.run, { spawn: spawn.spawn }))
  const channel = await transport.open(observed.value)

  assert.deepEqual(observed.stages, ['connect', 'node', 'daemon', 'start'])
  assert.equal(channel.security.kind, 'authenticated-transport')
  assert.equal(spawn.calls.length, 1)
  assert.equal(spawn.calls[0].options.shell, false)
  const daemonPath = `/home/tester/.dsh_desktop_wsl/exec-host/${digest}/daemon.js`
  assert.deepEqual(spawn.calls[0].args, [
    '-d', 'My Linux', '--cd', '/home/tester', '--exec',
    '/usr/bin/env', 'PATH=/usr/bin:/home/tester/.local/bin',
    '/usr/bin/node', daemonPath, 'serve', '--stdio',
  ])
  const stageCall = run.calls.find(call => call.args.includes('--input-type=module'))
  assert.equal(stageCall.options.input.toString('utf8'), bundle.source)
  assert.equal(run.calls.some(call => call.args.includes('node') && call.options.shell === true), false)
  channel.close()
  await channel.ended
})

test('a missing Node.js fails before staging or spawning', async () => {
  const run = fakeRun({ node: '' })
  const spawn = fakeSpawn()
  const transport = createWslTransport('debian', transportOptions(run.run, { spawn: spawn.spawn }))
  await assert.rejects(transport.open(context().value), error => error.code === 'EXEC_HOST_WSL_NODE_NOT_FOUND'
    && /Install Node\.js/u.test(error.message))
  assert.equal(run.calls.some(call => call.args.includes('--input-type=module')), false)
  assert.equal(spawn.calls.length, 0)
})

test('rejects an old Windows-interop Node instead of executing the daemon with it', async () => {
  const old = fakeRun({ nodeVersion: 'v20.11.1' })
  await assert.rejects(
    createWslTransport('debian', transportOptions(old.run)).open(context().value),
    error => error.code === 'EXEC_HOST_WSL_NODE_UNSUPPORTED' && /requires Node\.js/u.test(error.message),
  )
  const windows = fakeRun({ platform: 'win32' })
  await assert.rejects(
    createWslTransport('debian', transportOptions(windows.run)).open(context().value),
    error => error.code === 'EXEC_HOST_WSL_NODE_UNSUPPORTED' && /reported platform "win32"/u.test(error.message),
  )
})

test('passes a supported ripgrep but withholds an outdated one', async () => {
  const modern = fakeRun({ rg: '/usr/bin/rg', rgVersion: 'ripgrep 14.1.1\n' })
  const spawnModern = fakeSpawn()
  const channel = await createWslTransport('debian', transportOptions(modern.run, { spawn: spawnModern.spawn })).open(context().value)
  assert.deepEqual(spawnModern.calls[0].args.slice(-2), ['--ripgrep', '/usr/bin/rg'])
  channel.close()
  await channel.ended

  const old = fakeRun({ rg: '/usr/bin/rg', rgVersion: 'ripgrep 13.0.0\n' })
  const spawnOld = fakeSpawn()
  const channelOld = await createWslTransport('debian', transportOptions(old.run, { spawn: spawnOld.spawn })).open(context().value)
  assert.equal(spawnOld.calls[0].args.includes('--ripgrep'), false)
  channelOld.close()
  await channelOld.ended
})

test('bridges a one-step newer Host serialization version with a content-addressed preload', async () => {
  const shim = serializationCompatibilityShim(16, 15)
  assert.match(shim, /const FROM = 16/u)
  assert.match(shim, /const TO = 15/u)
  assert.match(shim, /copy\[1\] = TO/u)
  const digest = createHash('sha256').update(shim, 'utf8').digest('hex')
  const spawn = fakeSpawn()
  const run = fakeRun({ serialization: 15 })
  const channel = await createWslTransport('debian', transportOptions(run.run, {
    spawn: spawn.spawn,
    hostSerializationVersion: 16,
  })).open(context().value)
  const stageCalls = run.calls.filter(call => call.args.includes('--input-type=module'))
  assert.equal(stageCalls.length, 2)
  assert.equal(stageCalls[1].options.input.toString('utf8'), shim)
  const args = spawn.calls[0].args
  const preload = args.indexOf('--import')
  assert.ok(preload > 0)
  assert.equal(args[preload + 1], `/home/tester/.dsh_desktop_wsl/exec-host/${'a'.repeat(64)}/compat-${digest}.mjs`)
  assert.deepEqual(args.slice(-3), [`/home/tester/.dsh_desktop_wsl/exec-host/${'a'.repeat(64)}/daemon.js`, 'serve', '--stdio'])
  channel.close()
  await channel.ended
})

test('refuses serialization differences larger than one instead of guessing', async () => {
  const spawn = fakeSpawn()
  const transport = createWslTransport('debian', transportOptions(fakeRun({ serialization: 15 }).run, {
    spawn: spawn.spawn,
    hostSerializationVersion: 17,
  }))
  await assert.rejects(
    transport.open(context().value),
    error => error.code === 'EXEC_HOST_WSL_SERIALIZATION_INCOMPATIBLE',
  )
  assert.equal(spawn.calls.length, 0)
})

test('reports missing daemon artifact and staging failures with stable codes', async () => {
  const unavailable = createWslTransport('debian', transportOptions(fakeRun().run, {
    loadDaemon: async () => { throw new Error('artifact missing') },
  }))
  await assert.rejects(unavailable.open(context().value), error => error.code === 'EXEC_HOST_WSL_DAEMON_UNAVAILABLE')

  const run = fakeRun({ stageFailure: true })
  const staged = createWslTransport('debian', transportOptions(run.run))
  await assert.rejects(staged.open(context().value), error => error.code === 'EXEC_HOST_WSL_STAGE_FAILED' && /stage exploded/u.test(error.message))
})

test('close ends stdin, gives the daemon a grace period, then kills only its own wsl.exe child', async () => {
  const spawn = fakeSpawn()
  const channel = await createWslTransport('debian', transportOptions(fakeRun().run, { spawn: spawn.spawn })).open(context().value)
  channel.close()
  channel.close()
  assert.equal(spawn.child().stdin.writableEnded, true)
  assert.equal(spawn.child().killed, false)
  const outcome = await channel.ended
  assert.match(outcome.message, /terminated by SIGTERM/u)
  assert.equal(spawn.child().killed, true)
})

test('cancelling while wsl.exe is still starting rejects without an unhandled child event', async () => {
  const abort = new AbortController()
  const child = new FakeChild()
  const transport = createWslTransport('debian', transportOptions(fakeRun().run, {
    spawn() {
      setImmediate(() => abort.abort())
      return child
    },
  }))
  await assert.rejects(
    transport.open({
      signal: abort.signal,
      progress: { stage() {}, log() {} },
    }),
    /was cancelled/u,
  )
  assert.equal(child.killed, true)
})
