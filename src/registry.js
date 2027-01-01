/** Reconcile discovered WSL distributions with the Host execution-host registry. */

import { displayNameForDistro, handleForDistro } from './core.js'

const NOOP_LOGGER = { info() {}, warn() {} }

/**
 * Owns only this plugin's execution-host registrations. Connection creation,
 * reuse, replacement and disposal stay with `execHosts` through each returned
 * disposer.
 */
export class WslHostRegistry {
  #execHosts
  #transportFactory
  #discover
  #logger
  #intervalMs
  #setInterval
  #clearInterval
  #registrations = new Map()
  #current
  #timer
  #disposed = false

  /**
   * @param {{
   *   execHosts: { list(): readonly { handle: string }[], register(info: { handle: string, displayName: string }, transport: unknown): () => void },
   *   transportFactory: (distro: string) => unknown,
   *   discover: () => Promise<readonly { name: string, version: 1 | 2, isDefault: boolean, supported: boolean }[]>,
   *   logger?: { info: (message: string) => void, warn: (message: string) => void },
   *   intervalMs?: number,
   *   setInterval?: typeof setInterval,
   *   clearInterval?: typeof clearInterval,
   * }} options
   */
  constructor(options) {
    this.#execHosts = options.execHosts
    this.#transportFactory = options.transportFactory
    this.#discover = options.discover
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#intervalMs = options.intervalMs ?? 60_000
    this.#setInterval = options.setInterval ?? setInterval
    this.#clearInterval = options.clearInterval ?? clearInterval
    if (!Number.isSafeInteger(this.#intervalMs) || this.#intervalMs < 1) {
      throw new RangeError('WSL discovery interval must be a positive integer')
    }
  }

  /**
   * Start the first refresh and periodic reconciliation. The returned promise
   * reports only whether that first refresh succeeded.
   *
   * @returns {Promise<boolean>}
   */
  start() {
    if (this.#disposed) throw new Error('WSL host registry is disposed')
    if (this.#timer === undefined) {
      this.#timer = this.#setInterval(() => { void this.refresh() }, this.#intervalMs)
      this.#timer?.unref?.()
    }
    return this.refresh()
  }

  /**
   * Discover and reconcile once. Concurrent callers share the same attempt; a
   * failed discovery changes no registration.
   *
   * @returns {Promise<boolean>}
   */
  refresh() {
    if (this.#disposed) return Promise.resolve(false)
    if (this.#current !== undefined) return this.#current
    const attempt = this.#refreshOnce().finally(() => {
      if (this.#current === attempt) this.#current = undefined
    })
    this.#current = attempt
    return attempt
  }

  async #refreshOnce() {
    let distros
    try {
      distros = await this.#discover()
    } catch (error) {
      this.#logger.warn(`dsh-desktop-wsl: WSL discovery failed; keeping existing hosts: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    if (this.#disposed) return false
    try {
      this.reconcile(distros)
      return true
    } catch (error) {
      this.#logger.warn(`dsh-desktop-wsl: could not reconcile WSL hosts: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * Apply one successful discovery result. Exposed for focused tests.
   *
   * @param {readonly { name: string, version: 1 | 2, isDefault: boolean, supported: boolean }[]} distros
   */
  reconcile(distros) {
    if (this.#disposed) return
    const wanted = new Map()
    for (const distro of distros) {
      if (distro.version === 2 && distro.supported === true) wanted.set(distro.name, distro)
    }

    for (const [name, entry] of [...this.#registrations]) {
      if (!wanted.has(name)) this.#remove(name, 'no longer available as a WSL2 distribution')
    }

    for (const [name] of wanted) {
      if (this.#registrations.has(name)) continue
      const handle = handleForDistro(name)
      if (this.#execHosts.list().some(host => host.handle === handle)) {
        this.#logger.warn(`dsh-desktop-wsl: execution host handle ${handle} is already registered by another provider; leaving WSL distribution "${name}" unregistered`)
        continue
      }
      try {
        const transport = this.#transportFactory(name)
        const dispose = this.#execHosts.register({ handle, displayName: displayNameForDistro(name) }, transport)
        this.#registrations.set(name, { handle, dispose })
        this.#logger.info(`dsh-desktop-wsl: registered WSL2 distribution "${name}" as execution host ${handle}`)
      } catch (error) {
        this.#logger.warn(`dsh-desktop-wsl: could not register WSL distribution "${name}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  #remove(name, reason) {
    const entry = this.#registrations.get(name)
    if (entry === undefined) return
    this.#registrations.delete(name)
    try {
      entry.dispose()
      this.#logger.info(`dsh-desktop-wsl: removed WSL distribution "${name}": ${reason}`)
    } catch (error) {
      this.#logger.warn(`dsh-desktop-wsl: disposing execution host ${entry.handle} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Stop future refreshes and dispose every registration owned by this plugin. */
  async dispose() {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#timer !== undefined) {
      this.#clearInterval(this.#timer)
      this.#timer = undefined
    }
    const inFlight = this.#current
    if (inFlight !== undefined) await inFlight
    for (const name of [...this.#registrations.keys()]) this.#remove(name, 'the WSL plugin was disposed')
  }
}
