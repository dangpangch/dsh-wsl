/** DSH Desktop Host plugin: discover WSL2 and register it as execution hosts. */

import { discoverWslDistros } from './discovery.js'
import { WslHostRegistry } from './registry.js'
import { createWslTransport } from './transport.js'
import { resolveWslExecutable } from './wsl-command.js'

export const name = 'dsh-desktop-wsl'
export const inject = ['execHosts']

/**
 * Activate the Host plugin. Hosts appear asynchronously in DSH's existing
 * remote-workspace flow; activation does not start any WSL distribution.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  if (process.platform !== 'win32') {
    throw new Error('dsh-desktop-wsl requires Windows with WSL2.')
  }
  const executable = resolveWslExecutable()
  const registry = new WslHostRegistry({
    execHosts: ctx.execHosts,
    discover: () => discoverWslDistros({ executable }),
    transportFactory: distro => createWslTransport(distro, { executable }),
    logger: {
      info: message => ctx.logger.info(message),
      warn: message => ctx.logger.warn(message),
    },
  })
  ctx.effect(() => {
    void registry.start().catch(error => {
      ctx.logger.warn(`dsh-desktop-wsl: WSL host bootstrap failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return async () => {
      await registry.dispose()
    }
  }, 'dsh-desktop-wsl.execution-hosts')
}

