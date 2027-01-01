/**
 * Give workspaces backed by this plugin's WSL execution hosts a visible WSL/
 * title prefix. DSH's built-in "Add a folder on another machine" flow still
 * owns workspace creation and the native sidebar; this module only reacts to
 * the resulting Workspace records.
 */

import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isWslHostHandle, wslWorkspaceTitle } from './core.js'

const WORKSPACE_ID_PATTERN = /^[0-9a-f]{16}$/u

/**
 * Locate the marker the built-in execution-host workspace store writes beside
 * its placeholder directory. The store layout is:
 *
 *   <store>/<id>/<folder-name>   placeholder registered as the workspace
 *   <store>/<id>.json            { host, cwd, directory }
 *
 * @param {string} placeholderPath main directory of the native workspace
 * @returns {string | undefined} absolute marker path, or undefined for a path
 *   that cannot belong to the execution-host store
 */
export function remoteWorkspaceMarkerPath(placeholderPath) {
  if (typeof placeholderPath !== 'string' || placeholderPath === '') return undefined
  const idDirectory = dirname(placeholderPath)
  const id = basename(idDirectory)
  if (!WORKSPACE_ID_PATTERN.test(id)) return undefined
  return join(dirname(idDirectory), `${id}.json`)
}

/**
 * Read the execution-host marker for a placeholder workspace without trusting
 * its contents. Missing, corrupt and foreign markers all read as undefined.
 *
 * @param {string} placeholderPath main directory of the native workspace
 * @returns {Promise<{ host: string, cwd: string, directory: string } | undefined>}
 */
export async function readRemoteWorkspaceMarker(placeholderPath) {
  const marker = remoteWorkspaceMarkerPath(placeholderPath)
  if (marker === undefined) return undefined
  let value
  try {
    value = JSON.parse(await readFile(marker, 'utf8'))
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { host, cwd, directory } = value
  if (typeof host !== 'string' || typeof cwd !== 'string' || typeof directory !== 'string' || directory === '') {
    return undefined
  }
  return { host, cwd, directory }
}

/**
 * Applies the WSL/ title once to each WSL-backed workspace created through
 * DSH's execution-host flow. A title the user already customised is left
 * alone, and each workspace identity is considered at most once per plugin
 * lifetime so a user rename is not undone.
 */
export class WslWorkspaceTitleSync {
  #follow
  #readMarker
  #rename
  #logger
  #attempted = new Set()

  /**
   * @param {{
   *   follow: (signal: AbortSignal) => AsyncIterable<any>,
   *   readMarker?: typeof readRemoteWorkspaceMarker,
   *   rename: (workspaceId: string, title: string, defaultTitle: string) => Promise<boolean | void> | boolean | void,
   *   logger?: { info(message: string): void, warn(message: string): void },
   * }} options
   */
  constructor(options) {
    this.#follow = options.follow
    this.#readMarker = options.readMarker ?? readRemoteWorkspaceMarker
    this.#rename = options.rename
    this.#logger = options.logger ?? { info() {}, warn() {} }
  }

  /**
   * Follow the native Workspace projection until the signal aborts.
   *
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  async run(signal) {
    try {
      for await (const frame of this.#follow(signal)) {
        if (signal.aborted) return
        if (frame?.type === 'baseline') {
          for (const workspace of frame.value?.items ?? []) await this.#consider(workspace, signal)
        } else if (frame?.type === 'upsert') {
          await this.#consider(frame.workspace, signal)
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }

  async #consider(workspace, signal) {
    if (signal.aborted || workspace === null || typeof workspace !== 'object') return
    const { workspaceId, path, title } = workspace
    if (typeof workspaceId !== 'string' || this.#attempted.has(workspaceId)) return

    let marker
    try {
      marker = await this.#readMarker(path)
    } catch (error) {
      this.#logger.warn(`dsh-desktop-wsl: could not inspect workspace ${workspaceId}: ${messageOf(error)}`)
      return
    }
    if (signal.aborted || marker === undefined || !isWslHostHandle(marker.host)) return
    if (this.#attempted.has(workspaceId)) return

    // From here on this Workspace identity is settled for this plugin lifetime:
    // either the title is already right, the user chose another title, or the
    // single rename below succeeds or fails. Later upserts cannot rename it
    // again, so manual renames are never overwritten.
    this.#attempted.add(workspaceId)
    const expected = wslWorkspaceTitle(marker.directory)
    if (title === expected || title !== marker.directory) return

    try {
      const renamed = await this.#rename(workspaceId, expected, marker.directory)
      if (renamed !== false) {
        this.#logger.info(`dsh-desktop-wsl: titled WSL workspace ${workspaceId} as "${expected}"`)
      }
    } catch (error) {
      this.#logger.warn(`dsh-desktop-wsl: could not title WSL workspace ${workspaceId}: ${messageOf(error)}`)
    }
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
