import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runWsl } from '../../src/wsl-command.js'

const script = await readFile(new URL('../../src/stage-daemon.mjs', import.meta.url), 'utf8')

async function invoke(target, digest, artifact) {
  return runWsl(process.execPath, ['--input-type=module', '-e', script, '--', target, digest], {
    input: artifact,
    timeoutMs: 15_000,
  })
}

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh wsl stage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('the WSL launcher stages binary content atomically under a path with spaces and reuses a matching file', async t => {
  const directory = await workspace(t)
  const target = join(directory, '缓存 dir', 'daemon.js')
  const source = Buffer.from("console.log('staged by WSL launcher')\n")
  const digest = createHash('sha256').update(source).digest('hex')

  const first = await invoke(target, digest, source)
  assert.equal(first.exitCode, 0, first.stderr.toString('utf8'))
  assert.deepEqual(JSON.parse(first.stdout.toString('utf8')), { status: 'staged', path: target, bytes: source.length })
  assert.deepEqual(await readFile(target), source)

  const second = await invoke(target, digest, source)
  assert.equal(second.exitCode, 0)
  assert.equal(JSON.parse(second.stdout.toString('utf8')).status, 'reused')
  assert.deepEqual((await readdir(join(directory, '缓存 dir'))).filter(name => name.endsWith('.tmp')), [])
})

test('a corrupted cached artifact is not reused and is replaced only after verifying the incoming digest', async t => {
  const directory = await workspace(t)
  const target = join(directory, 'daemon.js')
  const source = Buffer.from('verified content\n')
  const digest = createHash('sha256').update(source).digest('hex')
  await writeFile(target, 'corrupt')

  const result = await invoke(target, digest, source)
  assert.equal(result.exitCode, 0, result.stderr.toString('utf8'))
  assert.equal(JSON.parse(result.stdout.toString('utf8')).status, 'staged')
  assert.deepEqual(await readFile(target), source)
})

test('a digest mismatch writes neither the target nor a temporary file', async t => {
  const directory = await workspace(t)
  const target = join(directory, 'daemon.js')
  const result = await invoke(target, '0'.repeat(64), Buffer.from('other content'))
  assert.notEqual(result.exitCode, 0)
  assert.match(result.stderr.toString('utf8'), /digest mismatch/u)
  assert.deepEqual(await readdir(directory), [])
})

