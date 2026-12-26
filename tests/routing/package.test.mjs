import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const plugin = path.join(root, 'plugin/dsh-ghost-hive')

test('package files include the nested routing modules', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(plugin, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('lib/routing/*.js'), 'files 必须包含 lib/routing/*.js')
  assert.ok(fs.existsSync(path.join(plugin, 'lib/routing/address.js')))
  assert.ok(fs.existsSync(path.join(plugin, 'lib/routing/index.js')))
})

test('Remote service methods use bare identifier parameters only', () => {
  const source = fs.readFileSync(path.join(plugin, 'lib/service.js'), 'utf8')
  const start = source.indexOf('export class HiveRemoteService')
  assert.ok(start >= 0)
  const body = source.slice(start)
  const signature = /^  (?:async )?([a-zA-Z_][a-zA-Z0-9_]*)\(([^)]*)\)\s*\{/gm
  let match
  let checked = 0
  while ((match = signature.exec(body)) !== null) {
    if (match[1] === 'constructor') continue
    const params = match[2].trim()
    if (params === '') continue
    for (const raw of params.split(',')) {
      const param = raw.trim()
      assert.match(param, /^[a-zA-Z_$][a-zA-Z0-9_$]*$/, `Remote ${match[1]} 参数必须是无默认值的裸标识符：${param}`)
    }
    checked += 1
  }
  assert.ok(checked > 0, '应检查到 Remote 方法')
})
