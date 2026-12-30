// Deterministic OpenAI Chat Completions stub for Ghost Hive #249 / #277 real-host 4-seat check.
// Supports both:
//   1) single-handoff mode: manager takes over + syncs plan (note carries prepared p1/p2/p3 ids);
//      developer reads the real plan via hive_read_work_records, assigns all 3 participants,
//      and resumes p2 in the same developer turn after p2 parks on wait.
//   2) control multi-turn mode: manager drives takeover, lifecycle resume, assign, and p2 resume.
import fs from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
function arg(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const readyFile = arg('--ready-file')
const logFile = arg('--log')
const apiKey = process.env.TIMELINE_PROBE_MOCK_KEY ?? 'probe-mock-key'
const controlToken = process.env.MOCK_CONTROL_TOKEN ?? apiKey

let requestSeq = 0
const openGates = new Set()
const gateWaiters = new Map()
const heldNow = new Map()

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n')
}

function waitForGate(name, meta, req, res) {
  if (openGates.has(name)) return Promise.resolve(false)
  const id = meta.seq + ':' + name
  heldNow.set(id, { id, gate: name, ...meta, since: new Date().toISOString() })
  return new Promise(resolve => {
    const done = aborted => {
      heldNow.delete(id)
      const list = gateWaiters.get(name)
      if (list) {
        const idx = list.indexOf(release)
        if (idx >= 0) list.splice(idx, 1)
      }
      resolve(aborted)
    }
    const release = () => done(false)
    const onClose = () => { if (!res.writableEnded) done(true) }
    req.once('close', onClose)
    if (!gateWaiters.has(name)) gateWaiters.set(name, [])
    gateWaiters.get(name).push(release)
  })
}

function openGate(name) {
  openGates.add(name)
  const list = gateWaiters.get(name) ?? []
  gateWaiters.delete(name)
  for (const fn of list) fn()
  return list.length
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(p => typeof p === 'string' ? p : (p?.type === 'text' ? p.text : '')).join('')
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

function extractToolNames(body) {
  if (!Array.isArray(body.tools)) return []
  return body.tools.map(t => t?.function?.name ?? t?.name ?? '').filter(Boolean).sort()
}

function extractSystemText(messages) {
  return messages.filter(m => m?.role === 'system').map(m => textOf(m.content)).join('\n---\n')
}

function classifyReportRequest(messages) {
  const lastMsg = messages.at(-1)
  if (lastMsg?.role !== 'user') return null
  const text = textOf(lastMsg.content)
  if (text.startsWith('Write a Timeline report for ')) return { kind: 'base' }
  if (text.startsWith('Repair the draft to meet the format and writing rules.')) return { kind: 'repair' }
  return null
}

function calledToolsSince(messages, startIdx) {
  const names = []
  for (let i = startIdx + 1; i < messages.length; i += 1) {
    const m = messages[i]
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function?.name) names.push(tc.function.name)
      }
    }
  }
  return names
}

function toolOutputsSince(messages, startIdx) {
  const texts = []
  for (let i = startIdx + 1; i < messages.length; i += 1) {
    if (messages[i]?.role === 'tool') texts.push(textOf(messages[i].content))
  }
  return texts
}

function parseParticipantIds(text) {
  const p1 = text.match(/p1=(session-[0-9a-f-]+)/)?.[1] ?? null
  const p2 = text.match(/p2=(session-[0-9a-f-]+)/)?.[1] ?? null
  const p3 = text.match(/p3=(session-[0-9a-f-]+)/)?.[1] ?? null
  if (!p1 || !p2 || !p3) return null
  return { p1, p2, p3 }
}

function parseIosAssignmentId(texts) {
  for (const t of texts) {
    const m = t.match(/-\s+(pa-[0-9a-f]{16})\s+iOS\b/)
    if (m) return m[1]
  }
  return null
}

