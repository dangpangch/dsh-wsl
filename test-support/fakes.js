/** Shared deterministic fakes for tests. */

export function createExecHostRegistryFake() {
  const entries = new Map()
  const registerCalls = []
  return {
    entries,
    registerCalls,
    list() {
      return [...entries.values()]
    },
    register(info, transport) {
      if (entries.has(info.handle)) throw new Error(`duplicate handle ${info.handle}`)
      registerCalls.push({ info, transport })
      let active = true
      entries.set(info.handle, { ...info, transport, dispose() { active = false } })
      return () => {
        if (!active) return
        active = false
        if (entries.get(info.handle)?.transport === transport) entries.delete(info.handle)
      }
    },
  }
}

export function distro(name, overrides = {}) {
  return { name, version: 2, isDefault: false, supported: true, ...overrides }
}

export function createLoggerFake() {
  const info = []
  const warn = []
  return { info, warn, logger: { info(message) { info.push(message) }, warn(message) { warn.push(message) } } }
}
