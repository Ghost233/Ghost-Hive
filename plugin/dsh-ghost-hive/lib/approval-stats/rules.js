import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { classifyCommand, classifyToolCall } from './parse.js'

// Never interpret a prefix, a shell expression or an aggregated command shape.
export function simpleCommand(command) {
  return typeof command === 'string' && /^[a-zA-Z0-9_./+-]+(?: [a-zA-Z0-9_./+=:@,-]+)*$/.test(command)
    && command.trim() === command && classifyCommand(command).quickAddEligible === true
}
function check(ok) { if (!ok) throw new Error('无效的授权范围、命令或工具参数') }
function identity(value) { return typeof value === 'string' && value.trim() !== '' }
export function grantableTool(name) {
  return !/^(bash$|run_code$|terminal_|shell$|powershell$|pwsh$|hiveRules)/i.test(name)
}
function validate(row) {
  check(identity(row.id) && ['workspace','session','global'].includes(row.scope))
  if (row.scope !== 'global') check(identity(row.workspaceId))
  if (row.scope === 'session') check(identity(row.sessionId))
  if (row.commands !== undefined) {
    check(!Object.hasOwn(row, 'tool') && !row.allArguments && !Object.hasOwn(row, 'args'))
    check(Array.isArray(row.commands) && row.commands.length > 0 && row.commands.length <= 32 && row.commands.every(simpleCommand))
  } else {
    check(typeof row.tool === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(row.tool))
    check(grantableTool(row.tool))
    check(row.allArguments === true ? !Object.hasOwn(row, 'args') : row.args && typeof row.args === 'object' && !Array.isArray(row.args))
    check(classifyToolCall(row.tool, row.args ?? {}).quickAddEligible === true)
  }
  return row
}

export function openRules(file, ownerOf) {
  let rows = []
  if (fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    check(Array.isArray(data) && data.length <= 500)
    rows = data.map(validate)
  }
  function commit(next) {
    check(next.length <= 500)
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = file + '.' + randomUUID()
    fs.writeFileSync(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
    rows = next
  }
  function match(exec) {
    const sid = exec.agent?.session?.id
    if (!identity(sid) || exec.host || exec.parent?.host || exec.definition?.host === 'explicit') return
    const wid = ownerOf(sid)
    if (!identity(wid)) return
    const args = exec.arguments
    if (!args || typeof args !== 'object' || Array.isArray(args)) return
    return rows.find(row => {
      if (row.scope !== 'global' && row.workspaceId !== wid) return false
      if (row.scope === 'session' && row.sessionId !== sid) return false
      if (row.commands) return exec.name === 'bash' && row.commands.includes(args.command)
        && Object.keys(args).every(k => k === 'command' || (k === 'description' && typeof args.description === 'string'))
      return exec.name === row.tool && (row.allArguments === true || isDeepStrictEqual(row.args, args))
    })?.id
  }
  return {
    list: () => structuredClone(rows), match,
    add(input) {
      const { sessionId, workspaceId, scope = 'workspace', ...rest } = structuredClone(input)
      check(identity(sessionId) && identity(workspaceId) && ownerOf(sessionId) === workspaceId)
      check(Object.keys(rest).every(k => ['commands','tool','args','allArguments'].includes(k)))
      const row = validate({ ...rest, scope, id: randomUUID(), ...(scope !== 'global' && { workspaceId }), ...(scope === 'session' && { sessionId }) })
      const existing = rows.find(r => isDeepStrictEqual({ ...r, id: row.id }, row))
      if (!existing) commit([...rows, row])
      return structuredClone(existing ?? row)
    },
    remove(id) {
      check(rows.some(r => r.id === id))
      commit(rows.filter(r => r.id !== id))
    },
  }
}

// Never split an official response-level decision or grant a run_code subcall.
export function singleNativeCall(exec) {
  if (!exec.token || exec.parent !== undefined || !exec.rootCallId || exec.callId !== exec.rootCallId || exec.name === 'run_code') return false
  try {
    const message = exec.agent.session.deriveMessages().findLast(m => m.role === 'assistant' && m.content.some(c => c.type === 'tool-call' && c.id === exec.rootCallId))
    const calls = message?.content.filter(c => c.type === 'tool-call')
    if (calls?.length !== 1 || calls[0].name !== exec.name) return false
    const args = JSON.parse(calls[0].arguments === '' ? '{}' : calls[0].arguments)
    return args?.sandbox_permissions === undefined && isDeepStrictEqual(args, exec.arguments)
  } catch { return false }
}

export function wrapReview(store, preset, original, hits = new WeakMap()) {
  return async (exec, next) => {
    const session = exec.agent?.session
    const id = session && preset(session) === 'auto' && store.match(exec)
    if (!id) return original(exec, next)
    if (exec.token) hits.set(exec.token, id)
    const result = await next()
    if (result.kind !== 'allow') return result
    if (exec.signal?.aborted || preset(session) !== 'auto' || store.match(exec) !== id) return { kind: 'cancel' }
    return result
  }
}
