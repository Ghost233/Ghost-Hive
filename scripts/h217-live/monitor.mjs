import { once } from 'node:events'

// A clean child exit alone cannot attest that the final observation was idle.
export async function monitorTrial(child, mode, exists) {
  const live = mode === '--live'
  const deadline = Date.now() + (live ? 30 * 60000 : 90000)
  let outcome = null
  let forceStop
  function stop(code) {
    if (outcome !== null) return
    outcome = Date.now() >= deadline ? 124 : code
    clearInterval(timer)
    if (child.exitCode !== null || child.killed) return
    child.kill('SIGTERM')
    forceStop = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 9000)
    forceStop.unref()
  }
  const interrupt = () => stop(1)
  const acknowledge = chunk => {
    if (live ? chunk.toString() === 'S' && exists('stop') : chunk.toString() === 'C' && exists('host-checked.json')) stop(0)
  }
  const timer = setInterval(() => {
    if (Date.now() >= deadline || exists('error.json') || (!live && exists('stop'))) stop(1)
  }, 1500)
  child.stdio[3].on('data', acknowledge)
  process.once('SIGTERM', interrupt)
  process.once('SIGINT', interrupt)
  try {
    const [code] = await once(child, 'exit')
    if (outcome === 124) return 124
    const ready = live ? exists('handoff.lock') && exists('accepted.json') : !exists('handoff.lock')
    return outcome === 0 && ready && !exists('error.json') && code === 0 ? 0 : 1
  } finally {
    clearInterval(timer)
    clearTimeout(forceStop)
    child.stdio[3].off('data', acknowledge)
    process.off('SIGTERM', interrupt)
    process.off('SIGINT', interrupt)
  }
}
