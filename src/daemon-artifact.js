/** Read and validate the execution-host daemon bundled with this plugin. */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const BANNER_PREFIX = '// dsh-exec-host-daemon '

/**
 * Parse the metadata banner of a DSH execution-host daemon artifact.
 *
 * @param {string} source complete JavaScript artifact.
 * @returns {{ source: string, version: string, protocol: { major: number, minor: number }, capabilities: readonly string[], node: string, digest: string }}
 */
export function parseDaemonArtifact(source) {
  if (typeof source !== 'string') throw new TypeError('Daemon artifact source must be a string')
  const newline = source.indexOf('\n')
  const banner = newline < 0 ? '' : source.slice(0, newline)
  if (!banner.startsWith(BANNER_PREFIX) || Buffer.byteLength(banner) > 4096) {
    throw new Error('The installed execution-host daemon artifact has no valid metadata banner.')
  }
  let metadata
  try {
    metadata = JSON.parse(banner.slice(BANNER_PREFIX.length))
  } catch (cause) {
    throw new Error('The installed execution-host daemon metadata is not valid JSON.', { cause })
  }
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)
    || typeof metadata.version !== 'string' || metadata.version === ''
    || typeof metadata.node !== 'string' || metadata.node === ''
    || metadata.protocol === null || typeof metadata.protocol !== 'object'
    || !Number.isInteger(metadata.protocol.major) || metadata.protocol.major < 0
    || !Number.isInteger(metadata.protocol.minor) || metadata.protocol.minor < 0
    || !Array.isArray(metadata.capabilities)
    || metadata.capabilities.some(name => typeof name !== 'string' || name === '')
    || new Set(metadata.capabilities).size !== metadata.capabilities.length) {
    throw new Error('The installed execution-host daemon metadata has an unsupported shape.')
  }
  return {
    source,
    version: metadata.version,
    protocol: { major: metadata.protocol.major, minor: metadata.protocol.minor },
    capabilities: metadata.capabilities,
    node: metadata.node,
    digest: createHash('sha256').update(source, 'utf8').digest('hex'),
  }
}

/**
 * Resolve and read the daemon artifact from this plugin's pinned
 * `@deepseek-ai/dsh-exec-host` dependency. The artifact is data only and is
 * never executed on Windows. The DSH Desktop version is not part of this
 * lookup; compatibility with the Host is negotiated by DSH's daemon protocol.
 *
 * @returns {Promise<ReturnType<typeof parseDaemonArtifact>>}
 */
export async function loadInstalledDaemon() {
  try {
    const resolved = import.meta.resolve('@deepseek-ai/dsh-exec-host/daemon.js')
    return parseDaemonArtifact(await readFile(fileURLToPath(resolved), 'utf8'))
  } catch (cause) {
    throw new Error('Cannot read the execution-host daemon bundled with dsh-desktop-wsl. Reinstall this plugin so its @deepseek-ai/dsh-exec-host dependency is present.', { cause })
  }
}
