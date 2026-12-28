import { waitForReconciliation } from '../resume-management.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { createFixture, REPO_KEY, OWNER_SESSION } from './fixture.mjs'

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

const { HiveRemoteService } = await import('../../plugin/dsh-ghost-hive/lib/service.js')
const { TypertGatewayService } = await import(pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh-api-gateway/lib/index.js')).href)
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
const { getHostEntry } = await import('../../plugin/dsh-ghost-hive/lib/host-registry.js')

function gatewayFor(options) {
  const services = {}
  let remote
  const baseCtx = {
    get: name => services[name],
    extend: () => baseCtx,
    on: () => () => {},
    emit: () => {},
    effect: fn => (typeof fn === 'function' ? fn() : undefined) ?? (() => {}),
    inject: (deps, cb) => { if (deps.every(d => services[d] !== undefined)) return cb(baseCtx) },
    reflect: { provide: (n, v) => { services[n] = v }, props: { hiveRemote: { type: 'service' } } },
    typert: { local: { get: () => undefined, hasSeen: () => false }, lookups: { definitions: () => [] }, contexts: { getHost: () => undefined } },
    remoteAccess: { decide: () => ({ kind: 'allow' }) },
  }
  remote = new HiveRemoteService(baseCtx, options)
  services.hiveRemote = remote
  return { baseCtx, remote, gw: new TypertGatewayService(baseCtx, {}) }
}

test('suggestions 与既有 inbox/inboxDecide Remote 经真实 TypertGatewayService 可调用且签名裸参数', async () => {
  const f = createFixture()
  try {
    f.executionRecords.push(
      { id: 'ex-gw-1', spaceId: f.spaceId, repoKey: f.repoKey, number: 71, issueKey: `${f.repoKey}#71`, lastError: 'hive_review 工具返回契约不一致' },
      { id: 'ex-gw-2', spaceId: f.spaceId, repoKey: f.repoKey, number: 72, issueKey: `${f.repoKey}#72`, lastError: 'hive_review 工具返回契约不一致' },
    )
    const suggestionService = f.openService()
    const ev = suggestionService.collectEvidence({ spaceId: f.spaceId, sessionId: OWNER_SESSION }).evidence.filter(e => e.source === 'execution')
    const created = suggestionService.propose({ spaceId: f.spaceId, category: 'tool', title: '统一 hive_review 工具返回契约', proposal: '修复返回 schema 中不稳定的字段。', evidenceKeys: ev.slice(0, 2).map(e => e.key), sessionId: OWNER_SESSION })
    const registry = { list: () => [{ id: 'ws-a', path: f.repoDir, sessionIds: [OWNER_SESSION] }] }
    assert.equal(HiveRemoteService.prototype.suggestions.length, 1, 'Remote 方法不得有默认参数/解构')
    assert.doesNotMatch(HiveRemoteService.prototype.suggestions.toString().split('{')[0], /=/, 'Remote 方法参数不得带默认值')
    const { gw } = gatewayFor({
      store: f.store, workspaceRegistry: registry, intakeStore: f.intakeStore, executionStore: f.executionStore,
      reviewStore: f.reviewStore, decisions: f.decisionService, suggestions: suggestionService,
    })
    const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    assert.ok(await gw.resolveDescriptor('hive', 'suggestions', 'hive/suggestions'))
    const listed = await gw.invoke({ namespace: 'hive', method: 'suggestions', args: { spaceId: f.spaceId }, peer })
    assert.ok(JSON.stringify(listed).includes(created.suggestion.id), 'Gateway suggestions 应返回已提出的建议')
    const inboxView = await gw.invoke({ namespace: 'hive', method: 'inbox', args: {}, peer })
    const pending = (inboxView?.pending ?? inboxView?.value?.pending ?? [])
    const row = pending.find(item => item.id === created.suggestion.id)
    assert.ok(row, 'Remote inbox() 的 pending 中必须包含改进建议')
    await gw.invoke({ namespace: 'hive', method: 'inboxDecide', args: { eventId: row.id, input: { kind: 'choose', option: 'decline', note: '用户暂不采纳' } }, peer })
    assert.equal(suggestionService.list()[0].status, 'declined', '通过 Remote 决定不采纳后状态派生为 declined')
    assert.equal(f.decisionService.decisionFor(row.id).option, 'decline')

    // 非字符串或空白 spaceId 必须拒绝；null / 省略仍表示全部可见空间。
    for (const bad of [123, '', '   ', { id: f.spaceId }]) {
      await assert.rejects(gw.invoke({ namespace: 'hive', method: 'suggestions', args: { spaceId: bad }, peer }), `非法 spaceId 必须拒绝：${JSON.stringify(bad)}`)
    }
    const viaNull = await gw.invoke({ namespace: 'hive', method: 'suggestions', args: { spaceId: null }, peer })
    assert.ok(JSON.stringify(viaNull).includes(created.suggestion.id))

    // 归档空间不再通过 Remote 暴露建议。
    f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'archived', reason: '归档' })
    await assert.rejects(gw.invoke({ namespace: 'hive', method: 'suggestions', args: { spaceId: f.spaceId }, peer }))
    const afterArchiveAll = await gw.invoke({ namespace: 'hive', method: 'suggestions', args: {}, peer })
    assert.deepEqual(Array.isArray(afterArchiveAll) ? afterArchiveAll : afterArchiveAll?.value, [])
  } finally { f.cleanup() }
})

