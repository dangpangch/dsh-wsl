import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { handleForDistro } from '../../src/core.js'
import * as titlePlugin from '../../src/titles.js'

test('the title Host plugin wires the native workspace projection and registry', async t => {
  assert.equal(titlePlugin.name, 'dsh-desktop-wsl-workspace-titles')
  assert.deepEqual(titlePlugin.inject, ['workspaceController', 'workspaceRegistry'])

  const store = await mkdtemp(join(tmpdir(), 'dsh-wsl-title-entry-'))
  t.after(() => rm(store, { recursive: true, force: true }))
  const id = '0123456789abcdef'
  const placeholder = join(store, id, 'project')
  await mkdir(placeholder, { recursive: true })
  await writeFile(join(store, `${id}.json`), JSON.stringify({
    host: handleForDistro('Debian'),
    cwd: '/home/dev/project',
    directory: 'project',
  }), 'utf8')

  let currentTitle = 'project'
  const writes = []
  const infos = []
  let disposer
  const ctx = {
    logger: { info(message) { infos.push(message) }, warn() {} },
    workspaceController: {
      follow: async function* follow() {
        yield {
          type: 'upsert',
          workspace: { workspaceId: 'native-workspace', path: placeholder, title: 'project' },
          defaultEnv: {},
        }
      },
    },
    workspaceRegistry: {
      get(workspaceId) {
        if (workspaceId !== 'native-workspace') return undefined
        return {
          get title() { return currentTitle },
          async setTitle(title) {
            writes.push(title)
            currentTitle = title
          },
        }
      },
    },
    effect(callback) {
      disposer = callback()
    },
  }

  titlePlugin.apply(ctx)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(writes, ['WSL/project'])
  assert.equal(currentTitle, 'WSL/project')
  assert.equal(infos.length, 1)
  assert.equal(typeof disposer, 'function')
  disposer()
})

test('the registry rename guard preserves a title the user changed before the write', async t => {
  const store = await mkdtemp(join(tmpdir(), 'dsh-wsl-title-race-'))
  t.after(() => rm(store, { recursive: true, force: true }))
  const id = '1111111111111111'
  const placeholder = join(store, id, 'project')
  await mkdir(placeholder, { recursive: true })
  await writeFile(join(store, `${id}.json`), JSON.stringify({
    host: handleForDistro('Debian'),
    cwd: '/home/dev/project',
    directory: 'project',
  }), 'utf8')

  let currentTitle = 'Renamed by user'
  const writes = []
  let disposer
  titlePlugin.apply({
    logger: { info() {}, warn() {} },
    workspaceController: {
      follow: async function* follow() {
        yield {
          type: 'upsert',
          workspace: { workspaceId: 'native-workspace', path: placeholder, title: 'project' },
          defaultEnv: {},
        }
      },
    },
    workspaceRegistry: {
      get() {
        return {
          get title() { return currentTitle },
          async setTitle(title) { writes.push(title); currentTitle = title },
        }
      },
    },
    effect(callback) { disposer = callback() },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(writes, [])
  assert.equal(currentTitle, 'Renamed by user')
  disposer()
})
