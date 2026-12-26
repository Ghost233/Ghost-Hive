#!/usr/bin/env node
// Isolated end-to-end check for #124: per-repository formal delivery organized by current
// repository owners or the manager. Real plugin entry (apply -> defineTool ->
// hive_organize_repo_delivery), real persisted stores, real Git identities/worktrees and
// local bare remotes, strict synthetic gh loopback (git merge-tree on local bare repos).
// Zero network write and zero real remote write; temp directories are removed on exit.
//
// Rework coverage: persisted sync evidence (params cannot self-attest), ALL same-repo
// trusted plan items, owners never close the main issue (read-only handoff only), and
// write-time rechecks after async verification for former owner, policy tightening and
// paused/disabled space or Hive.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildOwnerDeliveryScene, MANAGER_SESSION, OWNER_ALPHA, OWNER_BETA, OWNER_GAMMA } from '../tests/fixtures/owner-delivery-scene.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN = path.join(REPO, 'plugin/dsh-ghost-hive')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/owner-delivery'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-owner-delivery-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  if (fs.existsSync(outDir)) throw new Error('Use a new evidence directory: ' + outDir)
  fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-owner-delivery-check-' + runId
  const temp2 = temp + '-recheck'
  const checks = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); return Boolean(pass) }
  const record = (name, value) => fs.writeFileSync(path.join(outDir, 'raw', name), JSON.stringify(value, null, 2) + '\n')
  const codeOf = async fn => { try { await fn(); return null } catch (error) { return error?.code ?? error?.message ?? 'NO_CODE' } }

  let scene = null
  let scene2 = null
  try {
    // Main scene: beta's trusted plan item persists a synchronization requirement; its satisfaction
    // can only come from persisted evidence (verified #182 joint evidence here; partner receipts and
    // trusted-plan persisted flags are covered by tests/integration/owner-delivery.test.mjs).
    scene = await buildOwnerDeliveryScene({
      temp, keepTemp: Boolean(args.keepTemp),
      beforeApply: ({ refreshPlan }) => refreshPlan(plan => {
        const item = plan.items.find(entry => entry.number === 81)
        item.syncRequired = true
      }),
    })
    await scene.policy('set global merge manual')
    const main = scene.mainRef
    await scene.policy('set repo:' + scene.alphaKey + ' merge allowlist')
    await scene.policy('allow repo:' + scene.alphaKey + ' merge ' + scene.alphaKey + '@dev')
    await scene.policy('set repo:' + scene.betaKey + ' merge model')
    scene.sceneState.modelDecision = { [scene.alphaKey]: 'allow', [scene.betaKey]: 'allow' }

    // OD01: current owner alpha delivers own repo while manager silent; beta untouched; main open.
    const r1 = await scene.callOrganize({ main }, OWNER_ALPHA)
    const a1 = r1.perRepo.find(item => item.repoKey === scene.alphaKey)
    record('01-owner-alpha-first.json', r1)
    check('OD01', '现任负责人在主管空闲未发言时从本仓发起：alpha 经 #123 策略（allowlist）独立交付，beta 不动，主单保持开放且整体 partial',
      a1?.status === 'delivered' && a1.reused === false && r1.perRepo.length === 1 && r1.closed === false && r1.managerAcceptanceReady === false && r1.awaitingManagerAcceptance === false && r1.overallStatus === 'partial' && scene.mainIssueState() === 'open' && scene.mergeCallsFor('alpha').length === 1 && scene.mergeCallsFor('beta').length === 0,
      { alpha: a1, closed: r1.closed, mainIssueState: scene.mainIssueState() })
    // OD02: cross-repo naming and stale candidate pin are refused with zero new writes.
    const alphaCross = await codeOf(() => scene.callOrganize({ main, repo: 'acme-org/beta' }, OWNER_ALPHA))
    const rStale = await scene.callOrganize({ main, candidate: '0'.repeat(40) }, OWNER_ALPHA)
    const aStale = rStale.perRepo.find(item => item.repoKey === scene.alphaKey)
    check('OD02', '跨仓指定与旧候选 pin 均拒绝且零新增写入',
      alphaCross === 'OWNER_REPO_MISMATCH' && aStale?.status === 'rejected' && aStale.code === 'CANDIDATE_MOVED_SINCE_APPROVAL' && scene.mergeCallsFor('alpha').length === 1,
      { alphaCross, stale: aStale, alphaMerges: scene.mergeCallsFor('alpha').length })

    // OD03: parameter syncSatisfied:true cannot bypass a persisted sync requirement without persisted evidence.
    const rSync = await scene.callOrganize({ main, syncRequired: true, syncSatisfied: true }, OWNER_BETA)
    const betaRecordBefore = scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey })
    const rIncompat = await scene.callOrganize({ main, incompatibilities: [scene.betaKey] }, OWNER_BETA)
    record('03-sync-negative.json', { rSync, rIncompat, betaRecordBefore: betaRecordBefore ?? null })
    check('OD03', '同步要求无落盘证据时即使传 syncSatisfied:true 仍等待（SYNC_REQUIRED_PENDING，零批准零合入）；声明不兼容同样等待（INCOMPATIBLE_PENDING）；已成功 alpha 不重放',
      rSync.perRepo.find(i => i.repoKey === scene.betaKey)?.status === 'waiting' && rSync.perRepo.find(i => i.repoKey === scene.betaKey)?.code === 'SYNC_REQUIRED_PENDING' && rIncompat.perRepo.find(i => i.repoKey === scene.betaKey)?.status === 'waiting' && rIncompat.perRepo.find(i => i.repoKey === scene.betaKey)?.code === 'INCOMPATIBLE_PENDING' && betaRecordBefore === undefined && scene.mergeCallsFor('beta').length === 0 && scene.mergeCallsFor('alpha').length === 1,
      { sync: rSync.perRepo, incompat: rIncompat.perRepo, betaRecord: betaRecordBefore ?? null })

    // OD04: #182 pre-merge joint gate via production register + handback tools; verified joint evidence
    // also satisfies the persisted sync requirement.
    await scene.tool('hive_register_joint').execute({ main, jointId: 'J-PRE', summary: '前置跨仓联验', repos: [scene.alphaKey, scene.betaKey], phase: 'pre-merge' }, scene.execAs(MANAGER_SESSION))
    await scene.tool('hive_register_joint').execute({ main, jointId: 'J-POST', summary: '后置跨仓联验', repos: [scene.alphaKey, scene.betaKey], phase: 'post-delivery' }, scene.execAs(MANAGER_SESSION))
    await scene.policy('set repo:' + scene.betaKey + ' merge allowlist')
    await scene.policy('allow repo:' + scene.betaKey + ' merge ' + scene.betaKey + '@dev')
    await scene.tool('hive_record_joint_evidence').execute({ main, jointId: 'J-PRE', repo: scene.alphaKey, command: 'joint-test', exitCode: 0, commit: scene.repos.alpha.candidate.headCommit }, scene.execAs(OWNER_ALPHA))
    const rJointMissing = await scene.callOrganize({ main }, OWNER_BETA)
    await scene.tool('hive_record_joint_evidence').execute({ main, jointId: 'J-PRE', repo: scene.betaKey, command: 'joint-test', exitCode: 0, commit: '0'.repeat(40) }, scene.execAs(MANAGER_SESSION))
    const rJointStale = await scene.callOrganize({ main }, OWNER_BETA)
    await scene.tool('hive_record_joint_evidence').execute({ main, jointId: 'J-PRE', repo: scene.betaKey, command: 'joint-test', exitCode: 0, commit: scene.repos.beta.candidate.headCommit }, scene.execAs(OWNER_BETA))
    const rBetaDelivered = await scene.callOrganize({ main }, OWNER_BETA)
    const betaRow = rBetaDelivered.perRepo.find(i => i.repoKey === scene.betaKey)
    check('OD04', '前置联验证据缺失或仅绑定旧版本时本仓等待（JOINT_EVIDENCE_REQUIRED）；双方当前候选证据齐全后 beta 交付且同步满足来自落盘联验证据',
      rJointMissing.perRepo.find(i => i.repoKey === scene.betaKey)?.code === 'JOINT_EVIDENCE_REQUIRED' && rJointStale.perRepo.find(i => i.repoKey === scene.betaKey)?.code === 'JOINT_EVIDENCE_REQUIRED' && betaRow?.status === 'delivered' && Array.isArray(betaRow?.syncEvidence) && betaRow.syncEvidence.includes('joint-evidence:J-PRE') && scene.mergeCallsFor('beta').length === 1,
      { missing: rJointMissing.perRepo, stale: rJointStale.perRepo, delivered: rBetaDelivered.perRepo })

    // OD05: post-delivery joint keeps whole main pending; owners cannot close; replays never merge again.
    const rOwnerPending = await scene.callOrganize({ main }, OWNER_ALPHA)
    const rReplay = await scene.callOrganize({ main }, MANAGER_SESSION)
    const replayAlpha = rReplay.perRepo.find(i => i.repoKey === scene.alphaKey)
    const replayBeta = rReplay.perRepo.find(i => i.repoKey === scene.betaKey)
    record('05-pending-joint.json', { rOwnerPending, rReplay })
    check('OD05', '后置联验未完成时保留整体待验（postDeliveryPending=true / pending-joint / 主单 open），负责人不能关主单，已成功仓只读核实不重放',
      rOwnerPending.closed === false && rOwnerPending.managerAcceptanceReady === false && rOwnerPending.awaitingManagerAcceptance === false && rOwnerPending.postDeliveryPending === true && rOwnerPending.overallStatus === 'pending-joint' && rReplay.closed === false && rReplay.postDeliveryPending === true && rReplay.overallStatus === 'pending-joint' && replayAlpha?.reused === true && replayBeta?.reused === true && scene.mainIssueState() === 'open' && scene.closeMainCalls().length === 0 && scene.mergeCallsFor('alpha').length === 1 && scene.mergeCallsFor('beta').length === 1,
      { ownerPending: { closed: rOwnerPending.closed, awaiting: rOwnerPending.awaitingManagerAcceptance, pending: rOwnerPending.postDeliveryPending, status: rOwnerPending.overallStatus }, replay: { alpha: replayAlpha, beta: replayBeta } })

    // OD06: post evidence complete -> owner only hands off; manager closes once into manager-acceptance.
    for (const [rk, name] of [[scene.alphaKey, 'alpha'], [scene.betaKey, 'beta']]) {
      await scene.tool('hive_record_joint_evidence').execute({ main, jointId: 'J-POST', repo: rk, command: 'post-e2e', exitCode: 0, commit: scene.repos[name].candidate.headCommit }, scene.execAs(MANAGER_SESSION))
    }
    const rOwnerHandoff = await scene.callOrganize({ main }, OWNER_ALPHA)
    record('06-owner-handoff.json', rOwnerHandoff)
    const ownerHandoffOk = rOwnerHandoff.closed === false && rOwnerHandoff.managerAcceptanceReady === false && rOwnerHandoff.awaitingManagerAcceptance === true && rOwnerHandoff.overallStatus === 'awaiting-manager-acceptance' && rOwnerHandoff.postDeliveryPending === false && scene.closeMainCalls().length === 0 && scene.mainIssueState() === 'open'
    const rSettled = await scene.callOrganize({ main }, MANAGER_SESSION)
    const rRepeat = await scene.callOrganize({ main }, MANAGER_SESSION)
    record('07-manager-settle.json', rSettled)
    check('OD06', '后置联验证据补齐后负责人只读交接（awaiting-manager-acceptance，主单仍 open，零关单）；主管核实后关主单仅一次进入 manager-acceptance，重复调用不重放',
      ownerHandoffOk && rSettled.closed === true && rSettled.managerAcceptanceReady === true && rSettled.awaitingManagerAcceptance === false && rSettled.overallStatus === 'manager-acceptance' && rSettled.settled === true && rRepeat.closed === true && scene.mainIssueState() === 'closed' && scene.closeMainCalls().length === 1 && scene.mergeCallsFor('alpha').length === 1 && scene.mergeCallsFor('beta').length === 1,
      { ownerHandoff: { closed: rOwnerHandoff.closed, awaiting: rOwnerHandoff.awaitingManagerAcceptance, status: rOwnerHandoff.overallStatus }, settled: { closed: rSettled.closed, managerAcceptanceReady: rSettled.managerAcceptanceReady, status: rSettled.overallStatus }, closeCalls: scene.closeMainCalls().length })

    // OD07: authority failure paths (manager busy/queue/pending, subagent, non-current session).
    scene.sceneState.managerState = { running: true }
    const cBusy = await codeOf(() => scene.callOrganize({ main }, OWNER_ALPHA))
    scene.sceneState.managerState = { running: false, queue: [{ requestId: 'q' }] }
    const cQueue = await codeOf(() => scene.callOrganize({ main }, OWNER_ALPHA))
    scene.sceneState.managerState = { running: false }
    const cSub = await codeOf(() => scene.tool('hive_organize_repo_delivery').execute({ main }, { agent: { id: OWNER_ALPHA, session: { header: { origin: 'subagent' } } }, signal: new AbortController().signal }))
    const cStranger = await codeOf(() => scene.callOrganize({ main }, 'old-or-unregistered-session'))
    check('OD07', '主管忙/排队、subagent、非现任会话全部在核权阶段拒绝（零合入零关单新增）',
      cBusy === 'MANAGER_NOT_IDLE' && cQueue === 'MANAGER_NOT_IDLE' && cSub === 'MAIN_SESSION_REQUIRED' && cStranger === 'CALLER_NOT_AUTHORIZED' && scene.closeMainCalls().length === 1 && scene.mergeCallsFor('alpha').length === 1 && scene.mergeCallsFor('beta').length === 1,
      { cBusy, cQueue, cSub, cStranger })

    // OD08: checkouts read-only, offline guard, npm pack includes module.
    const checkoutOk = await scene.assertCheckoutReadOnly()
    const refusals = scene.networkRefusals()
    const packCache = path.join(scene.temp, 'npm-cache')
    const pack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: PLUGIN, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, npm_config_cache: packCache } }))
    const entry = Array.isArray(pack) ? pack[0] : Object.values(pack)[0]
    const packFiles = entry?.files?.map(file => file.path) ?? []
    const packed = packFiles.includes('lib/integration/owner-delivery.js')
    check('OD08', '绑定 checkout 与主分支工作树保持只读、零网络 URL 拦截、npm pack 打包清单包含新模块',
      checkoutOk === true && refusals.length === 0 && packed === true,
      { checkoutOk, networkRefusals: refusals.length, packed })

    // ---- Second isolated scene: write-time rechecks after async verification and ALL-item gates ----
    scene2 = await buildOwnerDeliveryScene({
      temp: temp2, keepTemp: Boolean(args.keepTemp), businessNames: ['alpha', 'beta', 'gamma'],
      beforeApply: ({ refreshPlan, repos }) => refreshPlan(plan => {
        const extra = (name, number, fields) => ({
          key: repos[name].repoKey + '#' + number, repoKey: repos[name].repoKey, owner: 'acme-org', repo: name, number,
          relation: 'child', title: name + ' 第二项 ' + number, state: 'OPEN', url: 'https://github.com/acme-org/' + name + '/issues/' + number,
          ownerIdentity: null, role: 'child', included: true, readiness: null, missing: [], reason: null,
          dependencies: [], dependenciesMissing: [], executableScope: null, ...fields,
        })
        plan.items.push(extra('beta', 82, { incompatible: true, incompatibleReason: 'beta 第二项接口不兼容' }))
        plan.items.push(extra('gamma', 92, { syncRequired: true }))
      }),
    })
    const main2 = scene2.mainRef
    await scene2.policy('set global merge manual')
    await scene2.policy('set repo:' + scene2.alphaKey + ' merge model')
    await scene2.policy('set repo:' + scene2.betaKey + ' merge allowlist')
    await scene2.policy('allow repo:' + scene2.betaKey + ' merge ' + scene2.betaKey + '@dev')
    await scene2.policy('set repo:' + scene2.repos.gamma.repoKey + ' merge allowlist')
    await scene2.policy('allow repo:' + scene2.repos.gamma.repoKey + ' merge ' + scene2.repos.gamma.repoKey + '@dev')
    scene2.sceneState.modelDecision = { [scene2.alphaKey]: 'allow' }
    const alpha2Record = () => scene2.readMainStore().getActiveByRepo({ spaceId: scene2.spaceId, mainKey: scene2.repos.service.repoKey, mainNumber: 60, repoKey: scene2.alphaKey })

    // OD09: former owner (removed from bound workspace during async model evaluation) -> rejected before approval write.
    let revokedOnce = false
    scene2.sceneState.beforeModelReply = async () => { if (revokedOnce) return; revokedOnce = true; scene2.revokeSession(OWNER_ALPHA) }
    const cRevoke = await codeOf(() => scene2.callOrganize({ main: main2 }, OWNER_ALPHA))
    scene2.restoreSession(OWNER_ALPHA)
    check('OD09', '异步核实期间旧负责人失效：写前复核拒绝（OWNER_WORKSPACE_MISMATCH），零批准登记零封条零合入',
      revokedOnce === true && cRevoke === 'OWNER_WORKSPACE_MISMATCH' && alpha2Record() === undefined && scene2.mergeCallsFor('alpha').length === 0,
      { cRevoke, record: alpha2Record() ?? null, merges: scene2.mergeCallsFor('alpha').length })

    // OD10: policy tightened during async model evaluation -> rejected before approval write.
    let tightenedOnce = false
    scene2.sceneState.beforeModelReply = async () => { if (tightenedOnce) return; tightenedOnce = true; await scene2.policy('forbid repo:' + scene2.alphaKey + ' merge') }
    const rTighten = await scene2.callOrganize({ main: main2 }, OWNER_ALPHA)
    const tightenRow = rTighten.perRepo.find(row => row.repoKey === scene2.alphaKey)
    await scene2.policy('unforbid repo:' + scene2.alphaKey + ' merge')
    check('OD10', '异步核实期间策略收紧为禁止：写前同步复核拒绝（held / MERGE_FORBIDDEN_BY_POLICY），零批准登记零封条零合入',
      tightenedOnce === true && tightenRow?.status === 'held' && tightenRow?.code === 'MERGE_FORBIDDEN_BY_POLICY' && alpha2Record() === undefined && scene2.mergeCallsFor('alpha').length === 0,
      { tightenRow, record: alpha2Record() ?? null, merges: scene2.mergeCallsFor('alpha').length })

    // OD11: space paused during async model evaluation -> write-time SPACE_NOT_ACTIVE; resume then deliver normally.
    let pausedOnce = false
    scene2.sceneState.beforeModelReply = async () => { if (pausedOnce) return; pausedOnce = true; await scene2.pauseSpace('mid-async pause') }
    const cPaused = await codeOf(() => scene2.callOrganize({ main: main2 }, OWNER_ALPHA))
    const pausedRecord = alpha2Record()
    await scene2.resumeSpace()
    scene2.sceneState.beforeModelReply = null
    const rResumed = await scene2.callOrganize({ main: main2 }, OWNER_ALPHA)
    const resumedRow = rResumed.perRepo.find(row => row.repoKey === scene2.alphaKey)
    check('OD11', '异步核实期间空间暂停：写前生命周期复核拒绝（SPACE_NOT_ACTIVE），零批准零合入；恢复后正常交付，证明此前零写入',
      pausedOnce === true && cPaused === 'SPACE_NOT_ACTIVE' && pausedRecord === undefined && resumedRow?.status === 'delivered' && rResumed.overallStatus === 'partial' && rResumed.closed === false && rResumed.managerAcceptanceReady === false && scene2.mergeCallsFor('alpha').length === 1 && scene2.closeMainCalls().length === 0,
      { cPaused, pausedRecord: pausedRecord ?? null, resumed: resumedRow, overallStatus: rResumed.overallStatus, merges: scene2.mergeCallsFor('alpha').length })

    // OD12: ALL same-repo trusted plan items checked (requirements on the SECOND item of beta/gamma apply).
    const rBetaSecond = await scene2.callOrganize({ main: main2 }, OWNER_BETA)
    const rGammaSecond = await scene2.callOrganize({ main: main2 }, OWNER_GAMMA)
    const betaRow2 = rBetaSecond.perRepo.find(row => row.repoKey === scene2.betaKey)
    const gammaRow2 = rGammaSecond.perRepo.find(row => row.repoKey === scene2.repos.gamma.repoKey)
    check('OD12', '同仓全部可信计划项都检查：第二项声明不兼容/同步要求的 beta 与 gamma 均等待（非首项也生效），已成功 alpha 不重放',
      betaRow2?.status === 'waiting' && betaRow2?.code === 'INCOMPATIBLE_PENDING' && gammaRow2?.status === 'waiting' && gammaRow2?.code === 'SYNC_REQUIRED_PENDING' && scene2.mergeCallsFor('beta').length === 0 && scene2.mergeCallsFor('gamma').length === 0 && scene2.mergeCallsFor('alpha').length === 1 && scene2.closeMainCalls().length === 0,
      { beta: betaRow2, gamma: gammaRow2, merges: { alpha: scene2.mergeCallsFor('alpha').length, beta: scene2.mergeCallsFor('beta').length, gamma: scene2.mergeCallsFor('gamma').length } })

    record('checks.json', { runId, checks })
    for (const item of checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
    const failed = checks.filter(item => !item.pass)
    if (failed.length > 0) throw new Error('failed checks: ' + failed.map(item => item.id).join(','))
    process.stdout.write('owner delivery check passed: ' + checks.length + '/' + checks.length + '\n')
    return 0
  } finally {
    if (scene) await scene.cleanup()
    if (scene2) await scene2.cleanup()
    if (!args.keepTemp) {
      for (const dir of [temp, temp2]) if (dir.startsWith('/tmp/ghost-hive-owner-delivery-check-')) fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

main().then(code => process.exit(code)).catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1) })
