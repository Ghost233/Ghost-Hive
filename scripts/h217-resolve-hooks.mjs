// #217 ESM resolution hook loaded via: node --import ./scripts/h217-resolve-hooks.mjs
// Resolves @deepseek-ai/* packages from the isolated DSH Station Resources directory
// without creating any node_modules symlink inside the worktree or repository.
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const HOST_PKG = path.join(RESOURCES, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
const hostBase = fs.existsSync(HOST_PKG) ? pathToFileURL(HOST_PKG).href : null

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith('@deepseek-ai/')) return next(specifier, context)
    try {
      return next(specifier, context)
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
      if (!hostBase) {
        const missing = new Error(`h217-resolve-hooks: cannot resolve ${specifier}; missing ${HOST_PKG} (set DSH_STATION_RESOURCES)`)
        missing.code = 'ERR_MODULE_NOT_FOUND'
        throw missing
      }
      return next(specifier, { ...context, parentURL: hostBase })
    }
  },
})
