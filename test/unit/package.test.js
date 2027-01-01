import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import test from 'node:test'

const root = new URL('../../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')

test('the package is a Host bundle with a compatible DSH range and a pinned daemon artifact', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.2')
  assert.equal(pkg.dependencies['@deepseek-ai/dsh-exec-host'], '0.4.0-rc.2')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['.'], './src/index.js')
  assert.equal(pkg.exports['./titles'], './src/titles.js')
  assert.equal(pkg.exports['./bash'], './src/bash.js')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  for (const required of ['src', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'LICENSE', 'docs']) {
    assert.ok(pkg.files.includes(required), `files must include ${required}`)
  }
  assert.equal(pkg.scripts['test:integration'], 'node scripts/run-integration.mjs')
  assert.match(await read('cordis.patch.yml'), /name: dsh-desktop-wsl/u)
  const patch = await read('cordis.patch.yml')
  assert.match(patch, /id: dsh-desktop-wsl-workspace-titles[\s\S]*?name: dsh-desktop-wsl\/titles/u)
  assert.match(patch, /id: dsh-desktop-wsl-agent-shells[\s\S]*?name: dsh-desktop-wsl\/bash/u)
  assert.doesNotMatch(patch, /preset-wsl|tool-bash|tool-pwsh|dsh-agent-preset/u)
})

test('both installed locales describe the capability and limitations without a missing detail page', async () => {
  for (const locale of ['en', 'zh']) {
    const metadata = JSON.parse(await read(`locale/${locale}.json`)).meta
    assert.equal(typeof metadata.title, 'string')
    assert.equal(typeof metadata.description, 'string')
    assert.ok(metadata.title.length > 3)
    assert.ok(metadata.description.length > 80)
    assert.equal('detail' in metadata, false)
  }
})

test('the icon is a small self-contained SVG and packaged documentation exists', async () => {
  const icon = await read('icon.svg')
  const bytes = await stat(new URL('icon.svg', root))
  assert.match(icon, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="36" height="36" viewBox="0 0 36 36"/u)
  assert.ok(bytes.size < 256 * 1024)
  assert.doesNotMatch(icon, /<(?:script|style|image|foreignObject|text)\b/u)
  const readme = await read('README.md')
  assert.ok(readme.length > 1000)
  assert.match(readme, /@deepseek-ai\/dsh-client-ui-exec-host/u)
  assert.match(readme, /WSL\/<工作区名>/u)
  assert.match(readme, /Linux Bash/u)
  assert.match(readme, /\.dsh_desktop_wsl\/exec-host\/<sha256>\//u)
  assert.doesNotMatch(readme, /切换为 \*\*WSL\*\*|WSL Agent 预设|^.*WSL 预设.*$/mu)
  assert.ok((await read('docs/adr/0001-reuse-dsh-exec-host.md')).length > 500)
})
