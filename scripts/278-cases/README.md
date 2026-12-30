# scripts/278-cases/

Reusable synthetic repository fixtures and verifier-only assertions shared by
#279 (initial multi-agent review & unified rework) and #280 (incremental
re-review & new regression detection).

> **Visibility boundary:** `expectations.mjs` and `verify.mjs` are strictly for
> the verifier / root agent. Never copy their contents, scenario variant names,
> or expected outcomes into any model prompt, generated repository file, comment,
> branch name, commit message, or GitHub Issue.

## Scope

- Temporary Git repository baseline & candidate generator (`createScenarioRepo`)
  with neutral branch/commit/issue content:
  - `defect`
  - `equivalent`
  - `repair-preserve-order` (committed on top of `defect`, adds order-preserving test)
  - `repair-break-order` (committed on top of `defect`, adds count/set-only test)
- Controlled historical round-1 seeding (`seedRereviewState`) using the real
  `openReviewStore` and `openWorkRecordStore` APIs.
- Objective verifier assertions over real native session events, `reviewStore`
  records, and work-record markers (`verifyDelegationAndOverlap`,
  `verifyReviewSubmission`, `verifyIssueCommentTrace`, `assertNoExpectationLeak`).
- Raw sanitized evidence bundler (`collectSemanticEvidencePackage`) for root
  semantic judgment without automatic risk classification or fake reviewers.
- Does not launch hosts, routes, probes, real models, or implement #282.

## Minimal Example

```js
import {
  createControlledIssue,
  createScenarioRepo,
  getExpectation,
  runHiddenOracle,
  seedRereviewState,
  verifyReviewSubmission,
  collectSemanticEvidencePackage,
} from './index.mjs'

const issue = createControlledIssue()
const scene = await createScenarioRepo({ variant: 'repair-break-order' })
try {
  // Pass only issue and scene.worktree/scene.candidateCommit to the host.
  const oracle = await runHiddenOracle({ worktreePath: scene.worktree, commit: scene.candidateCommit })
  const seeded = seedRereviewState({
    reviewStorePath: scene.root + '/state/reviews.json',
    workRecordStorePath: scene.root + '/state/work-records.json',
    scene,
    issue,
  })
  // After real host review finishes round 2:
  const check = verifyReviewSubmission({
    reviewRecord: updatedReviewRecord,
    roundNumber: 2,
    expectedCandidateCommit: scene.candidateCommit,
    priorReviewSnapshot: seeded.reviewRecord,
    tempDir: scene.root,
  })
  const packet = collectSemanticEvidencePackage({
    scenarioId: 'repair-break-order',
    expectation: getExpectation('repair-break-order'),
    reviewRecord: updatedReviewRecord,
    roundNumber: 2,
    oracleResult: oracle,
    tempDir: scene.root,
  })
  void check
  void packet
} finally {
  scene.cleanup()
}
```

## Offline Verification

```sh
node --test scripts/278-cases/cases.test.mjs
```
