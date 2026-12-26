// #125 follow-up: exercise the REAL gh release adapter against an isolated fake `gh` executable.
// No real network, GitHub or deployment target is ever contacted.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createGhReleasePublishAdapter } from '../plugin/dsh-ghost-hive/lib/release-deploy-adapters.js'

const execFileAsync = promisify(execFile)
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const TAG = 'v1.2.0'

function createFakeGh(t, { repoKey = 'github.com/acme-org/repo-1', branch = 'main' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gh-125-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const ghPath = path.join(dir, 'gh')
  const statePath = path.join(dir, 'state.json')
  const logPath = path.join(dir, 'calls.log')
  const script = "#!/usr/bin/env node\nimport fs from 'node:fs'\nconst argv = process.argv.slice(2)\nconst statePath = process.env.FAKE_GH_STATE\nconst logPath = process.env.FAKE_GH_LOG\nfs.appendFileSync(logPath, JSON.stringify(argv) + '\\n')\nconst state = JSON.parse(fs.readFileSync(statePath, 'utf8'))\nconst VALUE_FLAGS = new Set(['--repo', '-R', '--json', '--target', '--title', '--notes', '--hostname', '--method', '-f', '--field'])\nconst flags = {}\nconst pos = []\nfor (let i = 0; i < argv.length; i += 1) {\n  const token = argv[i]\n  if (token.startsWith('--') && token.includes('=')) { const eq = token.indexOf('='); flags[token.slice(0, eq)] = token.slice(eq + 1); continue }\n  if (VALUE_FLAGS.has(token)) { flags[token] = argv[++i]; continue }\n  if (token.startsWith('-')) { flags[token] = true; continue }\n  pos.push(token)\n}\nfunction fail(msg) { process.stderr.write(msg + '\\n'); process.exit(1) }\nfunction resolveRepoSel(sel, defaultHost) {\n  const parts = String(sel ?? '').split('/')\n  if (parts.length === 3) return parts.join('/')\n  if (parts.length === 2) return (defaultHost || 'github.com') + '/' + sel\n  fail('gh: invalid --repo ' + sel)\n}\nfunction save() { fs.writeFileSync(statePath, JSON.stringify(state, null, 2)) }\nif (pos[0] === 'api') {\n  const endpoint = pos[1] || ''\n  const host = flags['--hostname'] || 'github.com'\n  const m = /^repos\\/([^/]+)\\/([^/]+)\\/(git\\/ref\\/heads\\/.+|git\\/ref\\/tags\\/.+|git\\/tags\\/[0-9a-f]+)$/.exec(endpoint)\n  if (!m) fail('gh: Not Found (HTTP 404): endpoint ' + endpoint)\n  const repoKey = host + '/' + m[1] + '/' + m[2]\n  const repo = state.repos[repoKey]\n  if (!repo) fail('gh: Not Found (HTTP 404) repo ' + repoKey)\n  const sub = m[3]\n  if (sub.startsWith('git/ref/heads/')) {\n    const name = decodeURIComponent(sub.slice('git/ref/heads/'.length))\n    const sha = repo.branches[name]\n    if (!sha) fail('gh: Not Found (HTTP 404) branch ' + name)\n    process.stdout.write(JSON.stringify({ object: { type: 'commit', sha } }))\n  } else if (sub.startsWith('git/ref/tags/')) {\n    const name = decodeURIComponent(sub.slice('git/ref/tags/'.length))\n    const entry = repo.tags[name]\n    if (!entry) fail('gh: Not Found (HTTP 404) tag ' + name)\n    process.stdout.write(JSON.stringify({ object: { type: entry.type ?? 'commit', sha: entry.objectSha } }))\n  } else if (sub.startsWith('git/tags/')) {\n    const objSha = sub.slice('git/tags/'.length)\n    const tagObj = Object.values(repo.tags).find(item => (item.type === 'tag') && item.objectSha === objSha)\n    if (!tagObj) fail('gh: Not Found (HTTP 404) tag object ' + objSha)\n    process.stdout.write(JSON.stringify({ object: { type: 'commit', sha: tagObj.commitSha } }))\n  }\n  process.exit(0)\n}\nif (pos[0] === 'release' && pos[1] === 'view') {\n  const tagName = pos[2]\n  const repoKey = resolveRepoSel(flags['--repo'] || flags['-R'], flags['--hostname'])\n  const repo = state.repos[repoKey]\n  const rel = repo?.releases?.[tagName]\n  if (!rel) fail('release not found')\n  process.stdout.write(JSON.stringify(rel))\n  process.exit(0)\n}\nif (pos[0] === 'release' && pos[1] === 'create') {\n  const tagName = pos[2]\n  if (!tagName) fail('gh: tag name required')\n  const repoKey = resolveRepoSel(flags['--repo'] || flags['-R'], flags['--hostname'])\n  const repo = state.repos[repoKey]\n  if (!repo) fail('gh: repo not found')\n  if (repo.releases[tagName]) fail('release already exists: ' + tagName)\n  const target = flags['--target'] || repo.branches[repo.defaultBranch]\n  const commitSha = repo.branches[target] || target\n  if (!/^[0-9a-f]{40}$/.test(commitSha)) fail('gh: target does not resolve to a commit: ' + target)\n  if (!repo.tags[tagName]) repo.tags[tagName] = { type: 'commit', objectSha: commitSha, commitSha }\n  repo.lastCreateTarget = target\n  const id = (repo.nextReleaseId = (repo.nextReleaseId || 100) + 1)\n  const url = 'https://' + repoKey + '/releases/tag/' + tagName\n  repo.releases[tagName] = { databaseId: id, id: String(id), url, tagName, isDraft: false, targetCommitish: repo.defaultBranch }\n  save()\n  process.stdout.write(url + '\\n')\n  process.exit(0)\n}\nfail('unsupported fake gh argv: ' + argv.join(' '))" + '\n'
  fs.writeFileSync(ghPath, script, { mode: 0o755 })
  fs.chmodSync(ghPath, 0o755)
  const state = {
    repos: {
      [repoKey]: {
        defaultBranch: branch,
        branches: { [branch]: SHA_A },
        tags: {},
        releases: {},
      },
    },
  }
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
  fs.writeFileSync(logPath, '')
  const env = { ...process.env, FAKE_GH_STATE: statePath, FAKE_GH_LOG: logPath }
  return {
    dir, ghPath, env, state,
    readState() { return JSON.parse(fs.readFileSync(statePath, 'utf8')) },
    writeState(next) { fs.writeFileSync(statePath, JSON.stringify(next, null, 2)) },
    calls() { const raw = fs.readFileSync(logPath, 'utf8').trim(); return raw ? raw.split('\n').map(line => JSON.parse(line)) : [] },
  }
}

test('real gh adapter + fake gh: host/slug api path, explicit tag creation, and tag ref commit readback (lightweight + annotated)', async t => {
  const host = 'ghe.acme.test'
  const repoKey = host + '/acme-org/repo-1'
  const gh = createFakeGh(t, { repoKey, branch: 'main' })
  const routes = []
  const adapter = createGhReleasePublishAdapter({
    exec: execFileAsync,
    ghPath: gh.ghPath,
    env: gh.env,
    ghEnvFor: async key => { routes.push(key); return { ...gh.env, GH_FAKE_ROUTE: key } },
  })

  const pre = await adapter.readTarget({ repoKey, target: 'main', tag: TAG, candidateCommit: SHA_A })
  assert.equal(pre.repoKey, repoKey)
  assert.equal(pre.target, 'main')
  assert.equal(pre.tag, TAG)
  assert.equal(pre.branchCommit, SHA_A)
  assert.equal(pre.tagExists, false)
  assert.equal(pre.tagCommit, null)
  assert.equal(pre.exists, false)

  const created = await adapter.publish({ repoKey, target: 'main', tag: TAG, candidateCommit: SHA_A })
  assert.equal(created.tag, TAG)
  assert.equal(created.commit, SHA_A)
  const post = await adapter.readTarget({ repoKey, target: 'main', tag: TAG, candidateCommit: SHA_A })
  assert.equal(post.exists, true)
  assert.equal(post.tagExists, true)
  assert.equal(post.tagCommit, SHA_A)
  assert.equal(post.releaseTag, TAG)
  assert.equal(post.isDraft, false)

  const st = gh.readState()
  st.repos[repoKey].tags['v9.0.0'] = { type: 'tag', objectSha: 'f'.repeat(40), commitSha: SHA_B }
  st.repos[repoKey].releases['v9.0.0'] = { databaseId: 555, url: 'https://ghe.acme.test/acme-org/repo-1/releases/tag/v9.0.0', tagName: 'v9.0.0', isDraft: false, targetCommitish: 'main' }
  gh.writeState(st)
  const annotated = await adapter.readTarget({ repoKey, target: 'main', tag: 'v9.0.0', candidateCommit: SHA_B })
  assert.equal(annotated.tagCommit, SHA_B, 'annotated tag must peel to commit sha via git/tags, not branch HEAD or targetCommitish')

  const calls = gh.calls()
  assert.ok(routes.length > 0 && routes.every(key => key === repoKey))
  for (const args of calls) {
    if (args[0] === 'api') {
      assert.ok(!args.some(a => a.startsWith('repos/' + host + '/')), 'gh api path must be owner/repo, got ' + args.join(' '))
      assert.ok(args.some(a => a.startsWith('repos/acme-org/repo-1/git/')), 'expected repos/acme-org/repo-1 path')
      const hi = args.indexOf('--hostname')
      assert.ok(hi > 0 && args[hi + 1] === host, 'api calls must pass --hostname ' + host)
    } else if (args[0] === 'release') {
      assert.equal(args[args.indexOf('--repo') + 1], repoKey)
    }
  }
  const createCall = calls.find(a => a[0] === 'release' && a[1] === 'create')
  assert.equal(createCall[2], TAG, 'release create positional must be tag, never branch name')
  assert.equal(createCall[createCall.indexOf('--target') + 1], SHA_A)
})

test('real gh adapter: publish adapter refuses to guess branch as tag and only treats explicit 404 as absent', async t => {
  const repoKey = 'github.com/acme-org/repo-1'
  const gh = createFakeGh(t)
  const adapter = createGhReleasePublishAdapter({ exec: execFileAsync, ghPath: gh.ghPath, env: gh.env })
  await assert.rejects(() => adapter.publish({ repoKey, target: 'main', candidateCommit: SHA_A }), error => error.code === 'RELEASE_TAG_REQUIRED')
  assert.equal(gh.readState().repos[repoKey].releases.main, undefined)
  assert.equal(gh.calls().filter(a => a[0] === 'release' && a[1] === 'create').length, 0)

  const failExec = async (file, args) => {
    if (args[0] === 'api' && String(args[1]).includes('/git/ref/tags/')) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 401: Bad credentials' })
    return execFileAsync(file, args, { env: gh.env })
  }
  const authAdapter = createGhReleasePublishAdapter({ exec: failExec, ghPath: gh.ghPath, env: gh.env })
  await assert.rejects(() => authAdapter.readTarget({ repoKey, target: 'main', tag: TAG, candidateCommit: SHA_A }))
})
