/**
 * Per-Agent Linux Bash for Sessions whose tools target one of this plugin's
 * WSL execution hosts. DSH's own tool-bash implementation is mounted into the
 * Agent scope, so built-in Agent presets keep their names and composition.
 */

import { isWslHostHandle } from './core.js'

const TOOL_BASH_PACKAGE = '@deepseek-ai/dsh-tool-bash'
const LINUX_SHELL_TOOL = 'bash'
/** Windows built-in Standard and Minimal expose this local-only shell tool. */
const LOCAL_ONLY_WINDOWS_SHELL = 'pwsh'

export class WslAgentShells {
  #workingDirectory
  #tools
  #loader
  #logger
  #children = new Map()
  #mounts = new Map()
  #active = true

  /**
   * @param {{
   *   workingDirectory: { host(session: any): { id: string, cwd: string } | undefined },
   *   tools: { getRegistration(name: string, scope?: any): unknown },
   *   loader: { import(name: string, getOuterStack?: () => any): Promise<any>, unwrapExports(exports: any): any },
   *   logger?: { info(message: string): void, warn(message: string): void },
   * }} options
   */
  constructor(options) {
    this.#workingDirectory = options.workingDirectory
    this.#tools = options.tools
    this.#loader = options.loader
    this.#logger = options.logger ?? { info() {}, warn() {} }
  }

  /**
   * Install the Linux Bash tool and hide the local-only PowerShell tool for one
   * Agent whose Session targets this plugin's WSL host. Other Agents are left
   * untouched. Repeated calls for the same Agent share one installation.
   *
   * @param {any} agent
   * @returns {Promise<void>}
   */
  ensure(agent) {
    if (!this.#active || this.#children.has(agent)) return Promise.resolve()
    const running = this.#mounts.get(agent)
    if (running !== undefined) return running
    const task = this.#mount(agent).catch(error => {
      if (this.#active) {
        this.#logger.warn(`dsh-desktop-wsl: could not enable Linux Bash for a WSL Session: ${messageOf(error)}`)
      }
    }).finally(() => {
      if (this.#mounts.get(agent) === task) this.#mounts.delete(agent)
    })
    this.#mounts.set(agent, task)
    return task
  }

  async #mount(agent) {
    if (!this.#active) return
    const host = this.#workingDirectory.host(agent.session)
    if (host === undefined || host === null || !isWslHostHandle(host.id)) return
    if (this.#alreadyRegistered(agent)) return

    // Resolve the tool implementation from the running DSH installation, not
    // from a duplicate package installed beside this plugin.
    const namespace = await this.#loader.import(TOOL_BASH_PACKAGE)
    const plugin = this.#loader.unwrapExports(namespace)
    if (!this.#active) return

    const fiber = agent.ctx.plugin(plugin)
    let releaseRestriction
    try {
      await fiber
      // A Native or PTC root must not offer both the working Linux shell and
      // the local-only Windows shell. Restricting on the Agent scope hides the
      // latter for this Agent only; the just-registered bash tool is its own
      // registration and stays visible.
      releaseRestriction = agent.ctx.tools.restrict({ deny: [LOCAL_ONLY_WINDOWS_SHELL] })
    } catch (error) {
      releaseRestriction?.()
      await disposeQuietly(fiber)
      throw error
    }
    if (!this.#active) {
      releaseRestriction?.()
      await disposeQuietly(fiber)
      return
    }
    this.#children.set(agent, { fiber, releaseRestriction })
    this.#logger.info(`dsh-desktop-wsl: enabled Linux Bash for WSL Session "${String(agent.id ?? 'unknown')}"`)
  }

  #alreadyRegistered(agent) {
    try {
      return this.#tools.getRegistration(LINUX_SHELL_TOOL, agent) !== undefined
    } catch {
      return false
    }
  }

  /** Drop per-Agent registrations after that Agent has been disposed. */
  async forget(agent) {
    const entry = this.#children.get(agent)
    if (entry === undefined) return
    this.#children.delete(agent)
    try {
      entry.releaseRestriction?.()
    } catch {
      // The Agent context may already have unwound its registrations.
    }
    await disposeQuietly(entry.fiber)
  }

  /** Remove every per-Agent shell registration owned by this plugin instance. */
  async dispose() {
    if (!this.#active) return
    this.#active = false
    await Promise.allSettled([...this.#mounts.values()])
    const entries = [...this.#children.values()]
    this.#children.clear()
    for (const entry of entries) {
      try {
        entry.releaseRestriction?.()
      } catch {
        // The Agent context may already have disposed the restriction.
      }
      await disposeQuietly(entry.fiber)
    }
  }
}

async function disposeQuietly(fiber) {
  try {
    await fiber?.dispose?.()
  } catch {
    // Disposal is best-effort during Agent or plugin teardown.
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
