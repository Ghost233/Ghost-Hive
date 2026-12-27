import { bindResumeAuthorization, manualResumeWithAuthorization, reconcileDisableWindow } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'

// Synthetic supervisor fixtures have no real execution ledger. Exercise the explicit
// resume path only for their empty disable window, after checking that it stayed closed.
export async function resumeFixture(lifecycle) {
  const window = lifecycle.snapshot()
  if (window.phase === 'active' || window.inFlight?.length) throw new Error('Expected a disabled empty fixture')
  const report = await reconcileDisableWindow({ window })
  lifecycle.recordReconciliation({ report, generation: window.generation })
  const verdict = bindResumeAuthorization({ lifecycle, userText: '继续 Hive' })
  manualResumeWithAuthorization({ lifecycle, verdict })
}
