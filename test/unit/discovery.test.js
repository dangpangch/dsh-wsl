import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverWslDistros } from '../../src/discovery.js'

const utf16 = text => Buffer.from(text, 'utf16le')

function fakeRunner(responses) {
  const calls = []
  return {
    calls,
    async run(executable, args, options) {
      calls.push({ executable, args, options })
      const response = responses[args.join(' ')]
      if (response instanceof Error) throw response
      return response ?? { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
    },
  }
}

test('enumerates with two read-only wsl.exe calls and no distribution start', async () => {
  const runner = fakeRunner({
    '--list --quiet': { stdout: utf16('Debian\r\nUbuntu\r\n'), stderr: Buffer.alloc(0), exitCode: 0, signal: null },
    '--list --verbose': {
      stdout: utf16('  NAME      STATE      VERSION\r\n  Debian    Running    2\r\n* Ubuntu    Stopped    2\r\n'),
      stderr: Buffer.alloc(0), exitCode: 0, signal: null,
    },
  })
  const result = await discoverWslDistros({ run: runner.run, executable: 'wsl.exe' })
  assert.deepEqual(result, [
    { name: 'Debian', version: 2, isDefault: false, supported: true },
    { name: 'Ubuntu', version: 2, isDefault: true, supported: true },
  ])
  assert.deepEqual(runner.calls.map(call => call.args), [['--list', '--quiet'], ['--list', '--verbose']])
  assert.equal(runner.calls.some(call => call.args.includes('-d') || call.args.includes('--distribution')), false)
})

test('an empty installation needs no version query', async () => {
  const runner = fakeRunner({
    '--list --quiet': { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, signal: null },
  })
  assert.deepEqual(await discoverWslDistros({ run: runner.run, executable: 'wsl.exe' }), [])
  assert.equal(runner.calls.length, 1)
})

test('keeps WSL1 rows so the registry can report and exclude them', async () => {
  const runner = fakeRunner({
    '--list --quiet': { stdout: utf16('Old\r\n'), stderr: Buffer.alloc(0), exitCode: 0, signal: null },
    '--list --verbose': {
      stdout: utf16('  NAME  STATE    VERSION\r\n  Old   Stopped  1\r\n'),
      stderr: Buffer.alloc(0), exitCode: 0, signal: null,
    },
  })
  assert.deepEqual(await discoverWslDistros({ run: runner.run, executable: 'wsl.exe' }), [
    { name: 'Old', version: 1, isDefault: false, supported: false },
  ])
})

test('classifies a non-zero listing with a bounded diagnostic', async () => {
  const runner = fakeRunner({
    '--list --quiet': { stdout: Buffer.alloc(0), stderr: Buffer.from('denied\r\n'), exitCode: 5, signal: null },
  })
  await assert.rejects(
    discoverWslDistros({ run: runner.run, executable: 'wsl.exe' }),
    error => error.code === 'WSL_DISCOVERY_FAILED' && error.exitCode === 5 && /denied/u.test(error.message),
  )
  assert.equal(runner.calls.length, 1)
})

