// Minimal trusted memory adapter for Ghost Hive (T26b / #72, Q36, Q101).
//
// Reuses an EXTERNAL OpenViking server for all memory persistence, indexing and
// retrieval; Hive stores no memories itself (only a 0600 binding file with the
// server-issued credential per space, outside the repository).
//
// Why this adapter is needed:
// - The installed @openviking/dsh-memory-plugin only exposes session policy
//   (normal/read-only/off). It does not prove a space scope, and its connection
//   (account/apiKey) is process-global, not per session cwd.
// - Repo files (.openviking/*) and peer names are writable by the repository and
//   can never authorize recall.
//
// How scope is established and checked:
// - Requires OpenViking `api_key` auth with a personal key issued per space by
//   OpenViking's admin API. The server binds that key to one (account, user);
//   X-OpenViking-Account/User headers are ignored by the server.
// - Every recall/probe carries `X-OpenViking-Actor-Peer: <boundPeerId>` and
//   `peer_scope: 'actor'`, and excludes the shared user-root memories URI. On
//   OpenViking 0.5.6 the server hides other peers from an actor peer
//   (`is_hidden_by_actor_peer_view` -> HTTP 403) and denies cross-user URIs.
// - Verification PROBES the live server (negative cross-peer and cross-user
//   probes that must fail with 403/401, positive own-scope probe that must
//   return 200). A `trusted`-mode server that honors identity headers fails
//   these probes and is NOT accepted.
// - Official plugin policy on the owner session stays `off` while the adapter
//   is active, so the official plugin never injects unscoped user-root recall;
//   only this adapter's verified scoped context (`<hive-memory-context>`) is
//   added to the owner turn. When disabled, unreachable or unverified, recall
//   is skipped and the consultation continues normally.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const MEMORY_BINDINGS_FILE = 'memory-bindings.json'

function apiEndpoint(value) {
  try {
    const url = new URL(value)
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (url.username || url.password || url.search || url.hash) return ''
    return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? url.origin : ''
  } catch { return '' }
}

async function httpJson(endpoint, pathname, { method = 'GET', apiKey, body, actorPeerId, extraHeaders = {}, timeoutMs = 8000 } = {}) {
  const headers = { Accept: 'application/json', ...extraHeaders }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (actorPeerId) headers['X-OpenViking-Actor-Peer'] = actorPeerId
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let response
  try {
    response = await fetch(new URL(pathname, endpoint).toString(), {
      method,
      headers,
      redirect: 'error',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { httpStatus: 0, ok: false, networkError: String(error?.cause?.code ?? error?.message ?? error), json: null }
  }
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 300) } }
  return { httpStatus: response.status, ok: response.ok && json?.status !== 'error', json }
}

