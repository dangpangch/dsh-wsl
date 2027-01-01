import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { handleForDistro, wslWorkspaceTitle } from '../../src/core.js'
import {
  readRemoteWorkspaceMarker,
  remoteWorkspaceMarkerPath,
  WslWorkspaceTitleSync,
} from '../../src/workspace-titles.js'

const WSL_ID = '0123456789abcdef'
const SSH_ID = 'fedcba9876543210'
const wslHost = handleForDistro('Debian')
const wslMarker = { host: wslHost, cwd: '/home/dev/app', directory: 'app' }

function workspace(id, title, placeholderPath) {
  return {
    workspaceId: id,
    defaultEnvironmentId: `environment-${id}`,
    path: placeholderPath,
    title,
    sessionIds: [],
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  }
}

function framesFollow(frames) {
  return async function* follow() {
    for (const frame of frames) yield frame
  }
}

test('derives the execution-host marker path only for placeholder workspace paths', () => {
  const placeholder = resolve('remote-store', WSL_ID, 'project')
  assert.equal(remoteWorkspaceMarkerPath(placeholder), join(dirname(dirname(placeholder)), `${WSL_ID}.json`))
  assert.equal(remoteWorkspaceMarkerPath(resolve('local', 'project')), undefined)
  assert.equal(remoteWorkspaceMarkerPath(resolve('remote-store', 'not-an-id', 'project')), undefined)
  assert.equal(remoteWorkspaceMarkerPath(''), undefined)
})

test('reads a valid execution-host marker and ignores missing, malformed, or foreign files', async t => {
  const store = await mkdtemp(join(tmpdir(), 'dsh-wsl-titles-'))
  t.after(() => rm(store, { recursive: true, force: true }))
  const placeholder = join(store, WSL_ID, 'app')
  const marker = join(store, `${WSL_ID}.json`)
  await mkdir(placeholder, { recursive: true })
  await writeFile(marker, JSON.stringify(wslMarker), 'utf8')
  assert.deepEqual(await readRemoteWorkspaceMarker(placeholder), wslMarker)

  await writeFile(marker, '{not json', 'utf8')
  assert.equal(await readRemoteWorkspaceMarker(placeholder), undefined)
  await writeFile(marker, JSON.stringify({ ...wslMarker, directory: 7 }), 'utf8')
  assert.equal(await readRemoteWorkspaceMarker(placeholder), undefined)
  await rm(marker)
  assert.equal(await readRemoteWorkspaceMarker(placeholder), undefined)
  assert.equal(await readRemoteWorkspaceMarker(resolve('ordinary', 'workspace')), undefined)
})

