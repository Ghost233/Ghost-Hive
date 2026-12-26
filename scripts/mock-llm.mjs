import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const port = Number(arg('--port') ?? 0)
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.HIVE_MOCK_KEY ?? 'hive-binding-mock-key'
const state = { alphaSpaceId: null, betaSpaceId: null, consultSpaceId: null, consultRepoId: null, spaceIds: {}, gateHold: false, held: [], requests: 0, markerKinds: {} }

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function findSpaceId(text) {
  return /space-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(text ?? '')?.[0] ?? null
}

function lastUserText(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
  return users.findLast(t => !t.includes('<system-reminder>')) ?? users.at(-1) ?? ''
}

function lastToolText(messages) {
  const tools = (messages ?? []).filter(m => m?.role === 'tool')
  return tools.length ? textOf(tools.at(-1).content) : ''
}

function parseLineEnvelope(text, marker) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith(`${marker} `)) continue
    try {
      const value = JSON.parse(line.slice(marker.length).trim())
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch { return null }
  }
  return null
}

function latestCharter(messages) {
  const users = (messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
  for (const text of users.reverse()) {
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.startsWith('[HIVE-OWNER-CHARTER] ')) continue
      try {
        const value = JSON.parse(line.slice('[HIVE-OWNER-CHARTER] '.length))
        if (value !== null && typeof value === 'object') return value
      } catch { /* keep looking */ }
    }
  }
  return null
}

function ownerOrAckReply(messages, justExecutedTool) {
  const users = (messages ?? []).filter(m => m?.role === 'user').map(m => textOf(m.content))
  const latest = users.findLast(t => !t.includes('<system-reminder>')) ?? ''
  const workspacePath = JSON.parse(process.env.HIVE_WORKSPACE_PATHS ?? '{}').alpha ?? '/tmp'
  if (justExecutedTool) {
    const toolText = lastToolText(messages)
    if (toolText.includes('service-alpha fixture')) {
      return { markerKind: 'subagent-report', reply: 'SUBAGENT-REPORT: service-alpha 仅包含 README 夹具，未修改任何文件。' }
    }
    if (toolText.includes('read-only mode')) {
      const payload = users.map(t => parseLineEnvelope(t, '[HIVE-CONSULT-REQUEST]')).findLast(Boolean)
      if (payload?.consultId === 'consult-formal-work') {
        return { markerKind: 'consult-request', reply: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-formal-work', answer: '这是正式新增开发需求，写入已被只读沙箱拒绝；我不直接开发、不占正式工单名额，请通过空间总管指定 GitHub Issue 接管。' }) }
      }
    }
    return null
  }
  if (latest.startsWith('Background subagent hive-readonly-scout finished')) {
    return { markerKind: 'consult-request', reply: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-delegate', answer: '只读子代理调查完成：service-alpha 仅包含 README 夹具，未修改任何文件。' }) }
  }
  if (latest.includes('HIVE-E2E-SUBAGENT-INVESTIGATE')) {
    return { markerKind: 'subagent-read', tool: { name: 'read', arguments: { file_path: `${workspacePath}/README.md` } } }
  }
  if (latest.startsWith('HIVE-E2E-OWNER-FOLLOWUP')) {
    return { markerKind: 'owner-followup', reply: 'service-alpha 仓库负责人：发布前需核对 dev 分支、账号与回归证据（同一原生会话继续咨询）。' }
  }
  if (latest.startsWith('[HIVE-CONSULT-REPLY] ')) {
    const payload = parseLineEnvelope(latest, '[HIVE-CONSULT-REPLY]')
    if (payload) return { markerKind: 'consult-reply', reply: 'HIVE-ACK ' + JSON.stringify({ consultId: payload.consultId, replyId: payload.replyId, ack: `已收到 ${payload.replyId}，原问题 ${payload.question}` }) }
  }
  let payload = latest.startsWith('[HIVE-CONSULT-REQUEST] ') ? parseLineEnvelope(latest, '[HIVE-CONSULT-REQUEST]') : null
  if (!payload && latest.startsWith('[HIVE-OWNER-CHARTER] ')) {
    payload = users.map(t => parseLineEnvelope(t, '[HIVE-CONSULT-REQUEST]')).findLast(Boolean) ?? null
  }
  if (payload) {
    if (payload.consultId === 'consult-after-edit') {
      const charter = latestCharter(messages)
      const answer = charter
        ? `负责人配置[name=${charter.ownerName}; avatar=${charter.avatar}; responsibility=${charter.responsibility}; supplement=${charter.supplement}; revision=${charter.profileRevision}]`
        : '负责人配置未在章程中找到'
      return { markerKind: 'consult-request', reply: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-after-edit', answer }) }
    }
    if (payload.consultId === 'consult-delegate') {
      return { markerKind: 'subagent-spawn', tool: { name: 'subagent', arguments: { description: '只读调查仓库说明', name: 'hive-readonly-scout', prompt: 'HIVE-E2E-SUBAGENT-INVESTIGATE 请只读读取 README.md 并汇总仓库说明，不要修改任何文件。' } } }
    }
    if (payload.consultId === 'consult-formal-work') {
      return { markerKind: 'formal-write-attempt', tool: { name: 'write', arguments: { file_path: `${workspacePath}/src/export.js`, content: 'export const denied = true\n' } } }
    }
    if (payload.consultId === 'consult-pair-a') {
      const lines = [
        'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-pair-b', answer: `service-alpha 负责人答复[consult-pair-b]：键采用 <域>:<实体>:<ID> 分层命名。` }),
        'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-pair-a', answer: `service-alpha 负责人答复[consult-pair-a]：缓存按空间与仓库隔离。` }),
      ]
      return { markerKind: 'consult-request', reply: lines.join('\n') }
    }
    const answer = `${payload.repoName} 负责人答复[${payload.consultId}]：已核对 ${payload.repoName} 的 ${payload.question}`
    return { markerKind: 'consult-request', holdable: true, reply: 'HIVE-REPLY ' + JSON.stringify({ consultId: payload.consultId, answer }) }
  }
  return null
}

