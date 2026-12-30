// G3 modular check for scripts/run-277-combined-host.mjs.
// Reuses the same single-handoff isolated DSH Host and recording fake gh to verify:
// - same-repo split via real public hive_executor_split_issue (assignments group)
// - idempotent duplicate split call with zero duplicate GitHub issue creation
// - replacement via real public hive_replace_split_issue (coordination group)
// - old child closed as NOT_PLANNED and excluded from completion
// - downstream blockedBy rebound strictly add-before-remove via GraphQL
// - parent stays executable and survives remaining Phase 4/5/6 convergence
import { isSummaryIntake } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'

const SPLIT_STEP_ID = 'S4'
const SPLIT_DEDUPE_A = 'h277-g3-child-a'
const SPLIT_DEDUPE_B = 'h277-g3-child-b'
const PRESERVED_OUTCOME = '保留旧调研记录 R-1'

function collectPlanLinks(steps, out = []) {
  for (const step of steps ?? []) {
    if (typeof step?.link === 'string' && step.link.trim()) out.push(step.link.trim())
    if (Array.isArray(step?.children)) collectPlanLinks(step.children, out)
  }
  return out
}

function extractChildNumbersFromText(text, repoFull) {
  const re = new RegExp(repoFull.replace('/', '\\/') + '#(\\d+)', 'g')
  const out = []
  let match
  while ((match = re.exec(String(text ?? ''))) !== null) {
    const num = Number(match[1])
    if (Number.isInteger(num) && !out.includes(num)) out.push(num)
  }
  return out
}

