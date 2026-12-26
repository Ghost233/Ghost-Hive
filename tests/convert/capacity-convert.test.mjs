import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'

function facts(root, name, account = { status: 'verified', login: 'alice', host: 'github.com' }) {
  return {
    gitRoot: path.join(root, name),
    repoName: name,
    remote: { name: 'origin', url: `https://github.com/acme-org/${name}.git`, host: 'github.com', owner: 'acme-org', repo: name },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account,
    empty: false,
  }
}

test('historical ready and started intakes of a converted coordination repo stay readable but are never offered or dispatched as business work', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-convert-capacity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Converted Capacity' })
  const original = { id: 'ws-service', title: 'Service', path: path.join(root, 'service') }
  store.bindWorkspace({ spaceId: space.id, workspace: original, repoFacts: facts(root, 'service') })
  store.enableMultiRepo({ spaceId: space.id, workspace: original, repoFacts: facts(root, 'service') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-billing', title: 'Billing', path: path.join(root, 'billing') }, repoFacts: facts(root, 'billing', { status: 'unverified', login: null, host: 'github.com' }) })
  const historical = { repoKey: 'github.com/acme-org/service', number: 12, spaceId: space.id, spaceName: space.name, title: '旧单仓历史任务', createdAt: '2026-12-21T00:00:00.000Z', startIntent: { requested: true }, queue: { ready: true } }
  const active = { repoKey: 'github.com/acme-org/billing', number: 1, spaceId: space.id, spaceName: space.name, title: '新业务任务', createdAt: '2026-12-21T00:01:00.000Z', startIntent: { requested: true }, queue: { ready: true } }
  const records = [historical, active]
  const intakeStore = { listTakeovers: () => records }
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const dispatched = []
  const { capacityService } = createCapacityService({}, {
    store, intakeStore, executionStore, multiRepo: { allSpaceRepos, repositoryKey },
  }, {
    capacity: 2,
    capacityDispatchOverride: async ({ intake }) => { dispatched.push(`${intake.repoKey}#${intake.number}`); return { sessionId: null, seats: [] } },
  })
  const preview = capacityService.backfill.preview()
  assert.deepEqual(preview.wouldGrant, ['github.com/acme-org/billing#1'])
  const ticked = await capacityService.tick()
  assert.deepEqual(ticked.granted, ['github.com/acme-org/billing#1'])
  assert.deepEqual(dispatched, ['github.com/acme-org/billing#1'])
  assert.deepEqual(executionStore.list(), [])
  assert.equal(intakeStore.listTakeovers().length, 2)
  assert.deepEqual(intakeStore.listTakeovers()[0], historical)
})
