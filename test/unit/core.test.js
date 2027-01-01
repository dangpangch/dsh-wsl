import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decodeWslOutput,
  displayNameForDistro,
  handleForDistro,
  isWslHostHandle,
  parseWslDistros,
  parseWslNames,
  WSL_HOST_HANDLE_PREFIX,
  wslWorkspaceTitle,
} from '../../src/core.js'

test('decodes UTF-16LE wsl.exe tables, including byte order marks and nulls', () => {
  const text = '  NAME      STATE    VERSION\r\n* Debian    Running  2\r\n'
  const encoded = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  assert.equal(decodeWslOutput(encoded), '  NAME      STATE    VERSION\n* Debian    Running  2\n')
})

test('keeps UTF-8 output intact', () => {
  assert.equal(decodeWslOutput(Buffer.from('Ubuntu-24.04\n数据\n', 'utf8')), 'Ubuntu-24.04\n数据\n')
})

test('parses names with spaces and preserves enumeration order', () => {
  const names = parseWslNames(Buffer.from('Ubuntu\r\nMy Linux\r\n\r\nDebian\r\n', 'utf16le'))
  assert.deepEqual(names, ['Ubuntu', 'My Linux', 'Debian'])
})

test('reads version and default marker without depending on localized state text', () => {
  const verbose = [
    '  NAME            STATE             VERSION',
    '* Ubuntu          Running           2',
    '  My Linux        Em execução       2',
    '  Legacy          Stopped           1',
    '  Broken line',
    '',
  ].join('\n')
  const distros = parseWslDistros(verbose, ['Ubuntu', 'My Linux', 'Legacy', 'Missing', 'Broken line'])
  assert.deepEqual(distros, [
    { name: 'Ubuntu', version: 2, isDefault: true, supported: true },
    { name: 'My Linux', version: 2, isDefault: false, supported: true },
    { name: 'Legacy', version: 1, isDefault: false, supported: false },
  ])
})

test('does not confuse a distro whose name is a prefix of another', () => {
  const verbose = '  NAME       STATE    VERSION\n  Ubuntu     Stopped  2\n  Ubuntu Dev Running  2\n'
  assert.deepEqual(parseWslDistros(verbose, ['Ubuntu', 'Ubuntu Dev']).map(item => [item.name, item.version]), [
    ['Ubuntu', 2],
    ['Ubuntu Dev', 2],
  ])
})

test('a row without a matching enumerated name is ignored', () => {
  assert.deepEqual(parseWslDistros('  Ghost   Running   2\n', ['Debian']), [])
})

test('host handles are stable, opaque and injective across unusual names', () => {
  const names = ['Ubuntu', 'Ubuntu ', 'My Linux', '数据:机器', 'a/b?c#d']
  const handles = names.map(handleForDistro)
  assert.equal(new Set(handles).size, names.length)
  assert.equal(handleForDistro('My Linux'), handleForDistro('My Linux'))
  assert.ok(handles.every(handle => /^dsh-desktop-wsl:[A-Za-z0-9_-]+$/u.test(handle)))
  assert.equal(displayNameForDistro('My Linux'), 'WSL · My Linux')
  assert.ok(handles.every(isWslHostHandle))
  assert.equal(isWslHostHandle('ssh:build'), false)
  assert.equal(isWslHostHandle(undefined), false)
  assert.equal(handleForDistro('Debian').startsWith(WSL_HOST_HANDLE_PREFIX), true)
  assert.equal(wslWorkspaceTitle('app'), 'WSL/app')
})

test('rejects empty or multi-line host names', () => {
  assert.throws(() => handleForDistro(''), /non-empty single-line/u)
  assert.throws(() => handleForDistro('Debian\nother'), /non-empty single-line/u)
  assert.throws(() => handleForDistro('Debian\0'), /non-empty single-line/u)
})
