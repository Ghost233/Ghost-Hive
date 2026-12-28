import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bootPlugin } from './automation/helpers.mjs'

for (const scenario of ['dispose', 'reload']) {
  test(`in-flight workspace binding cannot replace newer results after ${scenario}`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-write-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const repo = path.join(dir, 'repo')
    const git = (...args) => execFileSync('git', ['-C', repo, ...args])
    fs.mkdirSync(repo)
    git('init', '-q', '-b', 'dev')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial', '--allow-empty')
    git('remote', 'add', 'origin', 'https://github.com/acme/example.git')
    // Keep account inspection offline even when gh is installed on the machine.
    fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const savedPath = process.env.PATH
    process.env.PATH = dir + path.delimiter + savedPath
    t.after(() => { process.env.PATH = savedPath })
    const workspace = { id: 'ws', path: repo, title: 'example' }
    const workspaceRegistry = { get: () => workspace, list: () => [workspace] }
    const old = bootPlugin(dir, {}, { workspaceRegistry })
    const { space } = await old.tool('hive_create_space').execute({ name: 'original' })
    const binding = old.tool('hive_bind_workspace').execute({ spaceId: space.id, workspaceId: 'ws', devBranch: 'dev' })
    if (scenario === 'dispose') old.gracefulDispose()
    else old.crashDispose()
    const current = scenario === 'reload' ? bootPlugin(dir) : null
    t.after(() => current?.gracefulDispose())
    await current?.tool('hive_create_space').execute({ name: 'new' })
    const file = path.join(dir, 'spaces.json')
    const before = fs.readFileSync(file, 'utf8')
    await assert.rejects(binding, { code: 'WINDOW_CHANGED' })
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  })
}