function findLatestUserTrigger(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue
    const txt = textOf(messages[i].content)
    if (txt.includes('[ghost-hive-participation]')) {
      const idx = txt.indexOf('[ghost-hive-participation]')
      const jsonText = txt.slice(idx + '[ghost-hive-participation]'.length).trim()
      let payload = null
      try { payload = JSON.parse(jsonText) } catch {}
      return { kind: 'participation', index: i, text: txt, payload }
    }
    if (txt.includes('[HIVE-DISPATCH issue=')) {
      return { kind: 'dispatch', index: i, text: txt, payload: null }
    }
    if (txt.trim() === '继续 Hive 调度') {
      return { kind: 'lifecycle-resume', index: i, text: txt, payload: null }
    }
    if (txt.includes('[HIVE-277-RESUME-P2]')) {
      const m = txt.match(/assignmentId=(pa-[0-9a-f]{16})/)
      return { kind: 'resume-p2', index: i, text: txt, payload: { assignmentId: m?.[1] ?? null } }
    }
    if (txt.includes('[HIVE-277-ASSIGN-PARTICIPANTS]')) {
      return { kind: 'assign-participants', index: i, text: txt, payload: parseParticipantIds(txt) }
    }
    if (txt.includes('[HIVE-277-SINGLE-HANDOFF]')) {
      return { kind: 'single-handoff', index: i, text: txt, payload: parseParticipantIds(txt) }
    }
    if (txt.includes('[HIVE-277-HANDOFF]')) {
      return { kind: 'handoff', index: i, text: txt, payload: parseParticipantIds(txt) }
    }
  }
  return { kind: 'other', index: -1, text: '', payload: null }
}

function buildPlanArgs(note) {
  return {
    reference: 'acme/repo#12',
    action: 'create',
    plan: {
      goal: '三端联合验证 #12（一名开发者 + 三名正式验证参与者）',
      ...(note ? { note } : {}),
      steps: [
        {
          id: 'S1',
          title: '三端联合验证',
          status: 'in_progress',
          children: [
            { id: 'S1.1', title: 'Android 端核验', status: 'pending' },
            { id: 'S1.2', title: 'iOS 端核验', status: 'pending' },
            { id: 'S1.3', title: 'Desktop 端核验', status: 'pending' },
          ],
        },
      ],
    },
  }
}

