import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'

export function boundSpace(workspacePath = '/repo/service-alpha') {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-alpha',
      workspacePath,
      repoName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'service-alpha 仓库负责人', sessionId: null },
    },
  }
}

export function registryOf(space, sessionIds = ['session-main-1']) {
  const repo = space.repo
  return {
    get: id => id === repo.workspaceId ? { id, path: repo.workspacePath, title: 'workspace', sessionIds: [...sessionIds] } : undefined,
    list: () => [{ id: repo.workspaceId, path: repo.workspacePath, title: 'workspace', sessionIds: [...sessionIds] }],
  }
}

export function fakeAgent(text, { id = 'session-main-1', cwd = '/repo/service-alpha' } = {}) {
  return {
    session: {
      id,
      header: { id, cwd },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      ],
    },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo' }) },
  }
}

export function issueFor(ref, overrides = {}) {
  return {
    number: ref.number,
    title: '工单 ' + ref.number,
    body: '## 要构建什么\n基础正文。',
    bodyExcerpt: '## 要构建什么\n基础正文。',
    bodyTruncated: false,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    author: 'ghost233',
    updatedAt: '2026-12-21T10:00:00Z',
    closedAt: null,
    subIssues: [],
    parent: null,
    related: { explicit: [], plain: [] },
    blockedBy: [],
    ...overrides,
  }
}

export function setup(workspacePath = '/repo/service-alpha') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-101-replan-'))
  const file = path.join(root, 'intakes.json')
  const space = boundSpace(workspacePath)
  return { root, file, space, intakeStore: openIntakeStore(file), listSpaces: () => [space], workspaceRegistry: registryOf(space) }
}

export function reader(issues) {
  return async ({ ref }) => {
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }
}

export function refsOf(...numbers) {
  return Object.fromEntries(numbers.map(number => [number, parseIssueReference('acme-org/service-alpha#' + number)]))
}
