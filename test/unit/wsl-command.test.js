import assert from 'node:assert/strict'
import test from 'node:test'
import {
  WslCommandError,
  resolveWslExecutable,
  runWsl,
} from '../../src/wsl-command.js'

test('resolves the inbox wsl.exe path from SystemRoot', () => {
  assert.equal(
    resolveWslExecutable({ platform: 'win32', env: { SystemRoot: 'D:\\Windows' } }),
    'D:\\Windows\\System32\\wsl.exe',
  )
  assert.equal(resolveWslExecutable({ platform: 'win32', env: {} }), 'C:\\Windows\\System32\\wsl.exe')
})

test('passes arguments literally, without a shell', async () => {
  const argument = 'a b; "quoted" $(echo no) & 数据'
  const result = await runWsl(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', argument])
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.toString('utf8'), argument)
})

test('writes binary input and captures stderr separately', async () => {
  const result = await runWsl(process.execPath, [
    '-e',
    'const chunks=[];process.stdin.on("data",c=>chunks.push(c));process.stdin.on("end",()=>{const b=Buffer.concat(chunks);process.stdout.write(Buffer.from([...b].reverse()));process.stderr.write("diagnostic")})',
  ], { input: Buffer.from([1, 2, 3, 255]) })
  assert.equal(result.exitCode, 0)
  assert.deepEqual([...result.stdout], [255, 3, 2, 1])
  assert.equal(result.stderr.toString(), 'diagnostic')
})

test('returns non-zero exits to the caller', async () => {
  const result = await runWsl(process.execPath, ['-e', 'process.stderr.write("no distro");process.exit(7)'])
  assert.equal(result.exitCode, 7)
  assert.equal(result.stderr.toString(), 'no distro')
})

test('maps a missing executable to WSL_UNAVAILABLE', async () => {
  await assert.rejects(
    runWsl('dsh-command-that-does-not-exist', []),
    error => error instanceof WslCommandError && error.code === 'WSL_UNAVAILABLE',
  )
})

test('times out and settles only once', async () => {
  await assert.rejects(
    runWsl(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 50 }),
    error => error instanceof WslCommandError && error.code === 'WSL_COMMAND_TIMEOUT',
  )
})

test('abort before spawn rejects even with a buffered input', async () => {
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(
    runWsl(process.execPath, ['-e', 'process.stdin.resume()'], { input: Buffer.alloc(1024), signal: abort.signal }),
    error => error instanceof WslCommandError && error.code === 'WSL_COMMAND_ABORTED',
  )
})

