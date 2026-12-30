// Deterministic OpenAI Chat Completions handler for Ghost Hive G8 review & adjudication checks.
// Triggered only after Phase 6 of scripts/run-277-combined-host.mjs via explicit markers:
//   - [HIVE-277-DEV-CANDIDATE]  -> dev creates initial clean Git commit c1 & runs real [HIVE-TEST]
//   - [HIVE-REVIEW]             -> independent reviewer reads verified test ref & submits round
//   - [HIVE-REVIEW-FIX ...]     -> dev commits fix c2/c3, runs real [HIVE-TEST], calls hive_resubmit_review
//   - [HIVE-ADJUDICATION]       -> independent read-only adjudicator submits ruling from real ledger
//   - [HIVE-277-LINEAGE-FORK-NEGATIVE] -> immediate text response for native lineage fork child

const REVIEW_AXES = [
  'requirements',
  'scope',
  'acceptance-evidence',
  'standards',
  'duplicate-implementation',
  'regression',
]

function parseWorktree(text) {
  const tagged = text.match(/worktree=([^\s]+)/)?.[1]
  if (tagged) return tagged.trim()
  const chinese = text.match(/在原工作树\s+([^（\n]+?)（分支/)?.[1]
  if (chinese) return chinese.trim()
  return null
}

function parseNativeTestRefs(outputs) {
  const refs = []
  for (const out of outputs) {
    const re = /nativeSeq=(\d+)\s+commandDigest=([a-f0-9]+)\s+exitCode=(\d+)/gi
    let m
    while ((m = re.exec(out)) !== null) {
      refs.push({
        nativeSeq: Number(m[1]),
        commandDigest: m[2],
        exitCode: Number(m[3]),
      })
    }
  }
  return refs
}

function parseReviewHeader(text) {
  const reviewId = text.match(/审查登记\s+([^，,\s]+)/)?.[1]?.trim() ?? null
  const round = Number(text.match(/第\s*(\d+)\s*轮/)?.[1] ?? 0)
  return { reviewId, round }
}

function parseReviewFixHeader(text) {
  const reviewId = text.match(/review=([^\s\]]+)/)?.[1]?.trim() ?? null
  const round = Number(text.match(/round=(\d+)\/\d+/)?.[1] ?? 0)
  const repair = Number(text.match(/repair=(\d+)\/\d+/)?.[1] ?? 0)
  return { reviewId, round, repair }
}

function parseAdjudicationHeader(text) {
  const reviewId = text.match(/审查登记\s+([^，,\s]+)/)?.[1]?.trim() ?? null
  const adjudicationId = text.match(/仲裁登记\s+([^。，,\s]+)/)?.[1]?.trim() ?? null
  let lastRound = 0
  let lastFindingId = null
  const roundBlocks = text.split(/(?=第\s*\d+\s*轮\s*·)/)
  for (const block of roundBlocks) {
    const rm = block.match(/^第\s*(\d+)\s*轮\s*·/)
    if (!rm) continue
    const rNum = Number(rm[1])
    const fm = block.match(/\n\s+\[([^\]]+)\]\s+[a-z-]+\s*·/)
    if (rNum >= lastRound && fm) {
      lastRound = rNum
      lastFindingId = fm[1].trim()
    }
  }
  return { reviewId, adjudicationId, lastRound, lastFindingId }
}

function buildAxes(round, commit) {
  const axes = {}
  for (const key of REVIEW_AXES) {
    axes[key] = {
      checked: true,
      evidence: `G8 受控验收第 ${round} 轮已核查 ${key}（候选 ${commit ?? 'unknown'}）`,
    }
  }
  return axes
}

function findReviewTrigger(messages, textOf) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue
    const txt = textOf(messages[i].content)
    if (txt.includes('[HIVE-277-LINEAGE-FORK-NEGATIVE]')) {
      return { kind: 'lineage-fork-negative', index: i, text: txt }
    }
    if (txt.includes('[HIVE-ADJUDICATION]')) {
      return { kind: 'adjudication', index: i, text: txt }
    }
    if (txt.includes('[HIVE-REVIEW-FIX ')) {
      return { kind: 'review-fix', index: i, text: txt }
    }
    if (txt.includes('[HIVE-REVIEW]')) {
      return { kind: 'review', index: i, text: txt }
    }
    if (txt.includes('[HIVE-277-DEV-CANDIDATE]')) {
      return { kind: 'dev-candidate', index: i, text: txt }
    }
  }
  return null
}

function findLatestUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return i
  }
  return -1
}

function calledToolsSinceIdx(messages, startIdx) {
  const names = []
  for (let i = startIdx + 1; i < messages.length; i += 1) {
    const m = messages[i]
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function?.name) names.push(tc.function.name)
      }
    }
  }
  return names
}

function toolOutputsSinceIdx(messages, startIdx) {
  const texts = []
  for (let i = startIdx + 1; i < messages.length; i += 1) {
    if (messages[i]?.role === 'tool') texts.push(messages[i].content)
  }
  return texts
}