function decide(body, seq) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const tools = extractToolNames(body)
  const reportInfo = classifyReportRequest(messages)
  if (reportInfo) {
    return {
      kind: 'text',
      role: 'timeline-report',
      text: JSON.stringify({ progress: ['Stub report cycle'], uncertainties: [], userActions: [] }),
    }
  }
  const trigger = findLatestUserTrigger(messages)
  const called = trigger.index >= 0 ? calledToolsSince(messages, trigger.index) : []
  const outputs = trigger.index >= 0 ? toolOutputsSince(messages, trigger.index) : []

  if (trigger.kind === 'single-handoff' || trigger.kind === 'handoff') {
    const isSingle = trigger.kind === 'single-handoff'
    if (!called.includes('hive_takeover_issue')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_takeover_issue',
        args: { reference: 'acme/repo#12', worktreeMode: 'worktree' },
        callId: 'call_takeover_' + seq,
      }
    }
    if (!tools.includes('hive_sync_issue_plan') && !called.includes('hive_sync_issue_plan')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_tools',
        args: { group: 'records' },
        callId: 'call_tools_records_' + seq,
      }
    }
    if (!called.includes('hive_sync_issue_plan')) {
      const note = isSingle && trigger.payload
        ? '已准备验证会话：p1=' + trigger.payload.p1 + ', p2=' + trigger.payload.p2 + ', p3=' + trigger.payload.p3
        : undefined
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_sync_issue_plan',
        args: buildPlanArgs(note),
        callId: 'call_sync_plan_' + seq,
      }
    }
    return {
      kind: 'text',
      role: 'manager',
      text: isSingle ? 'MANAGER_SINGLE_HANDOFF_DONE' : 'MANAGER_TAKEOVER_AND_PLAN_DONE',
    }
  }

  if (trigger.kind === 'lifecycle-resume') {
    if (!tools.includes('hive_lifecycle') && !called.includes('hive_lifecycle')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_tools',
        args: { group: 'lifecycle' },
        callId: 'call_tools_lifecycle_' + seq,
      }
    }
    if (!called.includes('hive_lifecycle')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_lifecycle',
        args: { action: 'resume' },
        callId: 'call_lifecycle_resume_' + seq,
      }
    }
    return { kind: 'text', role: 'manager', text: 'MANAGER_LIFECYCLE_RESUMED' }
  }

  if (trigger.kind === 'assign-participants') {
    const { p1, p2, p3 } = trigger.payload
    if (!tools.includes('hive_assign_plan_participants') && !called.includes('hive_assign_plan_participants')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_tools',
        args: { group: 'participation' },
        callId: 'call_tools_participation_' + seq,
      }
    }
    if (!called.includes('hive_assign_plan_participants')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_assign_plan_participants',
        args: {
          reference: 'acme/repo#12',
          participants: [
            { sessionId: p1, label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
            { sessionId: p2, label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
            { sessionId: p3, label: 'Desktop', kind: 'participant', stepIds: ['S1.3'], apps: ['desktop'] },
          ],
        },
        callId: 'call_assign_parts_' + seq,
      }
    }
    return { kind: 'text', role: 'manager', text: 'MANAGER_PARTICIPANTS_ASSIGNED' }
  }

  if (trigger.kind === 'resume-p2') {
    if (!tools.includes('hive_manage_plan_participant')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_tools',
        args: { group: 'participation' },
        callId: 'call_tools_part_resume_' + seq,
      }
    }
    if (!called.includes('hive_manage_plan_participant')) {
      return {
        kind: 'tool_call',
        role: 'manager',
        name: 'hive_manage_plan_participant',
        args: {
          reference: 'acme/repo#12',
          assignmentId: trigger.payload.assignmentId,
          action: 'resume',
          conditionChange: '测试包 v1.0.1 已上传',
          observedVersion: 'v1.0.1',
        },
        callId: 'call_resume_p2_' + seq,
      }
    }
    return { kind: 'text', role: 'manager', text: 'MANAGER_RESUME_P2_DONE' }
  }

  if (trigger.kind === 'dispatch') {
    const devMode = process.env.MOCK_DEV_MODE ?? 'control'
    if (devMode === 'single') {
      // Developer reads the unique issue plan comment (hive_read_issue_plan), reads the handed-off
      // p1/p2/p3 session ids from its real [HIVE-DISPATCH] ticket context, assigns all 3 formal
      // verification participants, waits for p2 to park on wait, and resumes p2 in THIS SAME turn.
      if (!tools.includes('hive_read_issue_plan') && !called.includes('hive_read_issue_plan')) {
        return {
          kind: 'tool_call',
          role: 'developer',
          holdGate: 'dev-before-read-plan',
          name: 'hive_tools',
          args: { group: 'records' },
          callId: 'call_dev_records_tools_' + seq,
        }
      }
      if (!called.includes('hive_read_issue_plan')) {
        return {
          kind: 'tool_call',
          role: 'developer',
          name: 'hive_read_issue_plan',
          args: { reference: 'acme/repo#12' },
          callId: 'call_dev_read_plan_' + seq,
        }
      }
      const parsedIds = parseParticipantIds(trigger.text) ?? outputs.map(parseParticipantIds).find(Boolean) ?? null
      if (!parsedIds) {
        return {
          kind: 'text',
          role: 'developer',
          text: 'DEV_NO_PARTICIPANT_IDS_IN_DISPATCH_CONTEXT',
        }
      }
      if (!tools.includes('hive_assign_plan_participants') && !called.includes('hive_assign_plan_participants')) {
        return {
          kind: 'tool_call',
          role: 'developer',
          name: 'hive_tools',
          args: { group: 'participation' },
          callId: 'call_dev_part_tools_' + seq,
        }
      }
      if (!called.includes('hive_assign_plan_participants')) {
        return {
          kind: 'tool_call',
          role: 'developer',
          name: 'hive_assign_plan_participants',
          args: {
            reference: 'acme/repo#12',
            participants: [
              { sessionId: parsedIds.p1, label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
              { sessionId: parsedIds.p2, label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
              { sessionId: parsedIds.p3, label: 'Desktop', kind: 'participant', stepIds: ['S1.3'], apps: ['desktop'] },
            ],
          },
          callId: 'call_dev_assign_parts_' + seq,
        }
      }
      const iosAssignId = parseIosAssignmentId(outputs)
      if (iosAssignId && !called.includes('hive_manage_plan_participant')) {
        return {
          kind: 'tool_call',
          role: 'developer',
          holdGate: 'dev-before-resume',
          name: 'hive_manage_plan_participant',
          args: {
            reference: 'acme/repo#12',
            assignmentId: iosAssignId,
            action: 'resume',
            conditionChange: '测试包 v1.0.1 已上传',
            observedVersion: 'v1.0.1',
          },
          callId: 'call_dev_resume_p2_' + seq,
        }
      }
      return {
        kind: 'text',
        role: 'developer',
        holdGate: 'dev-hold',
        text: 'DEV_SINGLE_HANDOFF_DONE',
      }
    }

    // control mode
    if (tools.includes('hive_query_issue_progress') && !called.includes('hive_query_issue_progress')) {
      return {
        kind: 'tool_call',
        role: 'developer',
        name: 'hive_query_issue_progress',
        args: { reference: 'acme/repo#12' },
        callId: 'call_dev_progress_' + seq,
      }
    }
    return {
      kind: 'text',
      role: 'developer',
      holdGate: 'dev-hold',
      text: 'DEV_READY: holding seat 1 for acme/repo#12 while formal verification participants run.',
    }
  }

  if (trigger.kind === 'participation' && trigger.payload) {
    const p = trigger.payload
    const label = p.label ?? 'unknown'
    if (!tools.includes('hive_report_participant_result')) {
      return {
        kind: 'tool_call',
        role: 'participant:' + label,
        name: 'hive_tools',
        args: { group: 'participation' },
        callId: 'call_part_tools_' + seq,
      }
    }
    if (p.action === 'resume-retest') {
      if (!called.includes('hive_report_participant_result')) {
        return {
          kind: 'tool_call',
          role: 'participant:' + label + ':retest',
          holdGate: 'report-go',
          name: 'hive_report_participant_result',
          args: {
            reference: p.reference,
            assignmentId: p.assignmentId,
            receiptId: 'rcpt-' + p.assignmentId + '-retest-' + String(p.retestSeq ?? 1),
            summary: label + ' 复测通过 (v1.0.1)',
            evidence: ['local-fixture:' + label.toLowerCase() + '-v1.0.1-pass'],
            steps: p.stepIds.map(id => ({ id, status: 'completed' })),
          },
          callId: 'call_part_retest_report_' + seq,
        }
      }
      return { kind: 'text', role: 'participant:' + label + ':retest', text: 'PARTICIPANT_RETEST_REPORTED:' + label }
    }
    if (label === 'iOS') {
      if (!called.includes('hive_manage_plan_participant')) {
        return {
          kind: 'tool_call',
          role: 'participant:iOS',
          holdGate: 'p2-wait-go',
          name: 'hive_manage_plan_participant',
          args: {
            reference: p.reference,
            assignmentId: p.assignmentId,
            action: 'wait',
            condition: '等待测试包 v1.0.1 上传',
            version: 'v1.0.0',
          },
          callId: 'call_p2_wait_' + seq,
        }
      }
      return { kind: 'text', role: 'participant:iOS', text: 'PARTICIPANT_WAITING:iOS' }
    }
    if (!called.includes('hive_report_participant_result')) {
      return {
        kind: 'tool_call',
        role: 'participant:' + label,
        holdGate: 'report-go',
        name: 'hive_report_participant_result',
        args: {
          reference: p.reference,
          assignmentId: p.assignmentId,
          receiptId: 'rcpt-' + p.assignmentId + '-1',
          summary: label + ' 验证通过',
          evidence: ['local-fixture:' + label.toLowerCase() + '-pass'],
          steps: p.stepIds.map(id => ({ id, status: 'completed' })),
        },
        callId: 'call_part_report_' + seq,
      }
    }
    return { kind: 'text', role: 'participant:' + label, text: 'PARTICIPANT_REPORTED:' + label }
  }

  return { kind: 'text', role: 'other', text: 'MOCK_OK' }
}

function sseText(res, body, text, seq) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-277-' + created + '-' + seq, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-tl' }
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

