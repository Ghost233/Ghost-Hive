// Shared native Cordis lifecycle for Hive's bundled role Skills (#205/#206).
// Registration goes through ctx.skills.register() so native catalogs, on-demand
// loading, invocation policy and disposal apply. A missing optional skills
// service is tolerated; core Hive still works inline.

export function installRuntimeSkills(ctx, { loadSkills, registerSkills, logger = null, label = 'role skills' } = {}) {
  if (typeof loadSkills !== 'function' || typeof registerSkills !== 'function') {
    throw new Error('installRuntimeSkills requires loadSkills and registerSkills')
  }
  let disposers = []
  let installed = false
  let permanentlyDisposed = false
  let activation = 0
  // Per-service cleanup: Cordis calls this when the injected skills scope is
  // torn down on service reload, without permanently disabling future installs.
  const releaseRegistrations = () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { logger?.warn?.(`dsh-ghost-hive: ${label} dispose failed: ` + String(error?.message ?? error)) }
    }
    installed = false
  }
  // Plugin teardown: release active contributions and reject later stray callbacks.
  const disposePlugin = () => {
    if (permanentlyDisposed) return
    permanentlyDisposed = true
    activation += 1
    releaseRegistrations()
  }
  const tryInstall = scope => {
    if (installed || permanentlyDisposed) return installed
    const skills = scope && typeof scope.get === 'function' ? (scope.get('skills') ?? scope.skills) : scope?.skills
    if (!skills || typeof skills.register !== 'function') return false
    try {
      disposers = registerSkills(skills)
      installed = disposers.length > 0
    } catch (error) {
      logger?.warn?.(`dsh-ghost-hive: ${label} unavailable: ` + String(error?.message ?? error))
    }
    return installed
  }
  const activate = target => {
    const token = ++activation
    releaseRegistrations()
    if (permanentlyDisposed) return
    tryInstall(target)
    if (target && typeof target.effect === 'function') {
      // Scope disposal may race a replacement callback; only the current
      // service binding's disposer may release the current registrations.
      target.effect(() => () => { if (token === activation) releaseRegistrations() }, `dsh-ghost-hive: ${label}`)
    }
  }
  let injected = false
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], scope => {
        injected = true
        activate(scope ?? ctx)
      })
    } catch (error) {
      logger?.warn?.(`dsh-ghost-hive: ${label} injection skipped: ` + String(error?.message ?? error))
    }
  }
  if (!injected) tryInstall(ctx)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => disposePlugin(), `dsh-ghost-hive: ${label} cleanup`)
  }
  return {
    installed: () => installed,
    skills: () => loadSkills().map(skill => skill.name),
    dispose: disposePlugin,
  }
}
