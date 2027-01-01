import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { parseDaemonArtifact } from '../../src/daemon-artifact.js'

function artifact(metadata = {
  version: '0.4.0-rc.2',
  protocol: { major: 1, minor: 0 },
  capabilities: [],
  node: '^24.22.3 || >=26.13.1',
}) {
  return `// dsh-exec-host-daemon ${JSON.stringify(metadata)}\nconsole.log('daemon body')\n`
}

test('reads the daemon banner and hashes the complete UTF-8 artifact', () => {
  const source = artifact()
  const parsed = parseDaemonArtifact(source)
  assert.equal(parsed.version, '0.4.0-rc.2')
  assert.deepEqual(parsed.protocol, { major: 1, minor: 0 })
  assert.deepEqual(parsed.capabilities, [])
  assert.equal(parsed.node, '^24.22.3 || >=26.13.1')
  assert.equal(parsed.digest, createHash('sha256').update(source, 'utf8').digest('hex'))
  assert.equal(parsed.source, source)
})

test('rejects missing, oversized, non-JSON and malformed banners', () => {
  assert.throws(() => parseDaemonArtifact("console.log('x')\n"), /no valid metadata/u)
  assert.throws(() => parseDaemonArtifact(`// dsh-exec-host-daemon ${' '.repeat(5000)}\n`), /no valid metadata/u)
  assert.throws(() => parseDaemonArtifact('// dsh-exec-host-daemon {not json}\n'), /not valid JSON/u)
  assert.throws(() => parseDaemonArtifact(artifact({
    version: 'x', protocol: { major: 1, minor: 0 }, capabilities: [], node: '',
  })), /unsupported shape/u)
  assert.throws(() => parseDaemonArtifact(artifact({
    version: 'x', protocol: { major: 1, minor: 0 }, capabilities: ['repeat', 'repeat'], node: '>=20',
  })), /unsupported shape/u)
})

