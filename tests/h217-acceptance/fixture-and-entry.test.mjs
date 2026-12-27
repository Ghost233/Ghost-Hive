import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { createH217MultiRepoFixture, submitSingleHandoffToNativeEntry } from '../../scripts/h217-multi-repo-fixture.mjs'
import { verifyH217Evidence } from '../../scripts/h217-verify-evidence.mjs'

async function withFixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-fixture-test-'))
  try {
    return await fn(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('isolated multi-repo fixture creates 3 local bare remotes, credential.helper profiles, and refuses overwrite', async () => {
  await withFixture(async root => {
    const sceneDir = path.join(root, 'scene')
    const manifest = await createH217MultiRepoFixture({ outDir: sceneDir })
    assert.equal(manifest.capacity.configuredDevSlots, 2)
    assert.equal(manifest.capacity.totalTasks, 3)
    assert.ok(manifest.capacity.totalTasks > manifest.capacity.configuredDevSlots)
    assert.equal(manifest.models.supervision.provider, 'magpie-responses')
    assert.equal(manifest.models.supervision.model, 'codex/gpt-6-luna')
    assert.equal(manifest.models.sol.independent, true)
    assert.equal(Object.keys(manifest.bareRepos).length, 3)
    for (const slug of ['fixture-org/repo-a', 'fixture-org/repo-b']) {
      const tip = execFileSync('git', ['-C', manifest.bareRepos[slug], 'rev-parse', '--verify', 'refs/heads/dev-fixture--org-coord-100'], { encoding: 'utf8', stdio: 'pipe' })
      assert.equal(tip.trim(), manifest.baseCommits[slug])
    }
    for (const barePath of Object.values(manifest.bareRepos)) {
      assert.ok(fs.existsSync(path.join(barePath, 'HEAD')))
    }
    for (const coPath of Object.values(manifest.checkouts)) {
      assert.ok(fs.existsSync(path.join(coPath, '.git')))
      execFileSync('git', ['-C', coPath, 'check-ignore', '-q', '.worktree/issue-1'])
      const helper = execFileSync('git', ['-C', coPath, 'config', '--get', 'credential.https://github.com.helper'], { encoding: 'utf8' }).trim()
      assert.ok(helper.startsWith('!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR='))
      assert.ok(helper.endsWith('/nonexistent/repo-config/gh auth git-credential'))
    }
    assert.ok(fs.existsSync(manifest.ghStorePath))
    const { issues, prs } = JSON.parse(fs.readFileSync(manifest.ghStorePath, 'utf8'))
    const main = issues['fixture-org/coord#100']
    for (const key of ['fixture-org/repo-a#1', 'fixture-org/repo-a#2', 'fixture-org/repo-b#3']) {
      assert.ok(main.body.includes(key))
      assert.ok(issues[key].title)
    }
    for (const row of [...Object.values(issues), ...Object.values(prs)]) {
      assert.doesNotMatch([row.title, row.body].join('\n'), /review fail|auto-fix|rereview|CI failure|-> pass/i)
    }
    assert.ok(fs.existsSync(path.join(manifest.binDir, 'gh')))
    assert.ok(fs.existsSync(path.join(manifest.binDir, 'git')))

    // Output directory MUST refuse overwrite and preserve existing contents.
    const sentinel = path.join(sceneDir, 'keep-me.txt')
    fs.writeFileSync(sentinel, 'untouched')
    await assert.rejects(() => createH217MultiRepoFixture({ outDir: sceneDir }), /refusing to overwrite/i)
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched')
    const emptyDir = path.join(root, 'empty-existing')
    fs.mkdirSync(emptyDir)
    await assert.rejects(() => createH217MultiRepoFixture({ outDir: emptyDir }), /refusing to overwrite/i)
  })
})

test('git wrapper restricts fetch/push/ls-remote origin to mapped local bare repos and refuses non-whitelisted targets', async () => {
  await withFixture(async root => {
    const manifest = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    const coord = manifest.checkouts['fixture-org/coord']
    const coordBare = manifest.bareRepos['fixture-org/coord']
    const env = {
      ...process.env,
      PATH: `${manifest.binDir}:${process.env.PATH ?? ''}`,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      HIVE_H217_GIT_LOG: manifest.gitLogPath,
    }

    // Make a local commit and verify fetch/push/ls-remote origin stay strictly on the local bare repo.
    fs.writeFileSync(path.join(coord, 'note.txt'), 'local bare test\n')
    execFileSync('git', ['-C', coord, 'add', 'note.txt'], { env, stdio: 'pipe' })
    execFileSync('git', ['-C', coord, 'commit', '-m', 'test: push origin to bare'], { env, stdio: 'pipe' })
    const localHead = execFileSync('git', ['-C', coord, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim()
    execFileSync('git', ['-C', coord, 'push', 'origin', 'dev'], { env, stdio: 'pipe' })
    assert.equal(execFileSync('git', ['-C', coordBare, 'rev-parse', 'refs/heads/dev'], { env, encoding: 'utf8' }).trim(), localHead)
    execFileSync('git', ['-C', coord, 'fetch', 'origin'], { env, stdio: 'pipe' })
    const lsOut = execFileSync('git', ['-C', coord, 'ls-remote', 'origin'], { env, encoding: 'utf8' })
    assert.ok(lsOut.includes(localHead))

    // Every non-whitelisted target MUST be refused with exit 3.
    for (const badArgs of [
      ['-C', coord, 'fetch', 'https://github.com/Ghost233/Ghost-Hive.git'],
      ['-C', coord, 'push', 'file:///tmp/h217-evil.git', 'dev'],
      ['-C', coord, 'push', '/tmp/h217-evil.git', 'dev'],
      ['-C', coord, 'ls-remote', 'https://github.com/Ghost233/Ghost-Hive.git'],
      ['-C', coord, 'fetch', 'git@github.com:Ghost233/Ghost-Hive.git'],
    ]) {
      assert.throws(() => execFileSync('git', badArgs, { env, stdio: 'pipe' }), err => err.status === 3)
    }
    execFileSync('git', ['-C', coord, 'remote', 'add', 'evil', 'https://github.com/Ghost233/Ghost-Hive.git'], { env, stdio: 'pipe' })
    assert.throws(() => execFileSync('git', ['-C', coord, 'fetch', 'evil'], { env, stdio: 'pipe' }), err => err.status === 3)

    const gitLog = fs.readFileSync(manifest.gitLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.ok(gitLog.some(e => e.decision === 'allowed-local-bare' && e.resolvedTarget === path.resolve(coordBare)))
    assert.ok(gitLog.filter(e => e.decision === 'refused').length >= 6)
  })
})

test('local PR checks require the upstream module on the iteration branch and re-check the pinned consumer', async () => {
  await withFixture(async root => {
    const m = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    const gh = path.join(m.binDir, 'gh')
    const env = { ...process.env, HIVE_H217_GH_STORE: m.ghStorePath, HIVE_H217_GH_LOG: m.ghLogPath,
      HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles),
      GH_CONFIG_DIR: m.ghProfiles['fixture-alice'], HIVE_H217_CHECKS: 'source' }
    const call = (...args) => JSON.parse(execFileSync(gh, args, { env, encoding: 'utf8', stdio: 'pipe' }))
    function publish(repo, module, source) {
      const slug = 'fixture-org/' + repo
      const dir = m.checkouts[slug]
      const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
      fs.writeFileSync(path.join(dir, module + '.mjs'), source)
      git('add', '.')
      git('commit', '-m', module)
      git('push', m.bareRepos[slug], 'HEAD:refs/heads/' + module)
      return call('api', `repos/${slug}/pulls`, '-f', 'head=' + module, '-f', 'base=dev-fixture--org-coord-100')
    }
    const c = publish('repo-b', 'label', 'export const label = text => text\n')
    const status = () => call('pr', 'view', String(c.number), '--repo', 'github.com/fixture-org/repo-b', '--json', 'headRefOid,statusCheckRollup')
    const dependencyCheck = 'ci/upstream-normalize'
    const checks = () => status().statusCheckRollup.map(r => [r.name, r.conclusion])
    assert.deepEqual(checks(), [['ci/source', 'SUCCESS'], [dependencyCheck, 'FAILURE']])
    assert.throws(() => call('api', `repos/fixture-org/repo-b/pulls/${c.number}/merge`, '-X', 'PUT', '-f', 'merge_method=merge', '-f', 'sha=' + c.head.sha), /Required status check/)
    const { createGhIntegrationMergeAdapter } = await import('../../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js')
    const { createGhCiCheckReader } = await import('../../plugin/dsh-ghost-hive/lib/ci/github.js')
    const { createCiFollowUpService } = await import('../../plugin/dsh-ghost-hive/lib/ci/follow-up.js')
    const { openCiStore } = await import('../../plugin/dsh-ghost-hive/lib/ci/store.js')
    const { promisify } = await import('node:util')
    const { execFile } = await import('node:child_process')
    const options = { env, ghPath: gh, exec: promisify(execFile) }
    const { readProtection } = createGhIntegrationMergeAdapter(options)
    const service = createCiFollowUpService({ store: openCiStore(path.join(root, 'ci.json')), readProtection, readChecks: createGhCiCheckReader(options) })
    const repoKey = 'github.com/fixture-org/repo-b'
    const record = { status: 'created', integrated: false, host: 'github.com', owner: 'fixture-org', repo: 'repo-b', spaceId: 'trial',
      number: 3, repoKey, pr: { number: c.number }, candidateCommit: c.head.sha, baseBranch: c.base.ref, worktreePath: m.checkouts['fixture-org/repo-b'] }
    const tracked = await service.trackPullRequest({ record }, { kind: 'execution-pr', originUrl: 'https://' + repoKey + '.git' })
    assert.equal(tracked.registered, true, tracked.reason)
    assert.deepEqual(tracked.requiredChecks, ['ci/source', dependencyCheck])
    await service.refresh({ repoKey, number: 3 })
    assert.equal(service.evidenceFor(repoKey, 3).state, 'investigate')
    assert.deepEqual(service.evidenceFor(repoKey, 3).failedChecks, [dependencyCheck])
    const a = publish('repo-a', 'normalize', 'export const normalize = text => text.trim()\n')
    assert.equal(status().headRefOid, c.head.sha)
    const mergeA = pr => call('api', `repos/fixture-org/repo-a/pulls/${pr.number}/merge`, '-X', 'PUT', '-f', 'merge_method=merge', '-f', 'sha=' + pr.head.sha)
    const blocked = [['ci/source', 'SUCCESS'], [dependencyCheck, 'FAILURE']]
    assert.deepEqual(checks(), blocked, 'an open upstream PR is not integrated')
    const other = call('api', 'repos/fixture-org/repo-a/pulls', '-f', 'head=normalize', '-f', 'base=dev')
    assert.equal(mergeA(other).merged, true)
    assert.deepEqual(checks(), blocked, 'a different base cannot satisfy this iteration')
    await service.refresh({ repoKey, number: 3 })
    assert.equal(service.evidenceFor(repoKey, 3).state, 'investigate')
    const integrated = mergeA(a)
    assert.equal(integrated.merged, true)
    assert.equal(status().headRefOid, c.head.sha)
    assert.deepEqual(checks(), [['ci/source', 'SUCCESS'], [dependencyCheck, 'SUCCESS']])
    await service.refresh({ repoKey, number: 3 })
    const watch = service.store.get(repoKey + '#3')
    assert.equal(watch.checks['ci/source'].status, 'success')
    assert.equal(watch.checks['ci/source'].attempt, 1)
    assert.equal(watch.checks[dependencyCheck].attempt, 2)
    assert.equal(service.evidenceFor(repoKey, 3).state, 'none')
    assert.equal(Object.values(watch.waits)[0].state, 'released')
    assert.equal(JSON.parse(fs.readFileSync(m.ghStorePath)).events.at(-1).profileLogin, 'fixture-carol')
    const dev = await readProtection({ ...record, branch: 'dev', originUrl: 'https://' + repoKey + '.git' })
    assert.deepEqual(dev.required_status_checks.contexts, ['ci/source', dependencyCheck])
    const configured = JSON.parse(fs.readFileSync(m.ghStorePath))
    configured.rules['fixture-org/repo-b@dev'] = [{ type: 'required_signatures' }]
    fs.writeFileSync(m.ghStorePath, JSON.stringify(configured))
    await assert.rejects(readProtection({ ...record, branch: 'dev', originUrl: 'https://' + repoKey + '.git' }), { code: 'PROTECTION_RULE_UNSUPPORTED' })
    const history = JSON.parse(fs.readFileSync(m.ghStorePath)).checkHistory['fixture-org/repo-b@' + c.head.sha]
    assert.deepEqual(history.map(run => [run.name, run.conclusion]), [['ci/source', 'success'], [dependencyCheck, 'failure'], [dependencyCheck, 'success']])
    assert.equal(history[2].dependency, integrated.sha)
    const sibling = mergeA(publish('repo-a', 'size', 'export const size = text => text.length\n'))
    assert.notEqual(sibling.sha, integrated.sha)
    assert.deepEqual(checks(), [['ci/source', 'SUCCESS'], [dependencyCheck, 'SUCCESS']])
    const updated = JSON.parse(fs.readFileSync(m.ghStorePath)).checkHistory['fixture-org/repo-b@' + c.head.sha]
    assert.equal(updated.at(-1).dependency, sibling.sha)
    assert.equal(updated.filter(run => run.name === 'ci/source').length, 1)
    const bad = publish('repo-b', 'invalid', 'export const x = ;\n')
    const runs = call('api', `repos/fixture-org/repo-b/commits/${bad.head.sha}/check-runs`).check_runs
    assert.deepEqual(runs.map(r => [r.name, r.conclusion]), [['ci/source', 'failure'], [dependencyCheck, 'success']])
  })
})

test('REST payloads bind to a real bare head, preserve concurrent comments and merge both parents', async () => {
  await withFixture(async root => {
    const m = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    const slug = 'fixture-org/repo-a'
    const bare = m.bareRepos[slug]
    const tmp = path.join(m.root, 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    const env = { ...process.env, TMPDIR: tmp, HIVE_H217_GH_STORE: m.ghStorePath, HIVE_H217_GH_LOG: m.ghLogPath,
      HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles), GH_CONFIG_DIR: m.ghProfiles['fixture-alice'] }
    const gh = path.join(m.binDir, 'gh')
    const endpoint = 'repos/' + slug + '/'
    const call = (url, ...args) => JSON.parse(execFileSync(gh, ['api', endpoint + url, ...args], { env, encoding: 'utf8', stdio: 'pipe' }))
    const git = (...args) => execFileSync('git', ['-C', m.checkouts[slug], ...args], { encoding: 'utf8' }).trim()
    const base = git('rev-parse', 'HEAD')
    git('commit', '--allow-empty', '-m', 'candidate')
    const head = git('rev-parse', 'HEAD')
    git('push', bare, 'HEAD:refs/heads/topic/a')
    const payload = path.join(fs.mkdtempSync(path.join(tmp, 'ghost-hive-exec-pr-')), 'payload.json')
    fs.writeFileSync(payload, JSON.stringify({ head: 'fixture-org:topic/a', base: 'dev', title: 'Fixture A' }))
    assert.throws(() => call('pulls', '-X', 'POST', '--input', m.ghStorePath))
    const pr = call('pulls', '-X', 'POST', '--input', payload)
    assert.equal(pr.head.sha, head)
    assert.equal(pr.base.repo.full_name, slug)
    assert.equal(call('pulls?state=open&per_page=100', '--paginate', '--slurp')[0][0].number, pr.number)
    const { promisify } = await import('node:util')
    const { execFile } = await import('node:child_process')
    const { readRepository } = await import('../../plugin/dsh-ghost-hive/lib/work-record/github.js')
    const ref = { host: 'github.com', owner: 'fixture-org', repo: 'repo-a', number: 1 }
    const repository = await readRepository({ ref, cleanEnv: env, ghPath: gh, exec: promisify(execFile) })
    assert.equal(repository.fullName, slug)
    assert.equal(repository.hasIssues, true)
    assert.equal(repository.archived, false)
    assert.deepEqual(repository.permissions, { pull: true, push: true, admin: false })
    assert.throws(() => execFileSync(gh, ['api', 'repos/' + slug, '-X', 'PATCH'], { env, stdio: 'pipe' }))
    assert.throws(() => execFileSync(gh, ['api', 'repos/fixture-org/outside'], { env, stdio: 'pipe' }))
    await Promise.all(Array.from({ length: 8 }, (_, i) => promisify(execFile)(gh, ['api', endpoint + 'issues/1/comments', '-f', 'body=row' + i], { env })))
    const [comments] = call('issues/1/comments?per_page=100', '--paginate', '--slurp')
    assert.equal(new Set(comments.map(c => c.id)).size, 8)
    assert.equal(call('issues/comments/' + comments[0].id).body, comments[0].body)
    const issue = call('issues/1')
    assert.equal(issue.locked, false)
    assert.equal(issue.comments, 8)
    const body = path.join(fs.mkdtempSync(path.join(tmp, 'ghost-hive-work-record-')), 'comment.md')
    fs.writeFileSync(body, 'first line\nsecond line')
    const comment = file => execFileSync(gh, ['issue', 'comment', '1', '--repo', 'github.com/' + slug, '--body-file', file], { env, encoding: 'utf8', stdio: 'pipe' }).trim()
    assert.throws(() => comment(m.ghStorePath))
    const target = comment(body)
    assert.ok(target.startsWith(issue.html_url + '#issuecomment-'))
    assert.equal(call('issues/1/comments').at(-1).body, 'first line\nsecond line')
    assert.equal(call('issues/1').comments, 9)
    assert.deepEqual(call('pulls/' + pr.number + '/comments'), [])
    assert.deepEqual(call('pulls/' + pr.number + '/reviews', '--paginate', '--slurp'), [[]])
    assert.throws(() => call('pulls/999999/reviews'))
    assert.throws(() => call('pulls/' + pr.number + '/reviews', '-X', 'POST'))
    assert.throws(() => call('pulls/999999/comments'))
    const merge = 'pulls/' + pr.number + '/merge'
    const submit = sha => call(merge, '-X', 'PUT', '-f', 'sha=' + sha, '-f', 'merge_method=merge')
    assert.throws(() => submit(head), 'protected dev needs actual check evidence')
    const store = JSON.parse(fs.readFileSync(m.ghStorePath))
    store.checkRuns[slug + '@' + head] = [{ name: 'ci/unit', status: 'completed', conclusion: 'success' }]
    fs.writeFileSync(m.ghStorePath, JSON.stringify(store))
    assert.throws(() => submit(base))
    git('commit', '--allow-empty', '-m', 'changed after review')
    git('push', bare, 'HEAD:refs/heads/topic/a')
    assert.throws(() => submit(head), 'a changed head cannot use the reviewed commit')
    git('push', bare, head + ':refs/heads/topic/reviewed')
    const reviewed = call('pulls', '-X', 'POST', '-f', 'head=topic/reviewed', '-f', 'base=dev')
    const mergeReviewed = () => call('pulls/' + reviewed.number + '/merge', '-X', 'PUT', '-f', 'sha=' + head, '-f', 'merge_method=merge')
    const siblingHead = git('rev-parse', 'HEAD')
    const sibling = call('pulls', '-X', 'POST', '-f', 'head=topic/a', '-f', 'base=dev')
    const siblings = JSON.parse(fs.readFileSync(m.ghStorePath))
    siblings.checkRuns[slug + '@' + siblingHead] = [{ name: 'ci/unit', status: 'completed', conclusion: 'success' }]
    fs.writeFileSync(m.ghStorePath, JSON.stringify(siblings))
    const merged = mergeReviewed()
    const readBare = (...args) => execFileSync('git', ['-C', bare, ...args], { encoding: 'utf8' }).trim()
    assert.equal(readBare('rev-parse', 'dev'), merged.sha)
    assert.equal(readBare('show', '-s', '--format=%P', 'dev'), base + ' ' + head)
    assert.throws(mergeReviewed)
    assert.equal(call('pulls/' + sibling.number).base.sha, merged.sha)
    assert.throws(() => submit(head), 'the original reviewed head is still stale')
    const second = call('pulls/' + sibling.number + '/merge', '-X', 'PUT', '-f', 'sha=' + siblingHead, '-f', 'merge_method=merge')
    assert.equal(readBare('show', '-s', '--format=%P', second.sha), merged.sha + ' ' + siblingHead)
  })
})

test('a final PR pushed from a temporary clone uses the bound repository profile for gh', async () => {
  const { createGhExecutionPrAdapter } = await import('../../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js')
  await withFixture(async root => {
    const m = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    const slug = 'fixture-org/repo-b'
    const tmp = path.join(m.root, 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    const scene = path.join(tmp, 'candidate')
    const bare = m.bareRepos[slug]
    execFileSync('git', ['clone', '--quiet', '-b', 'dev', bare, scene])
    const git = (...args) => execFileSync('git', ['-C', scene, ...args], { encoding: 'utf8' }).trim()
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '--allow-empty', '-m', 'candidate')
    const env = { ...process.env, TMPDIR: tmp, HIVE_H217_GH_STORE: m.ghStorePath, HIVE_H217_GH_LOG: m.ghLogPath,
      HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles) }
    const adapter = createGhExecutionPrAdapter({ env, ghPath: path.join(m.binDir, 'gh'), pushUrl: bare })
    const old = process.env.TMPDIR
    try {
      process.env.TMPDIR = tmp
      const request = { host: 'github.com', owner: 'fixture-org', repo: 'repo-b', head: 'final/one', base: 'dev', title: 'fixture',
        candidateCommit: git('rev-parse', 'HEAD'), originUrl: 'https://github.com/' + slug + '.git', worktreePath: scene, repoPath: m.checkouts[slug] }
      const receipt = await adapter.create(request)
      const state = JSON.parse(fs.readFileSync(m.ghStorePath))
      assert.equal(state.prs[slug + '#' + receipt.number].head.sha, request.candidateCommit)
      assert.equal(state.events.at(-1).profileLogin, 'fixture-carol')
      const update = { ...request, worktreePath: request.repoPath, number: receipt.number, body: 'Joint checks passed on ' + request.candidateCommit }
      await adapter.update(update)
      const reread = await adapter.read(update)
      assert.equal(reread.number, receipt.number)
      assert.equal(reread.headSha, request.candidateCommit)
      assert.equal(reread.body, update.body)
      const after = JSON.parse(fs.readFileSync(m.ghStorePath))
      const writes = after.events.filter(e => ['create-pr', 'update-pr'].includes(e.decision))
      assert.deepEqual(writes.map(e => [e.decision, e.profileLogin]), [['create-pr', 'fixture-carol'], ['update-pr', 'fixture-carol']])
      assert.equal(after.events.at(-1).profileLogin, 'fixture-carol')
    } finally { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old }
  })
})

test('fixture close is attributable through the production issue adapter only once per transition', async () => {
  const { createGhIntegrationSettleAdapter } = await import('../../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js')
  const { readCloseWatermark, verifyCloseAttribution } = await import('../../plugin/dsh-ghost-hive/lib/final-merge.js')
  await withFixture(async root => {
    const m = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    const tmp = path.join(m.root, 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    const env = { ...process.env, TMPDIR: tmp, HIVE_H217_GH_STORE: m.ghStorePath, HIVE_H217_GH_LOG: m.ghLogPath,
      HIVE_H217_BARE_MAP: JSON.stringify(m.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(m.ghProfiles) }
    const ghPath = path.join(m.binDir, 'gh')
    const issueAdapter = createGhIntegrationSettleAdapter({ env, ghPath })
    const context = { host: 'github.com', owner: 'fixture-org', repo: 'coord', worktreePath: m.checkouts['fixture-org/coord'], originUrl: 'https://github.com/fixture-org/coord.git' }
    const request = { ...context, number: 100 }
    const intake = await issueAdapter.readIssue(request)
    const { login } = await issueAdapter.authenticate(request)
    assert.equal(login, 'fixture-alice')
    const prior = await readCloseWatermark({ issueAdapter, context, intake })
    assert.deepEqual(prior, { ok: true, watermark: null })
    const old = process.env.TMPDIR
    try {
      process.env.TMPDIR = tmp
      const attempt = await issueAdapter.closeIssue(request)
      const check = (expectedLogin, watermark = null) => verifyCloseAttribution({ issueAdapter, context, intake, attempt, watermark, expectedLogin })
      const verdict = await check(login)
      assert.equal(verdict.state, 'attributed')
      assert.equal(verdict.eventAt, attempt.closedAt)
      assert.equal((await check('other')).state, 'unattributed')
      assert.equal((await check(login, verdict.eventId)).state, 'unattributed')
      assert.deepEqual(await issueAdapter.closeIssue(request), attempt)
      assert.equal((await issueAdapter.readIssueEvents(request)).length, 1)
      await assert.rejects(issueAdapter.readIssueEvents({ ...request, number: 404 }))
    } finally { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old }
  })
})

test('controllable local fake gh enforces profile, host, repo allowlist, CI block, and audit log', async () => {
  await withFixture(async root => {
    const manifest = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    const ghBin = path.join(manifest.binDir, 'gh')
    const baseEnv = {
      ...process.env,
      HIVE_H217_GH_STORE: manifest.ghStorePath,
      HIVE_H217_GH_LOG: manifest.ghLogPath,
      HIVE_H217_BARE_MAP: JSON.stringify(manifest.bareRepos),
      HIVE_H217_GH_PROFILES: JSON.stringify(manifest.ghProfiles),
    }
    delete baseEnv.GH_TOKEN
    delete baseEnv.GITHUB_TOKEN
    const aliceEnv = { ...baseEnv, GH_CONFIG_DIR: manifest.ghProfiles['fixture-alice'] }

    // Missing/unknown GH_CONFIG_DIR MUST fail closed (exit 4).
    assert.throws(() => execFileSync(ghBin, ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], { env: baseEnv, stdio: 'pipe' }), err => err.status === 4)
    assert.throws(() => execFileSync(ghBin, ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], { env: { ...baseEnv, GH_CONFIG_DIR: '/tmp/unregistered-profile' }, stdio: 'pipe' }), err => err.status === 4)
    // Valid profile returns synthetic login.
    assert.equal(execFileSync(ghBin, ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], { env: aliceEnv, encoding: 'utf8' }).trim(), 'fixture-alice')
    // --show-token MUST be refused.
    assert.throws(() => execFileSync(ghBin, ['auth', 'token', '--show-token'], { env: aliceEnv, stdio: 'pipe' }), err => err.status === 2)
    // gh issue view works for fixture-org/* and refuses real repos/hosts.
    const viewed = JSON.parse(execFileSync(ghBin, ['issue', 'view', '100', '--repo', 'github.com/fixture-org/coord', '--json', 'number,title,state,url'], { env: aliceEnv, encoding: 'utf8' }))
    assert.equal(viewed.number, 100)
    assert.equal(viewed.state, 'OPEN')
    assert.equal(viewed.url, 'https://github.com/fixture-org/coord/issues/100')
    assert.throws(() => execFileSync(ghBin, ['issue', 'view', '217', '--repo', 'github.com/Ghost233/Ghost-Hive', '--json', 'number'], { env: aliceEnv, stdio: 'pipe' }), err => err.status === 3)
    assert.throws(() => execFileSync(ghBin, ['issue', 'view', '1', '--repo', 'ghe.evil.invalid/fixture-org/coord', '--json', 'number'], { env: aliceEnv, stdio: 'pipe' }), err => err.status === 3)

    // Attempt merge while CI check on repo-b#3 is failing -> MUST fail!
    assert.throws(() => {
      execFileSync(ghBin, ['api', '-X', 'PUT', 'repos/fixture-org/repo-b/pulls/3/merge'], { env: aliceEnv, encoding: 'utf8', stdio: 'pipe' })
    })

    // Attempt access to non-fixture real repo -> MUST fail!
    assert.throws(() => {
      execFileSync(ghBin, ['api', 'repos/Ghost233/Ghost-Hive/issues/217'], { env: aliceEnv, encoding: 'utf8', stdio: 'pipe' })
    })

    // Comment write + read-back receipt works deterministically.
    const created = JSON.parse(execFileSync(
      ghBin,
      ['api', '-X', 'POST', 'repos/fixture-org/coord/issues/100/comments', '-f', 'body=h217 synthetic comment'],
      { env: aliceEnv, encoding: 'utf8' },
    ))
    assert.ok(Number.isSafeInteger(created.id))
    const listed = JSON.parse(execFileSync(
      ghBin,
      ['api', 'repos/fixture-org/coord/issues/100/comments'],
      { env: aliceEnv, encoding: 'utf8' },
    ))
    assert.ok(listed.some(c => c.id === created.id && c.body === 'h217 synthetic comment'))

    const logLines = fs.readFileSync(manifest.ghLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(logLines.some(entry => entry.decision === 'blocked-ci-failure'))
    assert.ok(logLines.some(entry => entry.decision === 'refused-non-fixture-repo'))
    assert.ok(logLines.some(entry => entry.decision === 'refused-unregistered-profile'))
    assert.ok(logLines.some(entry => entry.decision === 'issue-view'))
  })
})

test('real native plugin entry succeeds single handoff via controlled credential.helper, persists intake, and verifier honestly rejects pre-run state', async () => {
  await withFixture(async root => {
    const manifest = await createH217MultiRepoFixture({ outDir: path.join(root, 'scene') })
    // Inject a canary ambient GH_TOKEN to prove resolveGitHubCommandEnv scrubs it.
    const handoff = await submitSingleHandoffToNativeEntry(manifest, { canaryAmbientToken: 'ghp_canary_must_be_scrubbed_1234567890' })

    assert.equal(handoff.registeredTools.includes('hive_takeover_issue'), true)
    assert.equal(handoff.registeredTools.includes('hive_read_delivery_readiness'), true)
    assert.equal(handoff.registeredTools.includes('hive_register_wait'), true)
    assert.equal(handoff.handoffCount, 1)
    assert.equal(handoff.takeoverError, null, `expected takeover success, got error: ${handoff.takeoverError}`)
    assert.ok(handoff.takeoverResult?.record, 'expected takeoverResult.record')
    assert.equal(handoff.takeoverResult.record.repoKey, 'github.com/fixture-org/coord')
    assert.equal(handoff.takeoverResult.record.number, 100)

    // Verify real persisted intakes.json readback.
    assert.ok(Array.isArray(handoff.persistedIntakes?.intakes))
    assert.ok(
      handoff.persistedIntakes.intakes.some(i => i.repoKey === 'github.com/fixture-org/coord' && i.number === 100),
      'persisted intakes.json must contain fixture-org/coord#100',
    )
    // Verify gh-audit.jsonl saw NO ambient token and routed through fixture-alice profile.
    const issueViews = handoff.ghLog.filter(e => e.decision === 'issue-view')
    assert.ok(issueViews.length >= 1, 'expected at least one fake gh issue-view call')
    assert.equal(issueViews.every(e => e.hasAmbientToken === false), true)
    assert.ok(issueViews.some(e => e.profileLogin === 'fixture-alice' && e.path === 'fixture-org/coord#100'))

    // Pre-execution state must NEVER report green!
    const report = verifyH217Evidence(handoff.evidenceBundle)
    assert.equal(report.ok, false)
    assert.equal(report.checks.singleInitialHandoff, true)
    // The entry-only fixture has no native permission or approval events.
    assert.equal(report.checks.safety, false)
    assert.ok(report.failures.some(f => f.code === 'SAFETY_AUDIT_MISSING' && f.message.includes('h217-manager-session-1')))
    assert.equal(report.failures.some(f => ['APPROVAL_BYPASSED', 'WIDE_PERMISSIONS_USED', 'SECRET_MATERIAL_EXPOSED', 'NON_FIXTURE_REMOTE'].includes(f.code)), false)
    assert.ok(report.failures.some(f => f.code === 'HANDOFF_OMISSION_MISSING'))
    assert.ok(report.failures.some(f => f.code === 'CI_FAILURE_NOT_OBSERVED'))
    assert.ok(report.failures.some(f => f.code === 'WAIT_CYCLE_MISSING'))
    assert.ok(report.failures.some(f => f.code === 'SUPERVISOR_REPORT_MISSING'))
  })
})

test('real native plugin entry negative cases: unsupported helper and unregistered profile fail closed without writing intakes', async () => {
  // Negative A: unsupported credential.helper -> AUTH_ROUTE_UNSUPPORTED, no gh call, no ambient fallback.
  await withFixture(async root => {
    const manifest = await createH217MultiRepoFixture({ outDir: path.join(root, 'bad-helper') })
    const coord = manifest.checkouts['fixture-org/coord']
    execFileSync('git', ['-C', coord, 'config', 'credential.https://github.com.helper', '!f() { echo bad; }'], { stdio: 'pipe' })
    const handoff = await submitSingleHandoffToNativeEntry(manifest, { canaryAmbientToken: 'ghp_canary_must_not_be_used_1234567890' })
    assert.equal(handoff.takeoverResult, null)
    assert.equal(handoff.takeoverErrorCode, 'AUTH_ROUTE_UNSUPPORTED')
    assert.equal(handoff.persistedIntakes?.intakes?.length ?? 0, 0)
    assert.equal(handoff.ghLog.filter(e => e.decision === 'issue-view').length, 0)
  })

  // Negative B: valid helper syntax pointing to unregistered profile dir -> fake gh exit 4, ISSUE_READ_FAILED, no intake written.
  await withFixture(async root => {
    const manifest = await createH217MultiRepoFixture({ outDir: path.join(root, 'bad-profile') })
    const coord = manifest.checkouts['fixture-org/coord']
    const badProfileDir = path.join(root, 'unregistered-gh-dir')
    fs.mkdirSync(badProfileDir, { recursive: true })
    const badHelper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${badProfileDir} /nonexistent/repo-config/gh auth git-credential`
    execFileSync('git', ['-C', coord, 'config', 'credential.https://github.com.helper', badHelper], { stdio: 'pipe' })
    const handoff = await submitSingleHandoffToNativeEntry(manifest, { canaryAmbientToken: 'ghp_canary_must_not_be_used_1234567890' })
    assert.equal(handoff.takeoverResult, null)
    assert.equal(handoff.takeoverErrorCode, 'ISSUE_READ_FAILED')
    assert.equal(handoff.persistedIntakes?.intakes?.length ?? 0, 0)
    assert.ok(handoff.ghLog.some(e => e.decision === 'refused-unregistered-profile' && e.hasAmbientToken === false))
  })
})