export function createMemoryAdapter({ config = null, stateDir } = {}) {
  const enabled = config !== null && config !== undefined && typeof config === 'object' && config.enabled !== false
  const endpoint = apiEndpoint(config?.endpoint)
  const adminKey = typeof config?.adminKey === 'string' ? config.adminKey : ''
  const scoreThreshold = Number.isFinite(Number(config?.scoreThreshold)) ? Number(config.scoreThreshold) : 0.2
  const timeoutMs = Number.isFinite(Number(config?.timeoutMs)) ? Math.max(1000, Number(config.timeoutMs)) : 8000
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const bindingsPath = path.join(stateDir, MEMORY_BINDINGS_FILE)
  let bindings = {}
  if (fs.existsSync(bindingsPath)) {
    try { bindings = JSON.parse(fs.readFileSync(bindingsPath, 'utf8')) } catch { bindings = {} }
  }
  // Last verification/health outcome per space, for audit and status surfaces.
  const lastStatus = Object.create(null)
  const pendingBindings = new Map()

  function persistBindings() {
    const temp = `${bindingsPath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(bindings, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(temp, 0o600)
    fs.renameSync(temp, bindingsPath)
  }

  function publicBinding(b) {
    if (!b) return null
    const { spaceId, accountId, userId, peerId, peerRootUri, userRootMemoriesUri, provisionedAt } = b
    return { spaceId, accountId, userId, peerId, peerRootUri, userRootMemoriesUri, provisionedAt, hasKey: Boolean(b.apiKey) }
  }

  async function provisionBinding(space) {
    const existing = bindings[space.id]
    if (existing?.endpoint === endpoint && existing.apiKey) return existing
    if (!adminKey) return null
    const suffix = crypto.createHash('sha256').update(`${endpoint}\0${space.id}`).digest('hex').slice(0, 12)
    const accountId = `hive-${suffix}`
    const adminUserId = 'space-owner'
    const peerId = `sp-${suffix}`
    const created = await httpJson(endpoint, '/api/v1/admin/accounts', {
      method: 'POST',
      apiKey: adminKey,
      body: { account_id: accountId, admin_user_id: adminUserId, seed: `hive-${suffix}-${crypto.randomBytes(6).toString('hex')}` },
      timeoutMs,
    })
    let apiKey = created.json?.result?.user_key
    if (!apiKey) {
      // Account already exists (e.g. after binding reset): issue a fresh personal key via user registration or key regeneration.
      const users = await httpJson(endpoint, `/api/v1/admin/accounts/${encodeURIComponent(accountId)}/users?include_credentials=true`, { apiKey: adminKey, timeoutMs })
      const list = Array.isArray(users.json?.result) ? users.json.result : (users.json?.result?.users ?? [])
      const found = list.find(u => u.user_id === adminUserId && u.api_key)
      apiKey = found?.api_key
    }
    if (!apiKey) return null
    // Learn the server-bound user id from an explicit URI error or ls: the server resolves viking://user to our user root.
    const selfLs = await httpJson(endpoint, '/api/v1/fs/ls?uri=' + encodeURIComponent('viking://user'), { apiKey, actorPeerId: peerId, timeoutMs })
    const userRoot = (Array.isArray(selfLs.json?.result) ? selfLs.json.result : []).find(item => item?.uri?.startsWith('viking://user/') && item.isDir)?.uri
      ?? selfLs.json?.result?.uri ?? null
    if (!userRoot) return null
    const userId = userRoot.split('/')[3]
    const binding = {
      endpoint,
      spaceId: space.id,
      accountId,
      userId,
      peerId,
      apiKey,
      peerRootUri: `viking://user/${userId}/peers/${peerId}/memories`,
      userRootMemoriesUri: `viking://user/${userId}/memories`,
      provisionedAt: new Date().toISOString(),
    }
    bindings[space.id] = binding
    persistBindings()
    return binding
  }

  async function bindingForSpace(space) {
    if (pendingBindings.has(space.id)) return pendingBindings.get(space.id)
    const pending = provisionBinding(space)
    pendingBindings.set(space.id, pending)
    try { return await pending } finally { pendingBindings.delete(space.id) }
  }

  // Verify scope against the live server: positive own-peer read, negative
  // cross-peer read (must be hidden -> 403/401) and negative cross-user read
  // with spoofed identity headers (must still be denied -> 403/401).
  async function verifyBinding(binding) {
    if (!binding?.apiKey || !binding.peerId || !binding.userRootMemoriesUri) {
      return { verified: false, reason: '缺少完整的绑定凭据' }
    }
    const own = await httpJson(binding.endpoint, '/api/v1/search/find', {
      method: 'POST',
      apiKey: binding.apiKey,
      actorPeerId: binding.peerId,
      body: { query: 'scope verification probe', target_uri: binding.peerRootUri, limit: 1 },
      timeoutMs,
    })
    if (!own.ok || own.httpStatus !== 200) {
      return { verified: false, reason: `本空间范围读取失败（HTTP ${own.httpStatus}${own.networkError ? ' ' + own.networkError : ''}）`, probes: { own: own.httpStatus } }
    }
    const crossPeer = await httpJson(binding.endpoint, '/api/v1/search/find', {
      method: 'POST',
      apiKey: binding.apiKey,
      actorPeerId: binding.peerId,
      body: { query: 'cross peer probe', target_uri: `${binding.userRootMemoriesUri.replace('/memories', '')}/peers/__other_peer_probe__/memories`, limit: 1 },
      timeoutMs,
    })
    const crossUser = await httpJson(binding.endpoint, '/api/v1/search/find', {
      method: 'POST',
      apiKey: binding.apiKey,
      actorPeerId: binding.peerId,
      extraHeaders: { 'X-OpenViking-User': '__other_user_probe__', 'X-OpenViking-Account': 'trusted-bypass-probe' },
      body: { query: 'cross user probe', target_uri: 'viking://user/__other_user_probe__/memories', limit: 1 },
      timeoutMs,
    })
    const peerDenied = crossPeer.httpStatus === 403 || crossPeer.httpStatus === 401
    const userDenied = crossUser.httpStatus === 403 || crossUser.httpStatus === 401
    const probes = { own: own.httpStatus, crossPeer: crossPeer.httpStatus, crossUserWithSpoofedHeaders: crossUser.httpStatus }
    if (!peerDenied || !userDenied) {
      return { verified: false, reason: '服务器未强制隔离其他 peer 或其他用户（负向探针未被拒绝）', probes }
    }
    return { verified: true, probes }
  }

  async function statusForSpace(space) {
    if (!enabled || !endpoint) {
      lastStatus[space.id] = { state: 'unconfigured', at: new Date().toISOString(), reason: '未配置外部记忆适配器（默认关闭）' }
      return { verdict: 'unconfigured', verified: false, reason: lastStatus[space.id].reason, publicBinding: null }
    }
    try {
      const binding = await bindingForSpace(space)
      if (!binding) {
        lastStatus[space.id] = { state: 'unavailable', at: new Date().toISOString(), reason: '适配器无法开通本空间个人凭据（服务不可达或鉴权拒绝）' }
        return { verdict: 'unavailable', verified: false, reason: lastStatus[space.id].reason, publicBinding: null }
      }
      const check = await verifyBinding(binding)
      lastStatus[space.id] = {
        state: check.verified ? 'verified' : 'unverified',
        at: new Date().toISOString(),
        ...(check.verified ? {} : { reason: check.reason }),
        probes: check.probes,
        accountId: binding.accountId,
        userId: binding.userId,
        peerId: binding.peerId,
      }
      if (!check.verified) return { verdict: 'unverified', verified: false, reason: check.reason, probes: check.probes, publicBinding: publicBinding(binding) }
      return { verdict: 'verified', verified: true, publicBinding: publicBinding(binding), probes: check.probes }
    } catch (error) {
      lastStatus[space.id] = { state: 'unavailable', at: new Date().toISOString(), reason: '无法核实本空间的外部记忆绑定。' }
      return { verdict: 'unavailable', verified: false, reason: lastStatus[space.id].reason, publicBinding: null }
    }
  }

  // Scoped recall. Never throws; on failure returns { ok: false } so the
  // caller degrades and still runs the ordinary consultation.
  async function recall(spaceId, query, { timeoutMs: overrideTimeout } = {}) {
    const binding = bindings[spaceId]
    if (!enabled || binding?.endpoint !== endpoint || !binding?.apiKey || lastStatus[spaceId]?.state !== 'verified') {
      return { ok: false, reason: '本空间无已核实的记忆绑定' }
    }
    const text = String(query ?? '').trim().slice(0, 2000)
    if (!text) return { ok: true, entries: [], rendered: '', entryCount: 0 }
    const result = await httpJson(binding.endpoint, '/api/v1/search/search', {
      method: 'POST',
      apiKey: binding.apiKey,
      actorPeerId: binding.peerId,
      body: {
        query: text,
        mode: 'context',
        purpose: 'coding',
        peer_scope: 'actor',
        score_threshold: scoreThreshold,
        max_tokens: 1400,
        // Exclude the shared user-root self memories (`origin=self`);
        // `.../peers/<peer>/memories` is NOT under this path so peer memories stay in scope.
        exclude_uris: [binding.userRootMemoriesUri],
      },
      timeoutMs: overrideTimeout ?? timeoutMs,
    })
    if (!result.ok) {
      const reason = `本空间记忆召回失败（HTTP ${result.httpStatus}${result.networkError ? ' ' + result.networkError : ''}）`
      lastStatus[spaceId] = { ...(lastStatus[spaceId] ?? {}), lastRecall: { at: new Date().toISOString(), ok: false, reason } }
      return { ok: false, reason, httpStatus: result.httpStatus }
    }
    const returned = result.json?.result?.entries
    const insideScope = entry => typeof entry?.uri === 'string'
      && entry.uri.startsWith(binding.peerRootUri + '/')
      && !entry.uri.slice(binding.peerRootUri.length + 1).split('/').some(part => !part || part === '.' || part === '..' || /[%?#\\]/.test(part))
      && typeof entry.text === 'string'
    if (!Array.isArray(returned) || !returned.every(insideScope)) {
      const reason = '外部记忆结果含无法核实来源的条目，已跳过本次召回。'
      lastStatus[spaceId] = { ...lastStatus[spaceId], lastRecall: { at: new Date().toISOString(), ok: false, reason } }
      return { ok: false, reason }
    }
    const entries = returned.slice(0, 6).map(e => ({ uri: e.uri, origin: e.origin ?? null, score: e.score, text: e.text.slice(0, 600) }))
    const rendered = entries.map(e => `- ${e.uri}\n${e.text}`).join('\n')
    lastStatus[spaceId] = { ...(lastStatus[spaceId] ?? {}), lastRecall: { at: new Date().toISOString(), ok: true, entryCount: entries.length } }
    return { ok: true, entries, rendered, entryCount: entries.length }
  }

  return {
    get configured() { return enabled && Boolean(endpoint) },
    get lastStatus() { return structuredClone(lastStatus) },
    statusForSpace,
    recall,
  }
}
