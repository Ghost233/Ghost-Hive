import { apply as applySharedProbe, inject as sharedInject } from '../../278-review/probe/index.js'

export { name } from '../../278-review/probe/index.js'
export const inject = [...sharedInject, 'webServer']
export const activationPath = '/hive-280/activate-session'

export async function openStoredSession(controller, sessionId, signal) {
  const frames = controller.follow({
    address: { kind: 'session', sessionId },
    activate: true,
    maxMessages: 1,
  }, signal)
  for await (const frame of frames) {
    if (frame.type !== 'snapshot' || frame.header?.id !== sessionId) {
      throw new Error('Native session follow returned a mismatched opening snapshot')
    }
    return { ok: true, sessionId, opening: frame.type }
  }
  throw new Error('Native session follow returned no opening snapshot')
}

export async function apply(ctx, config) {
  const token = config?.controlToken
  if (typeof token !== 'string' || token === '') throw new Error('Missing isolated probe control token')
  await applySharedProbe(ctx, config)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: activationPath,
    auth: (request) => request.method === 'POST' && request.headers['x-probe-token'] === token ? 'anonymous' : 'deny',
    async handler(req, res) {
      const sessionId = new URL(req.url, 'http://127.0.0.1').searchParams.get('sessionId')
      let payload
      let status
      if (!/^session-[0-9a-f-]{36}$/i.test(sessionId ?? '')) {
        status = 400
        payload = { ok: false, error: 'Invalid native session ID' }
      } else {
        try {
          payload = await openStoredSession(ctx.sessionController, sessionId, AbortSignal.timeout(10_000))
          status = 200
        } catch (error) {
          status = 500
          payload = { ok: false, error: error.message }
        }
      }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    },
  }))
}
