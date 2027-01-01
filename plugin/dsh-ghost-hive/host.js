import { apply as initialize } from './index.js'
export { name, inject } from './index.js'

// Cordis treats a function plugin’s return value as an effect. The service
// object is only for direct callers. The Host owns cleanup through ctx.effect.
export function apply(ctx, config) {
  initialize(ctx, config)
}
