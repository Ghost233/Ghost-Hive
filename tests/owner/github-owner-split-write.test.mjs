import test from 'node:test'
import assert from 'node:assert/strict'
import { parseIssueReference, readGitHubSubIssuesPage, createGitHubSubIssue } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const REF = parseIssueReference('acme-org/service-alpha#100')

test('native sub-issue timeline reader requests and returns the actor behind each relation event', async () => {
  const calls = []
  const exec = async (_file, args) => {
    if (args.includes('config')) return { code: 1, stdout: '' }
    const query = args.find(value => value.startsWith('query='))
    calls.push(query)
    return { code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 100, updatedAt: '2026-12-25T12:05:00Z',
      subIssues: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ number: 401, title: 'child', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/401', createdAt: '2026-12-25T12:05:00Z' }] },
      timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
        { __typename: 'SubIssueAddedEvent', createdAt: '2026-12-25T12:05:00Z', actor: { login: 'alice' }, subIssue: { number: 401, url: 'https://github.com/acme-org/service-alpha/issues/401' } },
      ] } } } } }) }
  }
  const page = await readGitHubSubIssuesPage({ exec, repoPath: '/repo', ref: REF, first: 20, env: {}, ghPath: 'gh' })
  assert.equal(page.items.length, 1)
  assert.equal(page.relationEvents[0].actorLogin, 'alice')
  assert.match(calls[0], /on SubIssueAddedEvent\{createdAt actor\{login\} subIssue/)
  assert.match(calls[0], /on SubIssueRemovedEvent\{createdAt actor\{login\} subIssue/)
})

test('formal child creation and native linking use only the injected GitHub stub and never edit the parent body', async () => {
  const calls = []
  const exec = async (_file, args) => {
    calls.push(args)
    if (args.includes('config')) return { code: 1, stdout: '' }
    if (args[0] === 'issue' && args[1] === 'create') return { code: 0, stdout: 'https://github.com/acme-org/service-alpha/issues/777\n' }
    const query = args.find(value => value.startsWith('query='))
    if (query?.includes('parent:issue')) return { code: 0, stdout: JSON.stringify({ data: { repository: { parent: { id: 'I_parent_100' }, child: { id: 'I_child_777' } } } }) }
    if (query?.includes('addSubIssue')) return { code: 0, stdout: JSON.stringify({ data: { addSubIssue: { issue: { number: 100, subIssues: { totalCount: 2 } } } } }) }
    throw new Error('unexpected gh args ' + JSON.stringify(args))
  }
  const created = await createGitHubSubIssue({ exec, repoPath: '/repo', parentRef: REF, title: '拆分 A', body: '在原范围内实现 A', env: {}, ghPath: 'gh' })
  assert.equal(created.ref.key, 'github.com/acme-org/service-alpha#777')
  assert.equal(created.linked, true)
  assert.equal(created.parentKey, REF.key)
  const createCall = calls.find(args => args[0] === 'issue' && args[1] === 'create')
  assert.deepEqual(createCall.slice(0, 6), ['issue', 'create', '--repo', 'github.com/acme-org/service-alpha', '--title', '拆分 A'])
  assert.ok(createCall.includes('在原范围内实现 A'))
  assert.equal(calls.some(args => args[0] === 'issue' && (args[1] === 'edit' || args[1] === 'update')), false, 'split creation must not edit the parent issue')
  const linkCall = calls.find(args => args.some(value => value.includes('addSubIssue')))
  assert.ok(linkCall.includes('issueId=I_parent_100'))
  assert.ok(linkCall.includes('subIssueId=I_child_777'))
})

test('a failed link reports the already-created child without pretending it joined the authorized scope', async () => {
  const exec = async (_file, args) => {
    if (args.includes('config')) return { code: 1, stdout: '' }
    if (args[0] === 'issue' && args[1] === 'create') return { code: 0, stdout: 'https://github.com/acme-org/service-alpha/issues/778\n' }
    const query = args.find(value => value.startsWith('query='))
    if (query?.includes('parent:issue')) return { code: 0, stdout: JSON.stringify({ data: { repository: { parent: { id: 'I_parent_100' }, child: { id: 'I_child_778' } } } }) }
    throw new Error('link transport failed')
  }
  await assert.rejects(() => createGitHubSubIssue({ exec, repoPath: '/repo', parentRef: REF, title: '拆分 B', body: 'x', env: {}, ghPath: 'gh' }), error => {
    assert.equal(error.code, 'ISSUE_SUBISSUE_LINK_FAILED')
    assert.equal(error.createdIssue.ref.key, 'github.com/acme-org/service-alpha#778')
    assert.match(error.message, /已创建.*关联.*失败/)
    return true
  })
  const wrong = async (_file, args) => {
    if (args.includes('config')) return { code: 1, stdout: '' }
    return { code: 0, stdout: 'https://github.com/other/repo/issues/5\n' }
  }
  await assert.rejects(() => createGitHubSubIssue({ exec: wrong, repoPath: '/repo', parentRef: REF, title: 'x', body: 'y', env: {}, ghPath: 'gh' }), error => error.code === 'ISSUE_CREATE_INVALID')
})