function sseToolCall(res, body, call, seq) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-277-' + created + '-' + seq, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-tl' }
  const send = v => res.write('data: ' + JSON.stringify(v) + '\n\n')
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: call.callId, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })); return
    }
    if (url.pathname.startsWith('/control/')) {
      if (req.headers['x-probe-token'] !== controlToken) { res.writeHead(401).end(); return }
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/control/gates') {
        res.end(JSON.stringify({ ok: true, openGates: [...openGates], held: [...heldNow.values()] }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/control/open-gate') {
        const b = await readJsonBody(req)
        const released = openGate(String(b.name ?? ''))
        res.end(JSON.stringify({ ok: true, name: b.name, released, openGates: [...openGates] }))
        return
      }
      res.writeHead(404).end(JSON.stringify({ ok: false, error: 'unknown control route' }))
      return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
    const authOk = (req.headers.authorization ?? '') === 'Bearer ' + apiKey
    const body = await readJsonBody(req)
    const messages = Array.isArray(body.messages) ? body.messages : []
    const tools = extractToolNames(body)
    const systemText = extractSystemText(messages)
    const trigger = findLatestUserTrigger(messages)
    const seq = ++requestSeq
    const action = decide(body, seq)
    const timelineTools = tools.filter(t => t.startsWith('timeline_'))
    log({
      seq,
      authOk,
      role: action.role ?? 'unknown',
      triggerKind: trigger.kind,
      assignmentId: trigger.payload?.assignmentId ?? null,
      retestSeq: trigger.payload?.retestSeq ?? null,
      timelineTools,
      hasPlanningText: systemText.includes('Task planning with Timeline'),
      toolName: action.kind === 'tool_call' ? action.name : null,
      holdGate: action.holdGate ?? null,
      actionKind: action.kind,
      lastToolResultPreview: messages.at(-1)?.role === 'tool' ? textOf(messages.at(-1).content).slice(0, 400) : null,
      dispatchUserTexts: messages.filter(m => m?.role === 'user').map(m => textOf(m.content)).filter(t => t.includes('[HIVE-DISPATCH issue=')),
      participationCount: messages.filter(m => m?.role === 'user').map(m => textOf(m.content)).filter(t => t.includes('[ghost-hive-participation]')).length,
    })
    if (!authOk) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid key' } }))
      return
    }
    if (action.holdGate) {
      const aborted = await waitForGate(action.holdGate, {
        seq,
        role: action.role,
        triggerKind: trigger.kind,
        assignmentId: trigger.payload?.assignmentId ?? null,
      }, req, res)
      if (aborted) return
    }
    if (action.kind === 'tool_call') sseToolCall(res, body, action, seq)
    else sseText(res, body, action.text, seq)
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }))
    } else {
      res.end()
    }
  }
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  if (readyFile) fs.writeFileSync(readyFile, JSON.stringify({ port, pid: process.pid }) + '\n')
})
