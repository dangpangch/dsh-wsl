/** Enumerate WSL distributions without starting any of them. */

import { parseWslDistros, parseWslNames } from './core.js'
import { WslCommandError, resolveWslExecutable, runWsl } from './wsl-command.js'

function conciseError(stderr) {
  const text = Buffer.from(stderr).toString('utf8').replaceAll('\0', '').trim()
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text
}

function failure(result, action) {
  const detail = conciseError(result.stderr)
  const status = result.exitCode === null ? `terminated by ${String(result.signal)}` : `exited with code ${result.exitCode}`
  return new WslCommandError('WSL_DISCOVERY_FAILED', `Could not ${action}: wsl.exe ${status}${detail === '' ? '.' : `: ${detail}`}`, {
    exitCode: result.exitCode,
  })
}

/**
 * Read installed distributions and their WSL versions.
 *
 * @param {{ run?: typeof runWsl, executable?: string, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ name: string, version: 1 | 2, isDefault: boolean, supported: boolean }[]>}
 */
export async function discoverWslDistros(options = {}) {
  const { run = runWsl, executable = resolveWslExecutable(), timeoutMs = 10_000, signal } = options
  const command = (args) => run(executable, args, { timeoutMs, ...(signal === undefined ? {} : { signal }) })

  const quiet = await command(['--list', '--quiet'])
  if (quiet.exitCode !== 0) throw failure(quiet, 'list WSL distributions')
  const names = parseWslNames(quiet.stdout)
  if (names.length === 0) return []

  const verbose = await command(['--list', '--verbose'])
  if (verbose.exitCode !== 0) throw failure(verbose, 'read WSL distribution versions')
  return parseWslDistros(verbose.stdout, names)
}

