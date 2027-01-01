/** Host plugin row: add DSH's Linux Bash tool to every WSL-backed Agent. */

import { WslAgentShells } from './agent-shell.js'

export const name = 'dsh-desktop-wsl-agent-shells'
export const inject = ['agents', 'workingDirectory', 'tools', 'loader']

/**
 * Install the per-Agent shell for live and future Sessions. Existing Agents are
 * handled when the plugin reloads, so a resumed WSL Session gets the tool too.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export async function apply(ctx) {
  const shells = new WslAgentShells({
    workingDirectory: ctx.workingDirectory,
    tools: ctx.tools,
    loader: ctx.loader,
    logger: {
      info: message => ctx.logger.info(message),
      warn: message => ctx.logger.warn(message),
    },
  })
  ctx.effect(() => () => shells.dispose(), 'dsh-desktop-wsl.agent-shells')
  ctx.on('agent/created', async ({ agent }) => {
    await shells.ensure(agent)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    void shells.forget(agent)
  })
  for (const agent of ctx.agents.list()) await shells.ensure(agent)
}
