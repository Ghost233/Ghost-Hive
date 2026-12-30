export const TIMELINE_TOOLS = ['timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree']

function hasAllTimelineTools(tools) {
  const set = new Set(Array.isArray(tools) ? tools : [])
  return TIMELINE_TOOLS.every(name => set.has(name))
}

function hasNoTimelineTools(tools) {
  const set = new Set(Array.isArray(tools) ? tools : [])
  return TIMELINE_TOOLS.every(name => !set.has(name))
}

export function evaluateTimelineIsolation(obs) {
  const ord = obs?.ordinary ?? {}
  const pub = obs?.managedPublicOnly ?? {}
  const claim = obs?.managedInstallationClaim ?? {}
  const hist = obs?.managedHistorical ?? {}

  const checks = [
    {
      id: 'T01',
      description: 'Ordinary session keeps full Timeline planning, tools, reminders, priority notices, Todo mask, and history readability',
      pass:
        ord.hasPlanningPrompt === true &&
        ord.hasStateContext === true &&
        ord.hasMaintenanceReminder === true &&
        hasAllTimelineTools(ord.visibleTimelineTools) &&
        ord.treeCreated === true &&
        ord.todoWriteBlockedByTimeline === true &&
        ord.priorityNoticeInjected === true &&
        ord.historyReadable === true,
      evidence: ord,
    },
    {
      id: 'T02',
      description: 'Managed session (public systemPrompt + tools only) hides planning prompt/context/reminders and blocks Timeline tools while preserving history',
      pass:
        pub.hasPlanningPrompt === false &&
        pub.hasStateContext === false &&
        pub.hasMaintenanceReminder === false &&
        hasNoTimelineTools(pub.visibleTimelineTools) &&
        pub.timelineToolCallBlocked === true &&
        pub.historyReadable === true,
      evidence: pub,
    },
    {
      id: 'T03',
      description: 'Managed session (with scoped timeline/installation claim) additionally stops Timeline Todo mask and priority notice injection while preserving history',
      pass:
        claim.hasPlanningPrompt === false &&
        claim.hasStateContext === false &&
        claim.hasMaintenanceReminder === false &&
        hasNoTimelineTools(claim.visibleTimelineTools) &&
        claim.timelineToolCallBlocked === true &&
        claim.todoWriteBlockedByTimeline === false &&
        claim.priorityNoticeInjected === false &&
        claim.historyReadable === true,
      evidence: claim,
    },
    {
      id: 'T04',
      description: 'Historical session transitioning to managed mode withdraws planning guidance, suppresses state/reminders/tools/priority notices, and preserves saved tree readability',
      pass:
        hist.beforeHadPlanningPrompt === true &&
        hist.beforeTreeCreated === true &&
        hist.afterPlanningWithdrawn === true &&
        hist.afterHasPlanningPrompt === false &&
        hist.afterHasStateContext === false &&
        hist.afterHasMaintenanceReminder === false &&
        hasNoTimelineTools(hist.afterVisibleTimelineTools) &&
        hist.afterTimelineToolCallBlocked === true &&
        hist.afterPriorityNoticeInjected === false &&
        hist.historyReadableAfter === true,
      evidence: hist,
    },
  ]

  const timed = obs?.timedReport ?? null
  let timedReportCheck = null
  let publicOnlyTimedReportLeak = null
  if (timed !== null) {
    const tWin = timed?.window ?? {}
    const tOrd = timed?.ordinary ?? {}
    const tPub = timed?.managedPublicOnly ?? {}
    const tClaim = timed?.managedInstallationClaim ?? {}
    const tHist = timed?.managedHistorical ?? {}
    const ordPositiveOk =
      tOrd.hadReportEligibleActivity === true &&
      tOrd.reportTriggered === true &&
      tOrd.reportPersisted === true &&
      tOrd.reportSource === 'model' &&
      (tOrd.wireReportRequestCount ?? 0) >= 1 &&
      (tOrd.reportRequestCount ?? 0) >= 1 &&
      (tOrd.reportFailureCount ?? 0) === 0
    const claimSuppressedOk =
      tClaim.hadReportEligibleActivity === true &&
      tClaim.reportTriggered === false &&
      tClaim.reportPersisted === false &&
      (tClaim.wireReportRequestCount ?? 0) === 0 &&
      (tClaim.reportRequestCount ?? 0) === 0 &&
      (tClaim.reportFailureCount ?? 0) === 0
    const histSuppressedOk =
      tHist.hadReportEligibleActivityAfter === true &&
      tHist.reportTriggeredAfter === false &&
      tHist.reportPersistedAfter === false &&
      (tHist.wireReportRequestCountAfter ?? 0) === 0 &&
      (tHist.reportRequestCountAfter ?? 0) === 0 &&
      (tHist.reportFailureCountAfter ?? 0) === 0
    const windowOk = (tWin.elapsedMs ?? 0) >= (tWin.configuredIntervalMs ?? 60000)
    publicOnlyTimedReportLeak =
      tPub.reportTriggered === true ||
      tPub.reportPersisted === true ||
      (tPub.wireReportRequestCount ?? 0) > 0 ||
      (tPub.reportRequestCount ?? 0) > 0 ||
      (tPub.reportFailureCount ?? 0) > 0

    timedReportCheck = {
      id: 'T05',
      description: 'Across at least one real 60s report cycle with report-eligible activity, ordinary control triggers a persisted model report while scoped-claim and transitioned historical sessions emit zero timed report activity',
      pass: windowOk && ordPositiveOk && claimSuppressedOk && histSuppressedOk,
      evidence: timed,
    }
    checks.push(timedReportCheck)
  }

  const publicOnlySufficient =
    checks[1].pass &&
    pub.todoWriteBlockedByTimeline === false &&
    pub.priorityNoticeInjected === false &&
    (publicOnlyTimedReportLeak === null || publicOnlyTimedReportLeak === false)
  const scopedClaimIsolated = checks[2].pass && (timedReportCheck === null || timedReportCheck.pass)
  const allCorePass = checks.every(c => c.pass)

  let verdict = 'not-proven'
  if (allCorePass && publicOnlySufficient) verdict = 'feasible-public-api-only'
  else if (allCorePass && scopedClaimIsolated) verdict = 'feasible-with-scoped-installation-claim'

  return { checks, publicOnlySufficient, scopedClaimIsolated, publicOnlyTimedReportLeak, verdict }
}