test('真实 apply() 注册两个建议工具并挂载 hiveRemote/clear-data 链路', async () => {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {},
    llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: noop,
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-200-apply-'))
  try {
    apply(ctx, { stateDir })
    const host = getHostEntry('dsh-ghost-hive')
    await waitForReconciliation(captured.find(def => def.name === 'hive_lifecycle'))
    await host.hiveRemote.changeScheduling('resume', await host.hiveRemote.schedulingStatus(), true)
    assert.ok(host.suggestions, '宿主入口暴露 suggestions 服务')
    const evidenceTool = captured.find(t => t.name === 'hive_suggestion_evidence')
    const proposeTool = captured.find(t => t.name === 'hive_propose_suggestion')
    assert.ok(evidenceTool && proposeTool, '两个建议工具均须注册')
    const { openHiveStore } = await import('../../plugin/dsh-ghost-hive/lib/store.js')
    // 用宿主入口内部的真实 store 建空间并登记负责人会话。
    const s = host.store.createSpace({ name: 'ApplySpace' })
    const repoDir = path.join(stateDir, 'apply-repo')
    fs.mkdirSync(repoDir, { recursive: true })
    host.store.bindWorkspace({
      spaceId: s.id,
      workspace: { id: 'apply-ws', path: repoDir, title: 'svc' },
      repoFacts: { devBranch: { name: 'dev' }, account: { login: 'bot' }, remote: { host: 'github.com', owner: 'acme-org', repo: 'service', url: 'https://github.com/acme-org/service' }, gitRoot: repoDir, repoName: 'service' },
    })
    host.store.setOwnerSession({ spaceId: s.id, sessionId: 'apply-owner' })
    stubs.workspaceRegistry.get = () => ({ id: 'apply-ws', path: repoDir, sessionIds: ['apply-owner'] })
    const spaceObj = host.store.getSpace(s.id)
    host.intakeStore.takeOver({ space: spaceObj, ref: { repoKey: REPO_KEY, number: 81, key: `${REPO_KEY}#81` }, issue: { title: 'T81', body: 'b', url: 'https://github.com/acme-org/service/issues/81' }, sessionId: 'apply-owner' })
    host.intakeStore.recordExternalReview({
      ref: { repoKey: REPO_KEY, number: 81 }, sessionId: 'apply-owner',
      review: { version: 1, checkedAt: new Date().toISOString(), requestedKey: `${REPO_KEY}#81`, decision: 'wait-for-confirmation', summary: '外部补充验收标准', targets: [], items: [], fingerprint: 'apply-fp-1' },
      holds: [{ key: `${REPO_KEY}#81`, code: 'scope-changed', reason: '外部补充验收标准' }],
    })
    const execOf = id => ({ agent: { id } })
    await assert.rejects(evidenceTool.execute({ spaceId: s.id }, execOf('intruder-session')), '非负责人不得读取角色化建议证据或提出')
    const found = await evidenceTool.execute({ spaceId: s.id }, execOf('apply-owner'))
    assert.ok(found.evidence.length >= 1, '真实 apply 工具从真实 intake 台账收集到证据')
    const bad = proposeTool.execute({ spaceId: s.id, category: 'environment', title: 'x', proposal: 'y', evidenceKeys: ['fake-key'] }, execOf('apply-owner'))
    await assert.rejects(bad)
    assert.equal(host.suggestions.list().length, 0)
    const ok = await proposeTool.execute({
      spaceId: s.id, category: 'environment', title: '改善外部范围核实环境配置', proposal: '补充外部变更核实所需的仓库远端配置说明。',
      evidenceKeys: [found.evidence[0].key],
    }, execOf('apply-owner'))
    assert.equal(ok.created, true)
    assert.equal(host.hiveRemote.inbox().pending.some(r => r.id === ok.suggestion.id), true)
    const decided = host.hiveRemote.inboxDecide(ok.suggestion.id, { kind: 'reject' })
    assert.equal(decided.decision.kind, 'reject')
    assert.equal(host.suggestions.list()[0].status, 'declined')
    stubs.workspaceRegistry.get = () => undefined
    await assert.rejects(evidenceTool.execute({ spaceId: s.id }, execOf('apply-owner')), { code: 'SUGGESTION_FORBIDDEN' })
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('离线打包文件清单包含嵌套 lib/suggestions/*.js', () => {
  const pluginDir = path.resolve('plugin/dsh-ghost-hive')
  const tempCache = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-200-npm-cache-'))
  let out
  try {
    out = execFileSync('npm', ['pack', '--dry-run', '--json', '--offline'], {
      cwd: pluginDir, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, npm_config_cache: tempCache, npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' },
    })
  } finally {
    fs.rmSync(tempCache, { recursive: true, force: true })
  }
  const parsed = JSON.parse(out)
  const report = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  const files = report.files.map(item => item.path)
  for (const name of ['lib/suggestions/evidence.js', 'lib/suggestions/store.js', 'lib/suggestions/service.js']) {
    assert.ok(files.includes(name), `npm pack 必须包含 ${name}，实际: ${files.filter(p => p.includes('suggestion')).join(', ')}`)
  }
})