export async function runSplitReplacePhase({
  assert,
  api,
  fixture,
  devSessionId,
  ISSUE_NUMBER,
  ISSUE_REF,
  ISSUE_KEY,
  DOWNSTREAM_NUMBER,
  ghStatePath,
  ghLogPath,
  readJson,
  readJsonl,
  writeGhState,
  direct,
  loadGroup,
  assertToolOk,
  toolTextOf,
  cleanSteps,
  flattenSteps,
  getState,
  recordPhase,
  evidence,
}) {
  const repoFull = 'acme/repo'
  const repoKey = 'github.com/' + repoFull
  const downstreamRef = repoFull + '#' + DOWNSTREAM_NUMBER
  const downstreamKey = repoKey + '#' + DOWNSTREAM_NUMBER

  const countIssueCreates = () => readJsonl(ghLogPath).filter(c => c.target === 'issue-create').length
  const findPlanComment = () => {
    const st = readJson(ghStatePath)
    const list = (st.commentsByIssue?.[String(ISSUE_NUMBER)] ?? []).filter(c => String(c.body).includes('ghost-hive-issue-plan'))
    assert.equal(list.length, 1, 'expected exactly 1 unique plan comment during G3')
    return { st, comment: list[0] }
  }

  // 4c-1. Add independent supplementary step S4 via public hive_sync_issue_plan (keeps Phase 5 close gate = 1 required S2).
  const { comment: beforeS4Comment } = findPlanComment()
  const parsedBeforeS4 = (await api(fixture, 'POST', '/parse-plan', { body: beforeS4Comment.body, targetKey: ISSUE_KEY })).parsed
  const cleanBeforeS4 = {
    goal: parsedBeforeS4.goal,
    ...(parsedBeforeS4.note ? { note: parsedBeforeS4.note } : {}),
    steps: cleanSteps(parsedBeforeS4.steps),
  }
  const digestBeforeS4 = (await api(fixture, 'POST', '/render-plan', { plan: cleanBeforeS4, number: ISSUE_NUMBER, targetKey: ISSUE_KEY })).digest
  const planWithS4 = {
    ...cleanBeforeS4,
    steps: [
      ...cleanBeforeS4.steps,
      { id: SPLIT_STEP_ID, title: '独立子模块拆分核验', status: 'in_progress', requirement: 'supplementary', stage: 'acceptance' },
    ],
  }
  await loadGroup(devSessionId, 'records')
  const addS4Res = assertToolOk(await direct(devSessionId, 'hive_sync_issue_plan', {
    reference: ISSUE_REF,
    action: 'update',
    expectedCommentDigest: digestBeforeS4,
    plan: planWithS4,
  }), 'add independent step S4')
  assert.ok(toolTextOf(addS4Res).includes('已读回核实：是'), 'S4 plan update must be read back verified: ' + toolTextOf(addS4Res))

  // 4c-2. Split S4 into two same-repo children via public hive_executor_split_issue (assignments group).
  const createsBeforeSplit = countIssueCreates()
  const splitArgs = {
    reference: ISSUE_REF,
    stepId: SPLIT_STEP_ID,
    reason: '将独立子模块 S4 拆为两个同仓子单',
    children: [
      { title: 'G3 子项A（待替换）', scope: '旧范围A', acceptance: '旧验收A', dedupeKey: SPLIT_DEDUPE_A },
      { title: 'G3 子项B（保留）', scope: '范围B', acceptance: '验收B', dedupeKey: SPLIT_DEDUPE_B },
    ],
  }
  await loadGroup(devSessionId, 'assignments')
  const splitRes = assertToolOk(await direct(devSessionId, 'hive_executor_split_issue', splitArgs), 'hive_executor_split_issue')
  const splitText = toolTextOf(splitRes)
  assert.ok(splitText.includes('已双向读回核实'), 'split must report bidirectional readback verification: ' + splitText)
  assert.ok(splitText.includes('原单继续保留执行资格'), 'parent must stay executable after split: ' + splitText)

  const createsAfterSplit = countIssueCreates()
  assert.equal(createsAfterSplit - createsBeforeSplit, 2, 'first split must create exactly 2 same-repo child issues')
  const addedNums = extractChildNumbersFromText(splitText, repoFull)
  assert.ok(addedNums.length >= 2, 'split result text must list 2 created child issues: ' + splitText)
  const stateAfterSplit = readJson(ghStatePath)
  const parentAfterSplit = stateAfterSplit.issues[String(ISSUE_NUMBER)]
  const createdChildNums = parentAfterSplit.subIssues.filter(n => n !== ISSUE_NUMBER)
  assert.equal(createdChildNums.length, 2, 'parent must have exactly 2 linked GitHub subIssues after split')
  const oldANum = createdChildNums.find(n => String(stateAfterSplit.issues[String(n)]?.title).includes('子项A'))
  const siblingBNum = createdChildNums.find(n => String(stateAfterSplit.issues[String(n)]?.title).includes('子项B'))
  assert.ok(oldANum && siblingBNum && oldANum !== siblingBNum, 'both child A and child B must exist in subIssues')
  assert.equal(stateAfterSplit.issues[String(oldANum)].parent, ISSUE_NUMBER)
  assert.equal(stateAfterSplit.issues[String(siblingBNum)].parent, ISSUE_NUMBER)
  const oldAKey = repoKey + '#' + oldANum
  const siblingBKey = repoKey + '#' + siblingBNum

  // 4c-3. Duplicate call idempotency check -> ZERO new issue create calls!
  const commentsBeforeDup = readJsonl(ghLogPath).filter(c => c.target === 'issue-comment/' + ISSUE_NUMBER).length
  const dupSplitRes = assertToolOk(await direct(devSessionId, 'hive_executor_split_issue', splitArgs), 'duplicate hive_executor_split_issue')
  const dupSplitText = toolTextOf(dupSplitRes)
  const duplicateCreates = countIssueCreates() - createsAfterSplit
  const duplicateParentComments = readJsonl(ghLogPath).filter(c => c.target === 'issue-comment/' + ISSUE_NUMBER).length - commentsBeforeDup
  assert.equal(duplicateCreates, 0, 'duplicate split call must create ZERO new GitHub issues')
  assert.equal(duplicateParentComments, 0, 'duplicate split call must create ZERO new parent comments')
  assert.ok(dupSplitText.includes('复用已有子单'), 'duplicate split must report reused children: ' + dupSplitText)
  assert.ok(dupSplitText.includes(oldAKey) && dupSplitText.includes(siblingBKey), 'duplicate split must reuse exact same child keys: ' + dupSplitText)
  findPlanComment()

  // 4c-4. Wire pre-seeded downstream same-repo issue waiting on oldA (auto-discovered via GraphQL blocking()).
  const ghBeforeWire = readJson(ghStatePath)
  assert.ok(ghBeforeWire.issues[String(DOWNSTREAM_NUMBER)], 'downstream issue must be pre-seeded')
  ghBeforeWire.issues[String(DOWNSTREAM_NUMBER)].blockedBy = [oldANum]
  ghBeforeWire.issues[String(oldANum)].blocking = [DOWNSTREAM_NUMBER]
  writeGhState(ghBeforeWire)

  // 4c-5. Replace erroneous child oldA with newC via public hive_replace_split_issue (coordination group).
  const callsBeforeReplace = readJsonl(ghLogPath).length
  const createsBeforeReplace = countIssueCreates()
  await loadGroup(devSessionId, 'coordination')
  const replaceRes = assertToolOk(await direct(devSessionId, 'hive_replace_split_issue', {
    reference: ISSUE_REF,
    oldReference: repoFull + '#' + oldANum,
    reason: 'G3 纠错：旧子项A边界有误，替换为新子项C并保持下游等待',
    replacement: { title: 'G3 子项C（替代A）', scope: '新范围C', acceptance: '新验收C' },
    preservedOutcomes: [PRESERVED_OUTCOME],
  }), 'hive_replace_split_issue')
  const replaceText = toolTextOf(replaceRes)
  assert.ok(replaceText.includes('已双向读回核实'), 'replace must report bidirectional readback verification: ' + replaceText)
  assert.ok(replaceText.includes('CLOSED / NOT_PLANNED（不计作完成）'), 'old child must close as NOT_PLANNED: ' + replaceText)
  assert.ok(replaceText.includes(downstreamKey), 'replace must rebind downstream waiting issue: ' + replaceText)
  assert.ok(replaceText.includes('原父单保留可执行资格'), 'parent must stay executable after replace: ' + replaceText)
  assert.equal(countIssueCreates() - createsBeforeReplace, 1, 'replace must create exactly 1 replacement child issue')

  const ghAfterReplace = readJson(ghStatePath)
  const oldAIssue = ghAfterReplace.issues[String(oldANum)]
  const downstreamIssue = ghAfterReplace.issues[String(DOWNSTREAM_NUMBER)]
  const newCNum = ghAfterReplace.issues[String(ISSUE_NUMBER)].subIssues.find(n => n !== oldANum && n !== siblingBNum)
  assert.ok(newCNum, 'replacement child C must be linked as subIssue of parent')
  const newCIssue = ghAfterReplace.issues[String(newCNum)]
  const newCKey = repoKey + '#' + newCNum

  // Verify old child closed as NOT_PLANNED and mutual cross-link comments exist.
  assert.equal(oldAIssue.state, 'CLOSED')
  assert.equal(oldAIssue.stateReason, 'NOT_PLANNED')
  assert.ok((ghAfterReplace.commentsByIssue?.[String(oldANum)] ?? []).some(c => String(c.body).includes(newCKey)), 'old child must carry cross-link comment to replacement C')
  assert.ok((ghAfterReplace.commentsByIssue?.[String(newCNum)] ?? []).some(c => String(c.body).includes(oldAKey)), 'new child C must carry cross-link comment to old A')

  // Verify downstream blockedBy rebound cleanly with zero residual old links.
  assert.ok(downstreamIssue.blockedBy.includes(newCNum), 'downstream must be blockedBy new child C')
  assert.ok(!downstreamIssue.blockedBy.includes(oldANum), 'downstream must NOT remain blockedBy old child A')
  assert.ok(newCIssue.blocking.includes(DOWNSTREAM_NUMBER), 'new child C must block downstream')
  assert.ok(!oldAIssue.blocking.includes(DOWNSTREAM_NUMBER), 'old child A must NOT remain blocking downstream')

  // Verify strict addBlockedBy-before-removeBlockedBy ordering in recorded fake-gh log.
  const replaceCalls = readJsonl(ghLogPath).slice(callsBeforeReplace)
  const addBlockEntry = replaceCalls.find(c => c.graphqlOp === 'addBlockedBy' && c.issueNumber === DOWNSTREAM_NUMBER && c.blockingNumber === newCNum)
  const removeBlockEntry = replaceCalls.find(c => c.graphqlOp === 'removeBlockedBy' && c.issueNumber === DOWNSTREAM_NUMBER && c.blockingNumber === oldANum)
  assert.ok(addBlockEntry, 'addBlockedBy(downstream, newC) must have executed')
  assert.ok(removeBlockEntry, 'removeBlockedBy(downstream, oldA) must have executed')
  assert.ok(addBlockEntry.seq < removeBlockEntry.seq, 'addBlockedBy must strictly precede removeBlockedBy')

  // Verify unique parent plan comment links newC + siblingB with zero residual oldA.
  const { comment: planAfterReplace } = findPlanComment()
  const parsedAfterReplace = (await api(fixture, 'POST', '/parse-plan', { body: planAfterReplace.body, targetKey: ISSUE_KEY })).parsed
  const stepMapAfterReplace = flattenSteps(parsedAfterReplace.steps)
  assert.equal(stepMapAfterReplace.get(SPLIT_STEP_ID)?.status, 'split', 'S4 must be marked split after split/replace')
  const allPlanLinks = collectPlanLinks(parsedAfterReplace.steps)
  assert.ok(!allPlanLinks.some(l => l.includes('#' + oldANum)), 'zero residual links to oldA allowed in parent plan: ' + JSON.stringify(allPlanLinks))
  assert.ok(allPlanLinks.some(l => l.includes('#' + newCNum)), 'parent plan must link replacement C: ' + JSON.stringify(allPlanLinks))
  assert.ok(allPlanLinks.some(l => l.includes('#' + siblingBNum)), 'parent plan must preserve sibling B link: ' + JSON.stringify(allPlanLinks))

  // Verify local intake store state: parent executable, oldA excluded from completion, newC inherits auth & outcome.
  const stAfterReplace = await getState()
  const rootIntake = stAfterReplace.intakes.find(r => r.number === ISSUE_NUMBER)
  assert.ok(rootIntake, 'parent intake must exist')
  assert.equal(isSummaryIntake(rootIntake), false, 'parent intake must remain executable (not downgraded to summary)')
  const oldAItem = (rootIntake.plan?.items ?? []).find(i => i.key === oldAKey)
  assert.ok(oldAItem, 'old child A must remain recorded in parent plan.items')
  assert.equal(oldAItem.replacementKey, newCKey)
  assert.equal(oldAItem.closeReason, 'NOT_PLANNED')
  assert.equal(oldAItem.countedAsCompleted, false)
  const newCSplit = (rootIntake.plan?.ownerSplits ?? []).find(s => s.key === newCKey)
  assert.ok(newCSplit, 'replacement child C must exist in parent plan.ownerSplits')
  assert.equal(newCSplit.replacesKey, oldAKey)
  assert.equal(newCSplit.authorization?.authorized, true)
  assert.equal(newCSplit.inheritedStart, true)
  assert.ok((newCSplit.splitMeta?.existingOutcomes ?? []).includes(PRESERVED_OUTCOME), 'preserved outcome must carry over to replacement C')

  const result = {
    stepId: SPLIT_STEP_ID,
    oldANum,
    oldAKey,
    siblingBNum,
    siblingBKey,
    newCNum,
    newCKey,
    downstreamNumber: DOWNSTREAM_NUMBER,
    downstreamKey,
    downstreamRef,
    duplicateCreates,
    duplicateParentComments,
    addBlockedBySeq: addBlockEntry.seq,
    removeBlockedBySeq: removeBlockEntry.seq,
    preservedOutcome: PRESERVED_OUTCOME,
    parentExecutable: true,
    splitExcerpt: splitText.slice(0, 600),
    duplicateSplitExcerpt: dupSplitText.slice(0, 400),
    replaceExcerpt: replaceText.slice(0, 600),
  }
  recordPhase('phase4c-split-replace', {
    stepId: SPLIT_STEP_ID,
    oldANum,
    siblingBNum,
    newCNum,
    downstreamNumber: DOWNSTREAM_NUMBER,
    duplicateCreates: result.duplicateCreates,
    oldCloseReason: oldAIssue.stateReason,
    addBeforeRemove: addBlockEntry.seq < removeBlockEntry.seq,
    parentExecutable: true,
  })
  evidence.phases.splitReplace = {
    ...result,
    oldCloseState: oldAIssue.state,
    oldCloseReason: oldAIssue.stateReason,
    oldCountedAsCompleted: oldAItem.countedAsCompleted,
    downstreamBlockedByAfter: [...downstreamIssue.blockedBy],
    newChildInheritsAuth: true,
    newChildInheritedStart: true,
    zeroResidualOldLinks: true,
    mutualCrossLinksVerified: true,
  }
  console.log('[combined] PHASE 4C G3 SPLIT/REPLACE VERIFIED', JSON.stringify({ oldANum, siblingBNum, newCNum, downstreamNumber: DOWNSTREAM_NUMBER }))
  return result
}