function bashToolName(tools) {
  if (tools.includes('bash')) return 'bash'
  if (tools.includes('shell')) return 'shell'
  return 'bash'
}

export function decideReview(body, { seq, messages, tools, textOf }) {
  const trigger = findReviewTrigger(messages, textOf)
  if (!trigger) return null
  const latestUserIdx = findLatestUserIndex(messages)
  if (latestUserIdx !== trigger.index) {
    // A newer non-review user trigger arrived after this review trigger; let the main mock handle it.
    const newer = textOf(messages[latestUserIdx]?.content ?? '')
    if (newer.includes('[HIVE-DISPATCH issue=') || newer.includes('[ghost-hive-participation]') || newer.includes('[HIVE-277-COMBINED-HANDOFF]') || newer.includes('[HIVE-277-PLAIN-PROBE]') || newer.trim() === '继续 Hive 调度') {
      return null
    }
  }

  const called = calledToolsSinceIdx(messages, trigger.index)
  const outputs = toolOutputsSinceIdx(messages, trigger.index).map(textOf)

  if (trigger.kind === 'lineage-fork-negative') {
    return { kind: 'text', role: 'lineage-fork-negative', text: 'LINEAGE_FORK_CHILD_OK' }
  }

  if (trigger.kind === 'dev-candidate') {
    const worktree = parseWorktree(trigger.text)
    const bt = bashToolName(tools)
    const bashCalls = called.filter(n => n === bt).length
    if (bashCalls === 0) {
      return {
        kind: 'tool_call',
        role: 'developer:g8-seed',
        name: bt,
        args: {
          description: 'Commit initial G8 candidate c1',
          workdir: worktree,
          command: 'printf "candidate=1\\nissue=12\\n" > g8-candidate.txt && git add g8-candidate.txt && git commit -m "feat(g8): candidate round 1"',
        },
        callId: 'call_g8_seed_commit_' + seq,
      }
    }
    if (bashCalls === 1) {
      return {
        kind: 'tool_call',
        role: 'developer:g8-seed',
        name: bt,
        args: {
          description: '[HIVE-TEST] verify g8 candidate c1',
          workdir: worktree,
          command: '# [HIVE-TEST]\ntest -f g8-candidate.txt && grep -q "candidate=1" g8-candidate.txt && echo G8_TEST_PASS_C1',
        },
        callId: 'call_g8_seed_test_' + seq,
      }
    }
    return { kind: 'text', role: 'developer:g8-seed', text: 'DEV_CANDIDATE_READY:c1' }
  }

  if (trigger.kind === 'review') {
    const { reviewId, round } = parseReviewHeader(trigger.text)
    if (!reviewId || round < 1) {
      return { kind: 'text', role: 'reviewer:g8', text: 'REVIEW_HEADER_PARSE_FAILED' }
    }
    if (!tools.includes('hive_submit_review_round') && !called.includes('hive_tools')) {
      return {
        kind: 'tool_call',
        role: 'reviewer:g8:r' + round,
        name: 'hive_tools',
        args: { group: 'review' },
        callId: 'call_g8_rev_tools_' + seq,
      }
    }
    if (!called.includes('hive_read_review')) {
      return {
        kind: 'tool_call',
        role: 'reviewer:g8:r' + round,
        name: 'hive_read_review',
        args: { reviewId },
        callId: 'call_g8_rev_read_' + seq,
      }
    }
    if (!called.includes('hive_submit_review_round')) {
      const refs = parseNativeTestRefs(outputs)
      const commit = outputs.map(o => o.match(/候选\s+([0-9a-f]{7,64})/i)?.[1]).find(Boolean) ?? null
      const tests = refs.length > 0
        ? [{ nativeSeq: refs.at(-1).nativeSeq, commandDigest: refs.at(-1).commandDigest, exitCode: refs.at(-1).exitCode, summary: `G8 candidate round ${round} native test` }]
        : []
      return {
        kind: 'tool_call',
        role: 'reviewer:g8:r' + round,
        ...(round === 1 ? { holdGate: 'g8-r1-submit' } : {}),
        ...(round === 2 ? { holdGate: 'g8-r2-submit' } : {}),
        name: 'hive_submit_review_round',
        args: {
          reviewId,
          axes: buildAxes(round, commit),
          findings: [
            {
              category: 'spec-deviation',
              summary: `G8 受控验收第 ${round} 轮正式不通过（候选 ${commit ?? 'unknown'}）`,
              evidence: `独立审查对照 g8-candidate.txt 第 ${round} 轮候选提交，仍保留阻断问题用于验证连续三次正式失败只触发一次仲裁。`,
              location: 'g8-candidate.txt',
            },
          ],
          tests,
          scope: [`G8 独立审查第 ${round} 轮（候选 ${commit ?? 'unknown'}）`],
          uncovered: ['真实远端 GitHub PR 合并与真机测试未在本夹具执行'],
          nextSteps: [round >= 3 ? '触发唯一一次独立只读仲裁' : '交回原执行者在同一工作树提交修复候选'],
          basis: `G8 第 ${round} 轮正式审查登记`,
        },
        callId: 'call_g8_rev_submit_' + seq,
      }
    }
    return { kind: 'text', role: 'reviewer:g8:r' + round, text: 'REVIEW_ROUND_SUBMITTED:' + round }
  }

  if (trigger.kind === 'review-fix') {
    const { reviewId, round } = parseReviewFixHeader(trigger.text)
    const nextCandidate = round + 1
    const worktree = parseWorktree(trigger.text)
    const bt = bashToolName(tools)
    const bashCalls = called.filter(n => n === bt).length
    if (bashCalls === 0) {
      return {
        kind: 'tool_call',
        role: 'developer:g8-fix:r' + round,
        ...(round === 1 ? { holdGate: 'g8-fix1-commit' } : {}),
        name: bt,
        args: {
          description: `Commit G8 fix candidate c${nextCandidate}`,
          workdir: worktree,
          command: `printf "candidate=${nextCandidate}\\nissue=12\\nfixFromRound=${round}\\n" > g8-candidate.txt && git add g8-candidate.txt && git commit -m "fix(g8): candidate round ${nextCandidate}"`,
        },
        callId: 'call_g8_fix_commit_' + seq,
      }
    }
    if (bashCalls === 1) {
      return {
        kind: 'tool_call',
        role: 'developer:g8-fix:r' + round,
        name: bt,
        args: {
          description: `[HIVE-TEST] verify g8 candidate c${nextCandidate}`,
          workdir: worktree,
          command: `# [HIVE-TEST]\ntest -f g8-candidate.txt && grep -q "candidate=${nextCandidate}" g8-candidate.txt && echo G8_TEST_PASS_C${nextCandidate}`,
        },
        callId: 'call_g8_fix_test_' + seq,
      }
    }
    if (!tools.includes('hive_resubmit_review') && !called.includes('hive_tools')) {
      return {
        kind: 'tool_call',
        role: 'developer:g8-fix:r' + round,
        name: 'hive_tools',
        args: { group: 'followup' },
        callId: 'call_g8_fix_tools_' + seq,
      }
    }
    if (!called.includes('hive_resubmit_review')) {
      return {
        kind: 'tool_call',
        role: 'developer:g8-fix:r' + round,
        name: 'hive_resubmit_review',
        args: { reviewId },
        callId: 'call_g8_fix_resubmit_' + seq,
      }
    }
    return { kind: 'text', role: 'developer:g8-fix:r' + round, text: 'DEV_RESUBMITTED_ROUND:' + nextCandidate }
  }

  if (trigger.kind === 'adjudication') {
    const { reviewId, adjudicationId, lastRound, lastFindingId } = parseAdjudicationHeader(trigger.text)
    if (!adjudicationId || !reviewId) {
      return { kind: 'text', role: 'adjudicator:g8', text: 'ADJUDICATION_HEADER_PARSE_FAILED' }
    }
    if (!tools.includes('hive_submit_adjudication') && !called.includes('hive_tools')) {
      return {
        kind: 'tool_call',
        role: 'adjudicator:g8',
        name: 'hive_tools',
        args: { group: 'arbitration' },
        callId: 'call_g8_adj_tools_' + seq,
      }
    }
    if (!called.includes('hive_read_review')) {
      return {
        kind: 'tool_call',
        role: 'adjudicator:g8',
        name: 'hive_read_review',
        args: { reviewId },
        callId: 'call_g8_adj_read_' + seq,
      }
    }
    if (!called.includes('hive_submit_adjudication')) {
      return {
        kind: 'tool_call',
        role: 'adjudicator:g8',
        name: 'hive_submit_adjudication',
        args: {
          adjudicationId,
          conclusion: 'misjudged',
          items: [
            {
              round: lastRound || 3,
              findingId: lastFindingId ?? 'r3-f1',
              summary: '独立仲裁复核第 3 轮阻断意见',
              basis: '对照受控真实候选提交与原生 [HIVE-TEST] 证据核查；记录误审纠正依据，不放行结果也不授权合入。',
              established: false,
              requiredInIssue: false,
              blocking: false,
            },
          ],
          evidence: '独立仲裁会话已完成三轮审查台账与受验候选的对照核查；本结论仅记录纠偏依据，releaseAuthorized=false、mergeAuthorized=false。',
          scope: ['G8 独立仲裁（三轮正式失败自动触发）'],
          uncovered: ['真实远端 GitHub PR 合并未执行'],
          nextSteps: ['保持停止与未授权合入状态，等待人工决策'],
        },
        callId: 'call_g8_adj_submit_' + seq,
      }
    }
    return { kind: 'text', role: 'adjudicator:g8', text: 'ADJUDICATION_SUBMITTED:' + adjudicationId }
  }

  return null
}
