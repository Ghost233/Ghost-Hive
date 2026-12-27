import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openWorkRecordStore, executeRecordWork, readWorkRecords, recoverWorkRecords, recoverWorkRecordsAutomatically, recordActionReceipt, recordVerifiedAnomaly } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

export const REPO = 'github.com/acme/example'
export const REF = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: REPO, key: REPO + '#1', url: 'https://github.com/acme/example/issues/1' }
export const REF2 = { host: 'github.com', owner: 'acme', repo: 'example', number: 2, repoKey: REPO, key: REPO + '#2', url: 'https://github.com/acme/example/issues/2' }

const clone = value => structuredClone(value)

/** Fake gh mirrors the REST shapes verified from gh 2.106.1:
 *  - GET repos/o/r/issues/N: locked boolean, comments is a count, html_url is HTML
 *  - GET repos/o/r/issues/N/comments?per_page=100 --paginate --slurp: [[page...],[...]]
 *  - each comment has user.login, html_url, body, created_at (url is the API URL)
 */
export function makeGitHub({ viewer = 'alice', repos = {} } = {}) {
  let nextId = 1000
  const gh = {
    viewer, repos, issues: new Map(), calls: [], writeModes: [], fail: {}, writes: 0,
    repoReads: 0, issueReads: 0, onRepoRead: null, onIssueRead: null, onCommentsRead: null,
    addRepo(slug, settings = {}) { gh.repos[slug] = { full_name: slug, permissions: { pull: true, push: true, admin: false }, archived: false, has_issues: true, ...settings } },
    setRepo(slug, settings = {}) { Object.assign(gh.repos[slug], settings) },
    addIssue(ref, { body = '原单正文：不得修改。', comments = [], locked = false, title = '测试工单' } = {}) {
      gh.issues.set(ref.key, { body, locked, title, number: ref.number, url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`, comments: [] })
      for (const comment of comments) gh.addComment(ref.key, comment)
      return gh.issues.get(ref.key)
    },
    addComment(key, { author = 'bob', body, createdAt = '2026-12-25T08:00:00Z' }) {
      const issue = gh.issues.get(key)
      if (!issue) throw new Error('missing fake issue ' + key)
      const id = nextId++
      const slug = key.slice(key.indexOf('/') + 1).replace(/#\d+$/, '')
      const number = Number(key.slice(key.lastIndexOf('#') + 1))
      const comment = { id, author, body, createdAt, url: `https://github.com/${slug}/issues/${number}#issuecomment-${id}` }
      issue.comments.push(comment)
      return clone(comment)
    },
    commentBody(key, id) { return gh.issues.get(key).comments.find(c => c.id === id)?.body },
    setCommentBody(key, id, body) { gh.issues.get(key).comments.find(c => c.id === id).body = body },
    restComment(comment) {
      const id = Number(comment.url.match(/#issuecomment-(\d+)$/)[1])
      const slug = comment.url.match(/github\.com\/([^/]+\/[^/]+)\//)[1]
      return {
        id, url: `https://api.github.com/repos/${slug}/issues/comments/${id}`, html_url: comment.url,
        user: comment.author ? { login: comment.author } : null, body: comment.body,
        created_at: comment.createdAt, updated_at: comment.createdAt,
      }
    },
    async exec(cmd, args = []) {
      if (cmd !== 'gh') { const error = new Error('no git helper'); error.code = 1; throw error }
      const call = { args: [...args], at: gh.calls.length }
      gh.calls.push(call)
      if (args[0] === 'api') {
        if (args.includes('user')) {
          if (gh.fail.viewer > 0) { gh.fail.viewer -= 1; throw Object.assign(new Error('viewer unavailable'), { code: 1 }) }
          return { stdout: gh.viewer + '\n' }
        }
        const endpoint = String(args.find(value => value.startsWith('repos/')) ?? '')
        const parts = endpoint.slice(6).split('/')
        const slug = parts.slice(0, 2).join('/')
        const tail = parts.slice(2).join('/')
        const configured = gh.repos[slug]
        if (!configured) throw Object.assign(new Error('repo missing'), { code: 1 })
        if (tail === '') {
          if (gh.fail.repo > 0) { gh.fail.repo -= 1; throw Object.assign(new Error('repo unavailable'), { code: 1 }) }
          const [owner, repo] = slug.split('/')
          const response = JSON.stringify({ full_name: configured.full_name ?? slug, archived: configured.archived, has_issues: configured.has_issues, permissions: configured.permissions, owner: { login: owner }, name: repo })
          gh.repoReads += 1
          if (typeof gh.onRepoRead === 'function') await gh.onRepoRead(gh.repoReads)
          return { stdout: response }
        }
        const match = /^issues\/(\d+)(\/comments)?(?:\?.*)?$/.exec(tail)
        if (!match) throw Object.assign(new Error('unexpected api endpoint: ' + endpoint), { code: 1 })
        const number = Number(match[1])
        const key = `github.com/${slug}#${number}`
        const issue = gh.issues.get(key)
        if (!issue) throw Object.assign(new Error('issue missing'), { code: 1 })
        if (gh.fail.issueApi > 0) { gh.fail.issueApi -= 1; throw Object.assign(new Error('issue api unavailable'), { code: 1 }) }
        if (match[2]) {
          if (gh.fail.comments > 0) { gh.fail.comments -= 1; throw Object.assign(new Error('comments unavailable'), { code: 1 }) }
          const query = tail.includes('?') ? new URLSearchParams(tail.slice(tail.indexOf('?') + 1)) : new URLSearchParams()
          const perPage = Number(query.get('per_page') ?? '30') || 30
          const all = issue.comments.map(gh.restComment)
          const pages = []
          for (let offset = 0; offset < all.length; offset += perPage) pages.push(all.slice(offset, offset + perPage))
          if (pages.length === 0) pages.push([])
          const returned = gh.truncateComments === true ? [pages[0]] : pages
          gh.commentsReads = (gh.commentsReads ?? 0) + 1
          if (typeof gh.onCommentsRead === 'function') await gh.onCommentsRead(gh.commentsReads)
          return { stdout: JSON.stringify(returned) }
        }
        const response = JSON.stringify({ number, url: `https://api.github.com/repos/${slug}/issues/${number}`, html_url: issue.url, state: 'open', title: issue.title, locked: issue.locked, body: issue.body, comments: issue.comments.length })
        gh.issueReads += 1
        if (typeof gh.onIssueRead === 'function') await gh.onIssueRead(gh.issueReads, key)
        return { stdout: response }
      }
      if (args[0] === 'issue' && args[1] === 'comment') {
        const number = Number(args[2])
        const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\.com\//, '')
        const key = `github.com/${slug}#${number}`
        const file = args[args.indexOf('--body-file') + 1]
        const body = fs.readFileSync(file, 'utf8')
        const mode = gh.writeModes.shift()
        call.comment = { key, body, mode: mode ?? 'normal' }
        gh.writes += 1
        if (mode === 'throw-before-add') throw Object.assign(new Error('connection reset'), { code: 1 })
        const comment = gh.addComment(key, { author: gh.viewer, body })
        if (mode === 'throw-after-add') throw Object.assign(new Error('timeout after write'), { code: 1 })
        if (mode === 'no-url-after-add') return { stdout: '' }
        if (mode === 'after-add-read-fail') { gh.fail.issueApi = (gh.fail.issueApi ?? 0) + 1; return { stdout: comment.url + '\n' } }
        return { stdout: comment.url + '\n' }
      }
      throw new Error('unexpected fake gh args: ' + args.join(' '))
    },
  }
  return gh
}

export function makeScene({ spaceOverrides = {}, extraRefs = [], viewer = 'alice' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-work-record-test-'))
  const workspacePath = path.join(root, 'bound-workspace')
  const worktreePath = path.join(root, 'exec-worktree')
  fs.mkdirSync(workspacePath, { recursive: true })
  fs.mkdirSync(worktreePath, { recursive: true })
  const gh = makeGitHub({ viewer })
  gh.addRepo('acme/example')
  gh.addIssue(REF, { comments: [{ author: 'alice', body: '人工备注：同账号手写。' }, { author: 'bob', body: '外部讨论。' }] })
  gh.addIssue(REF2)
  const binding = {
    workspaceId: 'ws-1', workspaceTitle: 'example', workspacePath, repoName: 'example', displayName: 'example',
    remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
    account: { status: 'verified', login: viewer, host: 'github.com' },
    owner: { id: 'owner-1', displayName: '仓库负责人', sessionId: 'owner-1' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
  }
  const spaces = [{ id: 'space-1', name: '演示空间', managerSessionId: 'main-1', lifecycle: { state: 'active', since: '2026-12-25T00:00:00Z', reason: null }, multiRepoMode: false, repo: binding, ...spaceOverrides }]
  const startIntent = { requested: true, requestedAt: '2026-12-25T00:00:00Z', sessionId: 'main-1', model: null }
  const intakes = [
    { spaceId: 'space-1', repoKey: REPO, host: 'github.com', owner: 'acme', repo: 'example', number: 1, issueKey: REF.key, mainSessionId: 'main-1', startIntent: clone(startIntent), queue: null },
    { spaceId: 'space-1', repoKey: REPO, host: 'github.com', owner: 'acme', repo: 'example', number: 2, issueKey: REF2.key, mainSessionId: 'main-1', startIntent: clone(startIntent), queue: null },
    ...extraRefs,
  ]
  const baseExecution = number => ({
    id: 'exec-' + number, spaceId: 'space-1', repoKey: REPO, host: 'github.com', owner: 'acme', repo: 'example', number, issueKey: `${REPO}#${number}`,
    sessionId: 'exec-' + number, originalSessionId: 'exec-' + number, status: 'active', manualGate: null, autoResendBlocked: false,
    worktreePath, branch: 'issue/' + number, seats: [{ id: 'seat-' + number, status: 'held' }],
    sessions: [{ sessionId: 'exec-' + number, replaces: null }],
  })
  const executions = new Map([[REF.key, baseExecution(1)], [REF2.key, baseExecution(2)]])
  const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: workspacePath, sessionIds: ['main-1', 'owner-1'] } : undefined } }
  const workStore = openWorkRecordStore(path.join(root, 'work-records.json'))
  const listSpaces = () => clone(spaces)
  const intakeStore = {
    getTakeover(ref) { const found = intakes.find(item => item.repoKey === ref.repoKey && item.number === ref.number); return found ? clone(found) : undefined },
    listTakeovers() { return clone(intakes) },
  }
  const executionStore = {
    getByIssue(repoKey, number) { const found = executions.get(`${repoKey}#${number}`); return found ? clone(found) : undefined },
    getBySession(sessionId) { for (const record of executions.values()) if (record.sessionId === sessionId) return clone(record); return undefined },
  }
  const reviews = []
  const adjudications = []
  const joint = { agreements: [], evidence: [] }
  const reviewStore = {
    list() { return clone(reviews) },
    getById(id) { const found = reviews.find(item => item.id === id); return found ? clone(found) : undefined },
  }
  const adjudicateStore = {
    list() { return clone(adjudications) },
    getById(id) { const found = adjudications.find(item => item.id === id); return found ? clone(found) : undefined },
  }
  const jointSource = {
    listAgreements() { return clone(joint.agreements) },
    listEvidence({ agreementId }) { return clone(joint.evidence.filter(item => !agreementId || item.agreementId === agreementId)) },
  }
  const agent = (id = 'exec-1', cwd = undefined) => ({
    session: { id, header: { cwd: cwd ?? (id === 'main-1' || id === 'owner-1' ? workspacePath : worktreePath) } },
  })
  const deps = { listSpaces, workspaceRegistry, intakeStore, executionStore, reviewStore, adjudicateStore, jointSource, workStore, exec: gh.exec, env: { PATH: process.env.PATH }, ghPath: 'gh', workspacePath, worktreePath }
  return { root, workspacePath, worktreePath, gh, spaces, intakes, executions, reviews, adjudications, joint, reviewStore, adjudicateStore, jointSource, workStore, deps, agent, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

export const TITLE = '里程碑：写回边界与读回证据'
export function inputFor(ref = REF, overrides = {}) {
  return {
    reference: ref.key,
    title: TITLE,
    summary: '实现执行者阶段成果的脱敏评论与回执核对，未确认回执保留待核实。',
    tradeoffs: ['不按评论前缀判断自动记录，改按真实评论地址、正文与作者三项核对。'],
    version: { branch: 'issue/201-h184-201', commit: 'a'.repeat(40) },
    verification: [{ command: 'node --test tests/work-record/service.test.mjs', exitCode: 0, passed: true, result: '全部通过' }],
    evidence: [{ label: '测试日志', url: 'https://github.com/acme/example/actions/runs/42' }],
    ...overrides,
  }
}

export async function submit(deps, input, agent) {
  return executeRecordWork({ ...deps, input: undefined, ...input, reference: input.reference, agent })
}
export async function read(deps, agent, reference = REF.key) {
  return readWorkRecords({ ...deps, agent: agent ?? { session: { id: 'main-1', header: { cwd: deps.workspacePath } } }, reference })
}
export async function submitReceipt(deps, options, agent) {
  return recordActionReceipt({ ...deps, ...options, agent })
}
/** Re-shape the default single-repo scene into a multi-repo space with a separate coordination workspace. */
export function enableMultiRepo(scene) {
  const homePath = path.join(scene.root, 'home-workspace')
  fs.mkdirSync(homePath, { recursive: true })
  const space = scene.spaces[0]
  const business = space.repo
  const coordinationRepo = {
    ...business, workspaceId: 'ws-home', workspacePath: homePath, repoName: 'home', displayName: 'home',
    remote: { name: 'origin', url: 'https://github.com/acme/home.git', host: 'github.com', owner: 'acme', repo: 'home' },
  }
  space.multiRepoMode = true
  space.coordinationRepo = coordinationRepo
  space.businessRepos = [business]
  delete space.repo
  const registry = scene.deps.workspaceRegistry
  const previousGet = registry.get
  registry.get = id => id === 'ws-home'
    ? { id: 'ws-home', title: 'home', path: homePath, sessionIds: ['main-1'] }
    : previousGet(id)
  scene.homePath = homePath
  return homePath
}
export async function submitAnomaly(deps, options) {
  return recordVerifiedAnomaly({ ...deps, ...options })
}
export { executeRecordWork, readWorkRecords, recoverWorkRecords, recoverWorkRecordsAutomatically, recordActionReceipt, recordVerifiedAnomaly }
