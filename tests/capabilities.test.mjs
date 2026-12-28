import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { buildCapabilityDiagnostics, checkSupervisionModel } from '../plugin/dsh-ghost-hive/lib/capabilities.js'
import { openModelSettings } from '../plugin/dsh-ghost-hive/lib/model-settings.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')
const { openHiveStore } = await import('../plugin/dsh-ghost-hive/lib/store.js')

function makeRepo(dir, ghDir) {
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Fixture'])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'fixture@example.invalid'])
  fs.writeFileSync(path.join(dir, 'README.md'), 'fixture\n')
  execFileSync('git', ['-C', dir, 'add', 'README.md'])
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'])
  execFileSync('git', ['-C', dir, 'branch', 'dev'])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme-alpha/service-a.git'])
  execFileSync('git', ['-C', dir, 'config', '--add', 'credential.https://github.com.helper', ''])
  execFileSync('git', ['-C', dir, 'config', '--add', 'credential.https://github.com.helper', `!env GH_CONFIG_DIR=${ghDir} gh auth git-credential`])
}

function writeFakeGh(binDir) {
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "if (!cfg || !fs.existsSync(path.join(cfg, 'hosts.yml'))) { process.stderr.write('not logged in'); process.exit(4) }",
    "process.stdout.write('fixture-owner\\n')",
  ].join('\n'), { mode: 0o755 })
  fs.chmodSync(ghPath, 0o755)
  return binDir
}

function itemOf(report, id) { return report.capabilities.find(c => c.id === id) }

test('buildCapabilityDiagnostics explains impact and remedy for each isolated capability outage', () => {
  const healthy = buildCapabilityDiagnostics({
    externalSkills: { available: true },
    githubAuth: [{ spaceId: 'a', spaceName: 'A', status: 'ok', detail: 'verified' }],
    executionModel: [{ spaceId: 'a', spaceName: 'A', status: 'ok', detail: 'model ok' }],
    workspace: [{ spaceId: 'a', spaceName: 'A', status: 'ok', detail: 'ws ok' }],
    supervision: { state: 'ok', detail: 'ping ok' },
  })
  assert.equal(healthy.overall, 'ok')

  const skillsMissing = buildCapabilityDiagnostics({ externalSkills: { available: false } })
  assert.equal(itemOf(skillsMissing, 'externalSkills').status, 'unavailable')
  assert.equal(itemOf(skillsMissing, 'externalSkills').required, false)
  assert.match(itemOf(skillsMissing, 'externalSkills').impact, /skill-filesystem|平台层/)
  const skillsEmptyContent = buildCapabilityDiagnostics({ externalSkills: { available: true, skillCount: 0 } })
  assert.equal(itemOf(skillsEmptyContent, 'externalSkills').status, 'ok')
  assert.equal(itemOf(skillsEmptyContent, 'externalSkills').required, false)
  assert.ok(itemOf(skillsEmptyContent, 'externalSkills').unaffectedActions.some(a => a.includes('执行派单')))
  assert.equal(itemOf(skillsMissing, 'githubAuth').status, 'ok')

  const authOutage = buildCapabilityDiagnostics({
    externalSkills: { available: true },
    githubAuth: [{ spaceId: 'a', spaceName: 'A', status: 'ok' }, { spaceId: 'b', spaceName: 'B', status: 'unavailable' }],
  })
  assert.equal(itemOf(authOutage, 'githubAuth').status, 'degraded')
  assert.match(itemOf(authOutage, 'githubAuth').remedy, /gh auth login/)
  assert.match(itemOf(authOutage, 'githubAuth').impact, /GitHub 授权正常的空间继续正常/)
  assert.equal(itemOf(authOutage, 'workspace').status, 'ok')

  const modelOutage = buildCapabilityDiagnostics({
    externalSkills: { available: true },
    executionModel: [{ spaceId: 'a', spaceName: 'A', status: 'ok' }, { spaceId: 'b', spaceName: 'B', status: 'unavailable' }],
  })
  assert.equal(itemOf(modelOutage, 'executionModel').status, 'degraded')
  assert.match(itemOf(modelOutage, 'executionModel').remedy, /hive_configure_model/)
  assert.equal(itemOf(modelOutage, 'githubAuth').status, 'ok')

  const wsOutage = buildCapabilityDiagnostics({
    externalSkills: { available: true },
    workspace: [{ spaceId: 'a', spaceName: 'A', status: 'ok' }, { spaceId: 'b', spaceName: 'B', status: 'unavailable' }],
  })
  assert.equal(itemOf(wsOutage, 'workspace').status, 'degraded')
  assert.match(itemOf(wsOutage, 'workspace').remedy, /hive_bind_workspace/)
  assert.equal(itemOf(wsOutage, 'executionModel').status, 'ok')

  const supDown = buildCapabilityDiagnostics({ externalSkills: { available: true }, supervision: { state: 'unavailable', detail: 'HTTP 503' } })
  assert.equal(itemOf(supDown, 'supervision').status, 'unavailable')
  assert.equal(itemOf(supDown, 'supervision').required, false)
  assert.ok(itemOf(supDown, 'supervision').unaffectedActions.some(a => a.includes('基础执行')))
  const supOff = buildCapabilityDiagnostics({ externalSkills: { available: true }, supervision: { state: 'disabled', detail: 'off' } })
  assert.equal(itemOf(supOff, 'supervision').status, 'disabled')
  assert.equal(supOff.overall, 'ok')
})

