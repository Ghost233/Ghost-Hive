import crypto from 'node:crypto'
import path from 'node:path'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'

export function seedDeliveryRecords(stateDir, space, childItems) {
  // #216 success fixtures begin with verified execution/review work records for every
  // planned child, so delivery tests exercise real merge + receipt paths rather than
  // the pre-merge archive gate. Failure tests may remove or defer them via beforeApply.
  const workRecords = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  for (const item of childItems) {
    for (const node of ['execution', 'review']) {
      const workKey = 'wr-' + crypto.createHash('sha256').update(space.id + '|' + item.key + '|' + node).digest('hex').slice(0, 16)
      workRecords.save({
        workKey, spaceId: space.id, issueKey: item.key, ref: { key: item.key, repoKey: item.repoKey },
        node, role: node === 'review' ? 'reviewer' : 'executor', kind: node === 'review' ? 'review' : 'execution',
        status: 'verified', title: 'fixture ' + node, summary: '隔离测试已核实必要工作记录。',
        markdown: 'ghost-hive-work-record v1 issue=' + item.key + '\nfixture verified ' + node,
        source: { role: node === 'review' ? 'reviewer' : 'executor', binding: { type: 'fixture' } }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      })
    }
  }
}
