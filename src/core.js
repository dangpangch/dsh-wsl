/**
 * Pure WSL discovery and identity helpers. No process or file access lives here.
 */

/** Prefix shared by the opaque handles this plugin registers with `execHosts`. */
export const WSL_HOST_HANDLE_PREFIX = 'dsh-desktop-wsl:'

/** Prefix applied to the display titles of workspaces backed by WSL. */
export const WSL_WORKSPACE_TITLE_PREFIX = 'WSL/'

/** Directory in the WSL user's home reserved for everything this plugin writes there. */
export const WSL_PLUGIN_DIRECTORY = '.dsh_desktop_wsl'

/**
 * Decode the two encodings produced by wsl.exe administration commands.
 * Linux command output is UTF-8; wsl.exe's own table output can be UTF-16LE.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeWslOutput(bytes) {
  const buffer = Buffer.from(bytes)
  const hasBom = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe
  const looksUtf16 = !hasBom && buffer.includes(0)
  if (hasBom || looksUtf16) {
    const start = hasBom ? 2 : 0
    return buffer.subarray(start).toString('utf16le').replaceAll('\0', '').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  }
  return buffer.toString('utf8').replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

/**
 * Parse `wsl.exe --list --quiet`. Names are returned in WSL's order.
 *
 * @param {Uint8Array | string} output
 * @returns {string[]}
 */
export function parseWslNames(output) {
  const text = typeof output === 'string' ? output : decodeWslOutput(output)
  return text
    .replace(/^\uFEFF/u, '')
    .split('\n')
    .map(line => line.replaceAll('\0', '').trim())
    .filter(line => line !== '')
}

/**
 * Join `--list --quiet` names with the version column of `--list --verbose`.
 *
 * The verbose table is localized and its state label may contain spaces, while
 * distribution names may contain spaces too. Matching each row against the
 * separately enumerated exact names avoids relying on either column's width.
 *
 * @param {Uint8Array | string} verboseOutput
 * @param {readonly string[]} names
 * @returns {{ name: string, version: 1 | 2, isDefault: boolean, supported: boolean }[]}
 */
export function parseWslDistros(verboseOutput, names) {
  const text = typeof verboseOutput === 'string' ? verboseOutput : decodeWslOutput(verboseOutput)
  const ordered = [...new Set(names)].filter(name => typeof name === 'string' && name !== '' && !/[\0\r\n]/u.test(name))
  const longestFirst = [...ordered].sort((left, right) => right.length - left.length)
  const found = new Map()

  for (const rawLine of text.replace(/^\uFEFF/u, '').split('\n')) {
    const line = rawLine.replaceAll('\0', '').trim()
    if (line === '') continue
    const versionMatch = /\s+([12])\s*$/u.exec(line)
    if (versionMatch === null) continue
    const withoutVersion = line.slice(0, versionMatch.index).trimEnd()
    const marked = withoutVersion.startsWith('*')
    const body = (marked ? withoutVersion.slice(1) : withoutVersion).trimStart()
    const name = longestFirst.find(candidate => body.startsWith(candidate)
      && (body.length === candidate.length || /\s/u.test(body[candidate.length])))
    if (name === undefined || found.has(name)) continue
    const version = Number(versionMatch[1])
    found.set(name, { name, version, isDefault: marked, supported: version === 2 })
  }

  return ordered.flatMap(name => found.get(name) ?? [])
}

/**
 * Stable opaque execution-host handle for one enumerated WSL distribution.
 * Base64url keeps arbitrary distribution names out of delimiter-based parsing.
 *
 * @param {string} distro
 * @returns {string}
 */
export function handleForDistro(distro) {
  if (typeof distro !== 'string' || distro === '' || /[\0\r\n]/u.test(distro)) {
    throw new TypeError('WSL distribution name must be a non-empty single-line string')
  }
  return `${WSL_HOST_HANDLE_PREFIX}${Buffer.from(distro, 'utf8').toString('base64url')}`
}

/**
 * Human-readable execution-host label shown by DSH's existing host UI.
 *
 * @param {string} distro
 * @returns {string}
 */
export function displayNameForDistro(distro) {
  return `WSL · ${distro}`
}

/**
 * Whether a host handle was issued by this plugin.
 *
 * @param {unknown} handle
 * @returns {boolean}
 */
export function isWslHostHandle(handle) {
  return typeof handle === 'string' && handle.startsWith(WSL_HOST_HANDLE_PREFIX)
}

/**
 * Display title for a workspace whose backing directory lives in WSL.
 *
 * @param {string} directory remote directory name recorded by DSH
 * @returns {string}
 */
export function wslWorkspaceTitle(directory) {
  return `${WSL_WORKSPACE_TITLE_PREFIX}${directory}`
}