test('checkSupervisionModel probes llm.stream and reports finish errors without throwing', async () => {
  const ok = await checkSupervisionModel({ stream: () => (async function* () { yield { type: 'text-delta', text: 'OK' } })() }, { provider: 'p', model: 'm' })
  assert.equal(ok.ok, true)
  const bad = await checkSupervisionModel({ stream: () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'provider-http', message: 'HTTP 503' } } } })() }, { provider: 'p', model: 'm' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'provider-http')
})

test('capabilities Remote method compares two bound spaces on real git and fake gh auth state', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cap-unit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ghA = path.join(root, 'gh-a')
  const ghB = path.join(root, 'gh-b')
  fs.mkdirSync(ghA); fs.mkdirSync(ghB)
  fs.writeFileSync(path.join(ghA, 'hosts.yml'), 'fixture')
  fs.writeFileSync(path.join(ghB, 'hosts.yml'), 'fixture')
  const bin = writeFakeGh(path.join(root, 'bin'))
  const repoA = path.join(root, 'repo-a'), repoB = path.join(root, 'repo-b')
  makeRepo(repoA, ghA); makeRepo(repoB, ghB)
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const a = store.createSpace({ name: 'A', multiRepoMode: false })
  const b = store.createSpace({ name: 'B', multiRepoMode: false })
  const wsA = { id: 'ws-a', title: 'A', path: repoA }, wsB = { id: 'ws-b', title: 'B', path: repoB }
  const boundA = store.bindWorkspace({ spaceId: a.id, workspace: wsA, repoFacts: { gitRoot: repoA, remote: { name: 'origin', url: 'https://github.com/acme-alpha/service-a.git', host: 'github.com', owner: 'acme-alpha', repo: 'service-a' }, account: { status: 'verified', login: 'fixture-owner' }, devBranch: { name: 'dev' } } })
  const boundB = store.bindWorkspace({ spaceId: b.id, workspace: wsB, repoFacts: { gitRoot: repoB, remote: { name: 'origin', url: 'https://github.com/acme-alpha/service-a.git', host: 'github.com', owner: 'acme-alpha', repo: 'service-a' }, account: { status: 'verified', login: 'fixture-owner' }, devBranch: { name: 'dev' } } })
  assert.equal(boundA.id, a.id); assert.ok(boundB.id)

  const prevPath = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${prevPath}`
  t.after(() => { process.env.PATH = prevPath })

  const modelSettings = openModelSettings(path.join(root, 'models.json'))
  modelSettings.setRepository({ spaceId: a.id, repoKey: 'github.com/acme-alpha/service-a', role: 'execution', selection: { provider: 'prov-a', model: 'm-ok' } })
  modelSettings.setRepository({ spaceId: b.id, repoKey: 'github.com/acme-alpha/service-a', role: 'execution', selection: { provider: 'prov-a', model: 'm-ok' } })
  const registry = { list: () => [wsA, wsB] }
  let supervisionOk = true
  const ctx = { get: name => {
    if (name === 'skills') return { list: () => [] }
    if (name === 'llm') return {
      listProviders: () => [{ id: 'prov-a' }],
      listModels: async () => [{ provider: 'prov-a', id: 'm-ok', name: 'M OK' }],
      stream: () => supervisionOk
        ? (async function* () { yield { type: 'text-delta', text: 'OK' } })()
        : (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'http', message: '503' } } } })(),
    }
    return undefined
  } }
  const self = { store, registry, ctx, modelSettings, supervisionConfig: { enabled: true, provider: 'prov-a', model: 'm-sup', timeoutMs: 2000 } }
  const call = () => HiveRemoteService.prototype.capabilities.call(self)

  const base = await call()
  assert.equal(itemOf(base, 'githubAuth').status, 'ok')
  assert.equal(itemOf(base, 'executionModel').status, 'ok')
  assert.equal(itemOf(base, 'workspace').status, 'ok')
  assert.equal(itemOf(base, 'supervision').status, 'ok')

  // 1. Remove GitHub auth for space B only
  fs.unlinkSync(path.join(ghB, 'hosts.yml'))
  const authDown = await call()
  assert.equal(itemOf(authDown, 'githubAuth').status, 'degraded')
  assert.deepEqual(itemOf(authDown, 'githubAuth').spaces.map(s => s.status), ['ok', 'unavailable'])
  assert.equal(itemOf(authDown, 'workspace').status, 'ok')
  fs.writeFileSync(path.join(ghB, 'hosts.yml'), 'fixture')

  // 2. Execution model removed from catalog for space B only
  modelSettings.setRepository({ spaceId: b.id, repoKey: 'github.com/acme-alpha/service-a', role: 'execution', selection: { provider: 'prov-a', model: 'm-removed' } })
  const modelDown = await call()
  assert.equal(itemOf(modelDown, 'executionModel').status, 'degraded')
  assert.deepEqual(itemOf(modelDown, 'executionModel').spaces.map(s => s.status), ['ok', 'unavailable'])
  modelSettings.setRepository({ spaceId: b.id, repoKey: 'github.com/acme-alpha/service-a', role: 'execution', selection: { provider: 'prov-a', model: 'm-ok' } })

  // 3. Workspace directory missing for space B only (snapshot still lists space B)
  fs.renameSync(repoB, repoB + '.away')
  const wsDown = await call()
  assert.equal(itemOf(wsDown, 'workspace').status, 'degraded')
  assert.deepEqual(itemOf(wsDown, 'workspace').spaces.map(s => s.status), ['ok', 'unavailable'])
  assert.equal(store.listSpaces().length, 2)
  fs.renameSync(repoB + '.away', repoB)

  // 4. Supervision failure and external skills removal do not degrade core capability entries
  supervisionOk = false
  const ctxNoSkills = { get: name => (name === 'skills' ? undefined : ctx.get(name)) }
  const supDown = await HiveRemoteService.prototype.capabilities.call({ ...self, ctx: ctxNoSkills })
  assert.equal(itemOf(supDown, 'supervision').status, 'unavailable')
  assert.equal(itemOf(supDown, 'externalSkills').status, 'unavailable')
  assert.equal(itemOf(supDown, 'githubAuth').status, 'ok')
  assert.equal(itemOf(supDown, 'workspace').status, 'ok')
  const ctxNoCatalog = { get: name => name === 'llm' ? null : ctx.get(name) }
  const noCatalog = await HiveRemoteService.prototype.capabilities.call({ ...self, ctx: ctxNoCatalog })
  assert.equal(itemOf(noCatalog, 'executionModel').status, 'unknown')
})

test('A stalled supervision provider cannot keep the settings check open after timeout', async () => {
  const fixtureTimer = setTimeout(() => {}, 1000)
  let closeCount = 0
  const never = new Promise(() => {})
  const iterator = {
    [Symbol.asyncIterator]() { return this },
    next() { return never },
    return() { closeCount += 1; return never },
  }
  try {
    const result = await checkSupervisionModel({ stream: () => iterator }, { provider: 'p', model: 'm', timeoutMs: 15 })
    assert.equal(result.code, 'timeout')
    assert.equal(closeCount, 1)
  } finally {
    clearTimeout(fixtureTimer)
  }
})
