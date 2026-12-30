import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateTimelineIsolation } from '../scripts/lib/timeline-isolation-eval.mjs'

function baseObs() {
  return {
    hostVersion: '0.4.0-rc.1',
    timelineVersion: '0.4.0-rc.1',
    ordinary: {
      hasPlanningPrompt: true,
      hasStateContext: true,
      hasMaintenanceReminder: true,
      visibleTimelineTools: ['timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree'],
      treeCreated: true,
      todoWriteBlockedByTimeline: true,
      priorityNoticeInjected: true,
      historyReadable: true,
    },
    managedPublicOnly: {
      hasPlanningPrompt: false,
      hasStateContext: false,
      hasMaintenanceReminder: false,
      visibleTimelineTools: [],
      timelineToolCallBlocked: true,
      todoWriteBlockedByTimeline: true,
      priorityNoticeInjected: true,
      historyReadable: true,
    },
    managedInstallationClaim: {
      hasPlanningPrompt: false,
      hasStateContext: false,
      hasMaintenanceReminder: false,
      visibleTimelineTools: [],
      timelineToolCallBlocked: true,
      todoWriteBlockedByTimeline: false,
      priorityNoticeInjected: false,
      historyReadable: true,
    },
    managedHistorical: {
      beforeHadPlanningPrompt: true,
      beforeTreeCreated: true,
      afterPlanningWithdrawn: true,
      afterHasPlanningPrompt: false,
      afterHasStateContext: false,
      afterHasMaintenanceReminder: false,
      afterVisibleTimelineTools: [],
      afterTimelineToolCallBlocked: true,
      afterPriorityNoticeInjected: false,
      historyReadableAfter: true,
    },
  }
}

test('evaluates public-only as partial when priority notice or todo mask leaks', () => {
  const result = evaluateTimelineIsolation(baseObs())
  assert.equal(result.checks.find(c => c.id === 'T01')?.pass, true)
  assert.equal(result.checks.find(c => c.id === 'T02')?.pass, true)
  assert.equal(result.checks.find(c => c.id === 'T03')?.pass, true)
  assert.equal(result.checks.find(c => c.id === 'T04')?.pass, true)
  assert.equal(result.publicOnlySufficient, false)
  assert.equal(result.scopedClaimIsolated, true)
  assert.equal(result.verdict, 'feasible-with-scoped-installation-claim')
})

test('reports public-only sufficient only if neither priority notice nor todo mask leaks', () => {
  const obs = baseObs()
  obs.managedPublicOnly.todoWriteBlockedByTimeline = false
  obs.managedPublicOnly.priorityNoticeInjected = false
  const result = evaluateTimelineIsolation(obs)
  assert.equal(result.publicOnlySufficient, true)
  assert.equal(result.verdict, 'feasible-public-api-only')
})

test('marks verdict unverified/blocked if ordinary session loses Timeline or history breaks', () => {
  const obs = baseObs()
  obs.ordinary.hasPlanningPrompt = false
  obs.managedHistorical.historyReadableAfter = false
  const result = evaluateTimelineIsolation(obs)
  assert.equal(result.checks.find(c => c.id === 'T01')?.pass, false)
  assert.equal(result.checks.find(c => c.id === 'T04')?.pass, false)
  assert.equal(result.verdict, 'not-proven')
})

function baseTimedReport() {
  return {
    window: { configuredIntervalMs: 60000, elapsedMs: 68500, holdMs: 68000 },
    ordinary: {
      hadReportEligibleActivity: true,
      reportTriggered: true,
      reportPersisted: true,
      reportSource: 'model',
      wireReportRequestCount: 1,
      reportRequestCount: 1,
      reportFailureCount: 0,
    },
    managedPublicOnly: {
      hadReportEligibleActivity: true,
      reportTriggered: true,
      reportPersisted: true,
      reportSource: 'model',
      wireReportRequestCount: 1,
      reportRequestCount: 1,
      reportFailureCount: 0,
    },
    managedInstallationClaim: {
      hadReportEligibleActivity: true,
      reportTriggered: false,
      reportPersisted: false,
      wireReportRequestCount: 0,
      reportRequestCount: 0,
      reportFailureCount: 0,
    },
    managedHistorical: {
      hadReportEligibleActivityAfter: true,
      reportTriggeredAfter: false,
      reportPersistedAfter: false,
      wireReportRequestCountAfter: 0,
      reportRequestCountAfter: 0,
      reportFailureCountAfter: 0,
    },
  }
}

test('passes T05 when ordinary control triggers a real 60s model report and managed sessions suppress it', () => {
  const obs = baseObs()
  obs.timedReport = baseTimedReport()
  const result = evaluateTimelineIsolation(obs)
  assert.equal(result.checks.find(c => c.id === 'T05')?.pass, true)
  assert.equal(result.publicOnlyTimedReportLeak, true)
  assert.equal(result.publicOnlySufficient, false)
  assert.equal(result.scopedClaimIsolated, true)
  assert.equal(result.verdict, 'feasible-with-scoped-installation-claim')
})

test('marks verdict not-proven if ordinary timed report positive control did not trigger', () => {
  const obs = baseObs()
  obs.timedReport = baseTimedReport()
  obs.timedReport.ordinary.reportTriggered = false
  obs.timedReport.ordinary.reportPersisted = false
  obs.timedReport.ordinary.wireReportRequestCount = 0
  obs.timedReport.ordinary.reportRequestCount = 0
  const result = evaluateTimelineIsolation(obs)
  assert.equal(result.checks.find(c => c.id === 'T05')?.pass, false)
  assert.equal(result.scopedClaimIsolated, false)
  assert.equal(result.verdict, 'not-proven')
})

test('marks verdict not-proven if managed-claim or historical session leaks timed report activity', () => {
  const obs1 = baseObs()
  obs1.timedReport = baseTimedReport()
  obs1.timedReport.managedInstallationClaim.reportRequestCount = 1
  assert.equal(evaluateTimelineIsolation(obs1).checks.find(c => c.id === 'T05')?.pass, false)
  assert.equal(evaluateTimelineIsolation(obs1).verdict, 'not-proven')

  const obs2 = baseObs()
  obs2.timedReport = baseTimedReport()
  obs2.timedReport.managedHistorical.wireReportRequestCountAfter = 1
  assert.equal(evaluateTimelineIsolation(obs2).checks.find(c => c.id === 'T05')?.pass, false)
  assert.equal(evaluateTimelineIsolation(obs2).verdict, 'not-proven')
})

test('marks verdict not-proven if elapsed window is under 60s or managed session lacked eligible activity', () => {
  const obs1 = baseObs()
  obs1.timedReport = baseTimedReport()
  obs1.timedReport.window.elapsedMs = 59000
  assert.equal(evaluateTimelineIsolation(obs1).checks.find(c => c.id === 'T05')?.pass, false)

  const obs2 = baseObs()
  obs2.timedReport = baseTimedReport()
  obs2.timedReport.managedInstallationClaim.hadReportEligibleActivity = false
  assert.equal(evaluateTimelineIsolation(obs2).checks.find(c => c.id === 'T05')?.pass, false)
})