export async function verifySplitSurvivedPhase4({
  assert,
  api,
  fixture,
  ISSUE_NUMBER,
  ISSUE_KEY,
  ghStatePath,
  readJson,
  flattenSteps,
  splitResult,
}) {
  const ghState = readJson(ghStatePath)
  const planComments = (ghState.commentsByIssue?.[String(ISSUE_NUMBER)] ?? []).filter(c => String(c.body).includes('ghost-hive-issue-plan'))
  assert.equal(planComments.length, 1)
  const parsed = (await api(fixture, 'POST', '/parse-plan', { body: planComments[0].body, targetKey: ISSUE_KEY })).parsed
  const stepMap = flattenSteps(parsed.steps)
  assert.equal(stepMap.get(splitResult.stepId)?.status, 'split', 'S4 must remain split after Phase 4 concurrent reports')
  const links = collectPlanLinks(parsed.steps)
  assert.ok(!links.some(l => l.includes('#' + splitResult.oldANum)), 'residual oldA link reappeared after Phase 4 merge')
  assert.ok(links.some(l => l.includes('#' + splitResult.newCNum)), 'replacement C link disappeared after Phase 4 merge')
  assert.ok(links.some(l => l.includes('#' + splitResult.siblingBNum)), 'sibling B link disappeared after Phase 4 merge')
}

export function summarizeSplitGhCalls({ ghCallsFinal }) {
  return {
    issueCreates: ghCallsFinal.filter(c => c.target === 'issue-create').length,
    issueCloses: ghCallsFinal.filter(c => String(c.target ?? '').startsWith('issue-close/')).length,
    graphqlCalls: ghCallsFinal.filter(c => c.target === 'graphql').length,
    subIssueLinks: ghCallsFinal.filter(c => c.graphqlOp === 'addSubIssue').length,
    blockedByAdds: ghCallsFinal.filter(c => c.graphqlOp === 'addBlockedBy').length,
    blockedByRemoves: ghCallsFinal.filter(c => c.graphqlOp === 'removeBlockedBy').length,
  }
}