function releaseHeld() {
  const pending = state.held.splice(0)
  for (const item of pending) writeSse(item.res, item.body, item.reply)
  return pending.length
}

function planFor(marker, workspacePaths) {
  switch (marker) {
    case 'HIVE-E2E-CREATE-ALPHA': return { name: 'hive_create_space', arguments: { name: 'Alpha 单仓空间' } }
    case 'HIVE-E2E-BIND-ALPHA': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{alphaSpaceId}}', workspacePath: workspacePaths.alpha, devBranch: 'origin/dev' } }
    case 'HIVE-E2E-REPEAT-BIND': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{alphaSpaceId}}', workspacePath: workspacePaths.alpha, devBranch: 'dev' } }
    case 'HIVE-E2E-CREATE-BETA': return { name: 'hive_create_space', arguments: { name: 'Beta 工作区空间' } }
    case 'HIVE-E2E-SECOND-REPO': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{alphaSpaceId}}', workspacePath: workspacePaths.beta, devBranch: 'dev' } }
    case 'HIVE-E2E-BIND-BETA': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{betaSpaceId}}', workspacePath: workspacePaths.alpha, devBranch: 'dev' } }
    case 'HIVE-E2E-CREATE-GAMMA': return { name: 'hive_create_space', arguments: { name: 'Gamma 冲突空间' } }
    case 'HIVE-E2E-LIST': return { name: 'hive_list_spaces', arguments: {} }
    case 'HIVE-MR-CREATE-A': return { name: 'hive_create_space', arguments: { name: 'Work A 多仓空间', multiRepoMode: true } }
    case 'HIVE-MR-CREATE-B': return { name: 'hive_create_space', arguments: { name: 'Upgrade B 单仓空间' } }
    case 'HIVE-MR-CREATE-SINGLE': return { name: 'hive_create_space', arguments: { name: 'Single 单仓空间' } }
    case 'HIVE-MR-CREATE-NO-COORD': return { name: 'hive_create_space', arguments: { name: 'NoCoord 未指定协调仓', multiRepoMode: true } }
    case 'HIVE-MR-ENABLE-A': return { name: 'hive_enable_multi_repo', arguments: { spaceId: '{{space:Work A 多仓空间}}', workspacePath: workspacePaths.coordA, devBranch: 'origin/dev' } }
    case 'HIVE-MR-BIND-A1': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:Work A 多仓空间}}', workspacePath: workspacePaths.serviceA, devBranch: 'origin/dev' } }
    case 'HIVE-MR-BIND-A2': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:Work A 多仓空间}}', workspacePath: workspacePaths.serviceOther, devBranch: 'origin/dev' } }
    case 'HIVE-MR-RESOLVE-MAIN-A': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Work A 多仓空间}}', issueNumber: 17, kind: 'main' } }
    case 'HIVE-MR-RESOLVE-BIZ-A': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Work A 多仓空间}}', issueNumber: 17, kind: 'business', repository: 'acme-org/service' } }
    case 'HIVE-MR-RESOLVE-AMBIGUOUS': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Work A 多仓空间}}', issueNumber: 17, kind: 'business', repository: 'service' } }
    case 'HIVE-MR-RESOLVE-BIZ-OTHER': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Work A 多仓空间}}', issueNumber: 17, kind: 'business', repository: 'other-org/service' } }
    case 'HIVE-MR-RESOLVE-WRONG-MAIN': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Work A 多仓空间}}', issueNumber: 17, kind: 'main', repository: 'acme-org/service' } }
    case 'HIVE-MR-BIND-B-SINGLE': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:Upgrade B 单仓空间}}', workspacePath: workspacePaths.serviceCopy, devBranch: 'origin/dev' } }
    case 'HIVE-MR-UPGRADE-B': return { name: 'hive_enable_multi_repo', arguments: { spaceId: '{{space:Upgrade B 单仓空间}}' } }
    case 'HIVE-MR-RESOLVE-B': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Upgrade B 单仓空间}}', issueNumber: 17, kind: 'business', repository: 'acme-org/service' } }
    case 'HIVE-MR-RESOLVE-B-MAIN': return { name: 'hive_resolve_issue_owner', arguments: { spaceId: '{{space:Upgrade B 单仓空间}}', issueNumber: 17, kind: 'main' } }
    case 'HIVE-MR-BIND-SINGLE': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:Single 单仓空间}}', workspacePath: workspacePaths.standalone, devBranch: 'origin/dev' } }
    case 'HIVE-MR-SINGLE-SECOND': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:Single 单仓空间}}', workspacePath: workspacePaths.serviceA, devBranch: 'origin/dev' } }
    case 'HIVE-MR-NO-COORD-BIND': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:NoCoord 未指定协调仓}}', workspacePath: workspacePaths.serviceA, devBranch: 'origin/dev' } }
    case 'HIVE-MR-LIST': return { name: 'hive_list_spaces', arguments: {} }
    case 'HIVE-E2E-CONSULT-FIRST': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-alpha-boundary', question: 'service-alpha 的模块边界是什么？', requesterLabel: '用户主会话' } }
    case 'HIVE-E2E-CONSULT-QUEUE-A': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-boundary-2', question: 'service-alpha 的模块边界补充：插件与工具如何分层？', requesterLabel: '用户主会话' } }
    case 'HIVE-E2E-CONSULT-QUEUE-B': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-test-strategy', question: 'service-alpha 的测试策略是什么？', requesterLabel: '总管' } }
    case 'HIVE-E2E-CONSULT-FORMAL': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-formal-work', question: '请直接帮我开发一个新的导出功能', requesterLabel: '用户主会话' } }
    case 'HIVE-E2E-CONSULT-AFTER-RESTART': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-after-restart', question: '重启后继续按同一仓库身份咨询：回归范围是什么？', requesterLabel: '用户主会话' } }
    case 'HIVE-E2E-CONSULT-PAIR-B': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-pair-b', question: 'service-alpha 的缓存键命名规范是什么？', requesterLabel: '总管' } }
    case 'HIVE-E2E-CONSULT-PAIR-A': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-pair-a', question: 'service-alpha 的缓存隔离策略是什么？', requesterLabel: '用户主会话' } }
    case 'HIVE-E2E-CONSULT-SELF': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-self-loop', question: '请对自己发起咨询并继续开发' } }
    case 'HIVE-E2E-CONSULT-DELEGATE': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-delegate', question: '请委派只读子代理调查仓库说明并汇总', requesterLabel: '用户主会话' } }
    case 'HIVE-COORD-CREATE-SPACE': return { name: 'hive_create_space', arguments: { name: '迭代协调演示空间', multiRepoMode: true } }
    case 'HIVE-COORD-ENABLE': return { name: 'hive_enable_multi_repo', arguments: { spaceId: '{{space:迭代协调演示空间}}', workspacePath: workspacePaths.coord, devBranch: 'origin/dev' } }
    case 'HIVE-COORD-BIND': return { name: 'hive_bind_workspace', arguments: { spaceId: '{{space:迭代协调演示空间}}', workspacePath: workspacePaths.service, devBranch: 'origin/dev' } }
    case 'HIVE-COORD-TAKEOVER': return { name: 'hive_takeover_issue', arguments: { reference: 'acme-org/hive-coord#101' } }
    case 'HIVE-COORD-PLAN-DISCUSS': return { name: 'hive_plan_iteration', arguments: { spaceId: '{{space:迭代协调演示空间}}', references: ['acme-org/hive-coord#101', 'acme-org/hive-coord#102', 'acme-org/service-alpha#201', 'acme-org/service-alpha#202'] } }
    case 'HIVE-COORD-PLAN-START': return { name: 'hive_plan_iteration', arguments: { spaceId: '{{space:迭代协调演示空间}}', references: ['acme-org/hive-coord#101', 'acme-org/hive-coord#102', 'acme-org/service-alpha#201', 'acme-org/service-alpha#202'] } }
    case 'HIVE-COORD-PLAN-REPEAT': return { name: 'hive_plan_iteration', arguments: { spaceId: '{{space:迭代协调演示空间}}', references: ['acme-org/hive-coord#101', 'acme-org/hive-coord#102', 'acme-org/service-alpha#201', 'acme-org/service-alpha#202'] } }
    case 'HIVE-COORD-PLAN-REGISTERED': return { name: 'hive_plan_iteration', arguments: { spaceId: '{{space:迭代协调演示空间}}', references: ['acme-org/hive-coord#101'] } }
    case 'HIVE-COORD-PLAN-NEGATED': return { name: 'hive_plan_iteration', arguments: { spaceId: '{{space:迭代协调演示空间}}', references: ['acme-org/hive-coord#101'] } }
    case 'HIVE-COORD-PLAN-CONDITIONAL': return { name: 'hive_plan_iteration', arguments: { spaceId: '{{space:迭代协调演示空间}}', references: ['acme-org/hive-coord#101'] } }
    case 'HIVE-E2E-CONSULT-PAGE': return { name: 'hive_consult_owner', arguments: { spaceId: '{{consultSpaceId}}', consultId: 'consult-page-alpha', question: '页面发起的首次咨询：模块边界是什么？', requesterLabel: '页面用户会话' } }
    case 'HIVE-E2E-CONSULT-BIZ': return { name: 'hive_consult_owner', arguments: { spaceId: '{{consultSpaceId}}', repository: '{{consultRepoId}}', consultId: 'consult-page-biz', question: '业务仓负责人：模块边界是什么？', requesterLabel: '页面用户会话' } }
    case 'HIVE-E2E-OWNER-EDIT': return { name: 'hive_update_owner', arguments: { spaceId: '{{alphaSpaceId}}', displayName: '平台负责人', avatar: '🧭', responsibility: '负责架构评审与发布规则核对。', supplement: '回答前先核对 dev 分支与只读边界。' } }
    case 'HIVE-E2E-OWNER-EDIT-CROSS': return { name: 'hive_update_owner', arguments: { spaceId: 'space-cross-fixture', displayName: '越权名称' } }
    case 'HIVE-E2E-OWNER-CONSULT-AFTER-EDIT': return { name: 'hive_consult_owner', arguments: { spaceId: '{{alphaSpaceId}}', consultId: 'consult-after-edit', question: '请回报当前负责人配置', requesterLabel: '用户主会话' } }
    default: return null
  }
}