test('titles WSL workspaces from the baseline and later upserts without touching other workspaces', async () => {
  const wslDefault = resolve('store', WSL_ID, 'app')
  const sshDefault = resolve('store', SSH_ID, 'app')
  const baselineWsl = workspace('wsl-existing', 'app', wslDefault)
  const newWsl = workspace('wsl-new', 'service', resolve('store', '1111111111111111', 'service'))
  const customWsl = workspace('wsl-custom', 'My project', resolve('store', '2222222222222222', 'service'))
  const alreadyTitled = workspace('wsl-already', 'WSL/app', resolve('store', '3333333333333333', 'app'))
  const sshWorkspace = workspace('ssh-one', 'app', sshDefault)
  const localWorkspace = workspace('local-one', 'local', resolve('local', 'app'))
  const markers = new Map([
    [wslDefault, wslMarker],
    [newWsl.path, { host: wslHost, cwd: '/home/dev/service', directory: 'service' }],
    [customWsl.path, wslMarker],
    [alreadyTitled.path, wslMarker],
    [sshDefault, { host: 'ssh:dev', cwd: '/srv/app', directory: 'app' }],
  ])
  const calls = []
  const info = []
  const warnings = []
  const sync = new WslWorkspaceTitleSync({
    follow: framesFollow([
      {
        type: 'baseline',
        value: {
          items: [baselineWsl, customWsl, alreadyTitled, sshWorkspace, localWorkspace],
          environments: [],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      },
      { type: 'upsert', workspace: newWsl, defaultEnv: {} },
      { type: 'upsert', workspace: { ...newWsl, title: 'WSL/service' }, defaultEnv: {} },
      { type: 'upsert', workspace: { ...newWsl, title: 'Renamed by user' }, defaultEnv: {} },
    ]),
    readMarker: async path => markers.get(path),
    rename: async (workspaceId, title) => { calls.push({ workspaceId, title }) },
    logger: {
      info(message) { info.push(message) },
      warn(message) { warnings.push(message) },
    },
  })

  await sync.run(new AbortController().signal)

  assert.deepEqual(calls, [
    { workspaceId: 'wsl-existing', title: 'WSL/app' },
    { workspaceId: 'wsl-new', title: 'WSL/service' },
  ])
  assert.equal(info.length, 2)
  assert.deepEqual(warnings, [])
})

test('does not reapply the prefix after a user renames a workspace while the plugin is running', async () => {
  const placeholder = resolve('store', WSL_ID, 'app')
  const calls = []
  const follow = async function* follow() {
    yield { type: 'upsert', workspace: workspace('wsl-one', 'app', placeholder), defaultEnv: {} }
    yield { type: 'upsert', workspace: workspace('wsl-one', 'WSL/app', placeholder), defaultEnv: {} }
    yield { type: 'upsert', workspace: workspace('wsl-one', 'Renamed by user', placeholder), defaultEnv: {} }
    yield { type: 'upsert', workspace: workspace('wsl-one', 'app', placeholder), defaultEnv: {} }
  }
  const sync = new WslWorkspaceTitleSync({
    follow,
    readMarker: async () => wslMarker,
    rename: async (workspaceId, title) => { calls.push({ workspaceId, title }) },
  })
  await sync.run(new AbortController().signal)
  assert.deepEqual(calls, [{ workspaceId: 'wsl-one', title: 'WSL/app' }])
})

test('logs a rename refusal without stopping later workspaces', async () => {
  const first = resolve('store', '1111111111111111', 'one')
  const second = resolve('store', '2222222222222222', 'two')
  const warnings = []
  const calls = []
  const sync = new WslWorkspaceTitleSync({
    follow: framesFollow([{
      type: 'baseline',
      value: {
        items: [workspace('first', 'one', first), workspace('second', 'two', second)],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    }]),
    readMarker: async path => ({ host: wslHost, cwd: path, directory: basename(path) }),
    rename: async (workspaceId, title) => {
      calls.push({ workspaceId, title })
      if (workspaceId === 'first') throw new Error('registry busy')
    },
    logger: { info() {}, warn(message) { warnings.push(message) } },
  })

  await sync.run(new AbortController().signal)

  assert.deepEqual(calls, [
    { workspaceId: 'first', title: 'WSL/one' },
    { workspaceId: 'second', title: 'WSL/two' },
  ])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not title WSL workspace first: registry busy/u)
})

test('does not report a rename when the authoritative title has already changed', async () => {
  const placeholder = resolve('store', WSL_ID, 'app')
  const info = []
  const argumentsSeen = []
  const sync = new WslWorkspaceTitleSync({
    follow: framesFollow([{
      type: 'upsert',
      workspace: workspace('raced', 'app', placeholder),
      defaultEnv: {},
    }]),
    readMarker: async () => wslMarker,
    rename: async (...args) => {
      argumentsSeen.push(args)
      return false
    },
    logger: { info(message) { info.push(message) }, warn() {} },
  })

  await sync.run(new AbortController().signal)

  assert.deepEqual(argumentsSeen, [['raced', 'WSL/app', 'app']])
  assert.deepEqual(info, [])
})

test('an aborted follow ends quietly and performs no rename', async () => {
  const abort = new AbortController()
  let calls = 0
  const sync = new WslWorkspaceTitleSync({
    follow: async function* follow(signal) {
      abort.abort()
      signal.throwIfAborted()
      yield { type: 'upsert', workspace: workspace('never', 'app', resolve('store', WSL_ID, 'app')) }
    },
    readMarker: async () => { calls++; return wslMarker },
    rename: async () => { calls++ },
  })
  await sync.run(abort.signal)
  assert.equal(calls, 0)
  assert.equal(wslWorkspaceTitle('app'), 'WSL/app')
})
