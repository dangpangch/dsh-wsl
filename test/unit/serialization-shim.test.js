import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import v8 from 'node:v8'
import { serializationCompatibilityShim } from '../../src/transport.js'
import { runWsl } from '../../src/wsl-command.js'

const nativeVersion = Buffer.from(v8.serialize(undefined))[1]

async function preload(t, version) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-wsl-preload-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'compat.mjs')
  await writeFile(file, version)
  return pathToFileURL(file).href
}

test('the generated newer-Host shim lets the daemon Node decode the next format version', async t => {
  if (nativeVersion >= 255) return t.skip('serialization version cannot be incremented')
  const preloadUrl = await preload(t, serializationCompatibilityShim(nativeVersion + 1, nativeVersion))
  const payload = Buffer.from(v8.serialize({ answer: 42, text: '数据' }))
  payload[1] = nativeVersion + 1
  const result = await runWsl(process.execPath, [
    '--import', preloadUrl, '--input-type=module', '-e',
    "import { deserialize } from 'node:v8'; console.log(JSON.stringify(deserialize(Buffer.from(process.argv[1], 'hex'))))",
    payload.toString('hex'),
  ], { timeoutMs: 15_000 })
  assert.equal(result.exitCode, 0, result.stderr.toString('utf8'))
  assert.deepEqual(JSON.parse(result.stdout.toString('utf8').trim()), { answer: 42, text: '数据' })
})

test('the generated older-Host shim stamps a newer Node serialization with the Host version', async t => {
  if (nativeVersion <= 1) return t.skip('serialization version cannot be decremented')
  const preloadUrl = await preload(t, serializationCompatibilityShim(nativeVersion - 1, nativeVersion))
  const result = await runWsl(process.execPath, [
    '--import', preloadUrl, '--input-type=module', '-e',
    "import { serialize } from 'node:v8'; console.log(Buffer.from(serialize({ value: 1 })).subarray(0, 2).toString('hex'))",
  ], { timeoutMs: 15_000 })
  assert.equal(result.exitCode, 0, result.stderr.toString('utf8'))
  assert.equal(result.stdout.toString('utf8').trim(), `ff${(nativeVersion - 1).toString(16).padStart(2, '0')}`)
})