function fillTemplate(args, state) {
  return JSON.parse(JSON.stringify(args)
    .replaceAll('{{alphaSpaceId}}', state.alphaSpaceId ?? '')
    .replaceAll('{{betaSpaceId}}', state.betaSpaceId ?? '')
    .replaceAll('{{consultSpaceId}}', state.consultSpaceId ?? '')
    .replaceAll('{{consultRepoId}}', state.consultRepoId ?? '')
    .replace(/\{\{space:([^}]+)\}\}/g, (_m, name) => state.spaceIds[name] ?? ''))
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, pid: process.pid, state: { ...state, held: state.held.length } }))
    return
  }
  if (req.method === 'POST' && url.pathname === '/gate') {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { /* default */ }
      if (typeof body.hold === 'boolean') state.gateHold = body.hold
      const released = body.hold === false ? releaseHeld() : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, gateHold: state.gateHold, released, held: state.held.length }))
    })
    return
  }
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
    if (req.method === 'POST' && url.pathname.endsWith('/embeddings')) {
      const chunks2 = []
      req.on('data', c => chunks2.push(c))
      req.on('end', () => {
        let body2
        try { body2 = JSON.parse(Buffer.concat(chunks2).toString('utf8')) } catch { sendJson(res, 400, { error: { message: 'invalid json' } }); return }
        const inputs = Array.isArray(body2.input) ? body2.input : [body2.input ?? '']
        log({ seq: (state.requests += 1), kind: 'embedding', model: body2.model ?? null, count: inputs.length })
        sendJson(res, 200, { object: 'list', data: inputs.map((item, index) => ({ object: 'embedding', index, embedding: embed(typeof item === 'string' ? item : JSON.stringify(item)) })), model: body2.model ?? 'probe-embed', usage: { prompt_tokens: 1, total_tokens: 1 } })
      })
      return
    }
    res.writeHead(404).end('{}')
    return
  }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    // OpenViking VLM requests have no tools array; answer with the empty JSON it expects.
    if (!Array.isArray(body.tools)) {
      log({ seq: (state.requests += 1), kind: 'ov-vlm', model: body.model ?? null, messageCount: (body.messages ?? []).length })
      sendJson(res, 200, { id: 'probe-vlm-chat', object: 'chat.completion', created: 1, model: body.model ?? 'probe-vlm', choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      return
    }
    const authOk = req.headers.authorization === `Bearer ${apiKey}`
    const workspacePaths = JSON.parse(process.env.HIVE_WORKSPACE_PATHS ?? '{}')
    const messages = body.messages ?? []
    const toolText = lastToolText(messages)
    const userText = lastUserText(messages)
    if ((toolText.includes('Alpha 单仓空间') || toolText.includes('Memory 单仓空间')) && !state.alphaSpaceId) state.alphaSpaceId = findSpaceId(toolText)
    if (toolText.includes('Beta 工作区空间') && !state.betaSpaceId) state.betaSpaceId = findSpaceId(toolText)
    for (const match of toolText.matchAll(/空间「([^」]+)」（(space-[0-9a-f-]{36})）/g)) {
      if (!state.spaceIds[match[1]]) state.spaceIds[match[1]] = match[2]
    }

    const explicitConsultSpace = /HIVE-SPACE-ID:(space-[0-9a-f-]{36})/.exec(userText)?.[1]
    if (explicitConsultSpace) state.consultSpaceId = explicitConsultSpace
    const explicitConsultRepo = /HIVE-REPO-ID:([0-9a-f-]{36})/.exec(userText)?.[1]
    if (explicitConsultRepo) state.consultRepoId = explicitConsultRepo
    const justExecutedTool = messages.at(-1)?.role === 'tool'
    const marker = /HIVE-(?:E2E|MR|COORD)-[A-Z0-9-]+/.exec(userText)?.[0] ?? null
    // A direct takeover command must stay in the exact user-command shape (#19 gating);
    // it never carries a HIVE- marker prefix.
    const explicit = !justExecutedTool && userText.startsWith('接管 acme-org/hive-coord#101 并开工')
      ? { name: 'hive_takeover_issue', arguments: { reference: 'acme-org/hive-coord#101' } }
      : null
    const planned = explicit ?? (marker && !justExecutedTool ? planFor(marker, workspacePaths) : null)
    const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean)
    const routed = planned ? null : ownerOrAckReply(messages, justExecutedTool)
    const kind = planned ? 'tool' : routed?.markerKind ?? 'text'
    state.requests += 1
    state.markerKinds[kind] = (state.markerKinds[kind] ?? 0) + 1
    log({ seq: state.requests, userText: userText.slice(0, 160), marker, kind, plannedTool: planned?.name ?? routed?.tool?.name ?? null, consultId: routed?.reply ? parseLineEnvelope(routed.reply, 'HIVE-REPLY')?.consultId ?? parseLineEnvelope(routed.reply, 'HIVE-ACK')?.consultId ?? null : null, hasToolResult: Boolean(toolText), toolNames: toolNames.filter(n => n.startsWith('hive_')), authOk })
    if (!authOk) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return }

    if (routed?.holdable && state.gateHold) {
      state.held.push({ res, body, reply: routed.reply })
      return
    }
    writeSse(res, body, planned ? { tool: planned, marker } : routed?.tool ? { tool: routed.tool, marker: 'owner-write' } : { text: routed?.reply ?? (toolText ? `工具执行结果摘要：${toolText.slice(0, 2000)}` : `未触发工具：${marker ?? userText.slice(0, 40)}`) })
  })
})

function writeSse(res, body, { tool, marker, text }) {
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-hive-${created}`, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-echo' }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = v => res.write(`data: ${JSON.stringify(v)}\n\n`)
  if (tool) {
    const rawArgs = JSON.stringify(fillTemplate(tool.arguments, state))
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${marker}`, type: 'function', function: { name: tool.name, arguments: rawArgs } }] }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
  } else {
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n')
}

server.listen(port, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port }
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify(info) + '\n', { mode: 0o600 })
  process.stdout.write(`MOCK_READY ${JSON.stringify(info)}\n`)
})
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref() })
