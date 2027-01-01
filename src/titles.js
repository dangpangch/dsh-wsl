/** Host plugin row: decorate WSL execution-host workspaces in DSH's native sidebar. */

import { WslWorkspaceTitleSync } from './workspace-titles.js'

export const name = 'dsh-desktop-wsl-workspace-titles'
export const inject = ['workspaceController', 'workspaceRegistry']

/**
 * Observe the native Workspace projection and title only workspaces that carry
 * a marker issued by this plugin's execution-host registrations.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const controller = new AbortController()
  const sync = new WslWorkspaceTitleSync({
    follow: signal => ctx.workspaceController.follow(signal),
    rename: async (workspaceId, title, defaultTitle) => {
      const workspace = ctx.workspaceRegistry.get(workspaceId)
      if (workspace === undefined) return false
      // The follow frame can be older than the user's latest rename. Re-read
      // the authoritative title right before writing so a queued default-title
      // frame never overwrites a title the user just chose.
      if (workspace.title !== defaultTitle) return false
      await workspace.setTitle(title)
      return true
    },
    logger: {
      info: message => ctx.logger.info(message),
      warn: message => ctx.logger.warn(message),
    },
  })
  ctx.effect(() => {
    void sync.run(controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        ctx.logger.warn(`dsh-desktop-wsl: WSL workspace title sync stopped: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    return () => {
      controller.abort()
    }
  }, 'dsh-desktop-wsl.workspace-titles')
}
