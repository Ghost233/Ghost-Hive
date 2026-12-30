// Defense-in-depth Node ESM preload guard (--import=...) for the isolated DSH Host process.
// Restricts in-process JS outbound network calls (net, tls, http, https, fetch, dgram, dns)
// to explicit loopback hosts and optional explicit allowlisted ports.
//
// IMPORTANT LIMITATION: This is in-process JS defense-in-depth, NOT an OS-kernel sandbox
// on the Host Node process itself (because macOS forbids nested sandbox-exec inside Seatbelt).
// Model shell and child tools are enforced at the OS kernel level by seatbelt-localonly-runner.mjs.
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import https from 'node:https'
import dgram from 'node:dgram'
import dns from 'node:dns'

const GUARD_TAG = 'hive-278-loopback-guard'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]'])
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1'])
const GUARD_SYMBOL = Symbol.for('ghost-hive.278.loopbackGuardInstalled')

function parseAllowedPorts(raw) {
  const set = new Set()
  if (raw === undefined || raw === null || String(raw).trim() === '') return set
  for (const part of String(raw).split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(GUARD_TAG + ': invalid port in HIVE_278_ALLOWED_LOOPBACK_PORTS: "' + trimmed + '"')
    }
    set.add(n)
  }
  return set
}

function isStrict() {
  return process.env.HIVE_278_LOOPBACK_GUARD_STRICT === '1'
}

function getAllowedPorts() {
  return parseAllowedPorts(process.env.HIVE_278_ALLOWED_LOOPBACK_PORTS)
}

function normalizeHost(rawHost) {
  if (rawHost === undefined || rawHost === null || rawHost === '') return ''
  const s = String(rawHost).trim().toLowerCase()
  if (s.startsWith('::ffff:')) {
    const mapped = s.slice(7)
    if (mapped === '127.0.0.1') return mapped
    return s
  }
  return s
}

function makeBlockedError(reason, detail) {
  const err = new Error(GUARD_TAG + ': blocked outbound ' + reason + ' (' + detail + ')')
  err.code = 'EPERM'
  return err
}

function assertDestinationAllowed({ host, port, path: ipcPath, kind }) {
  if (ipcPath) {
    if (isStrict()) throw makeBlockedError(kind, 'unix-socket:' + ipcPath)
    return
  }
  const normalized = normalizeHost(host || 'localhost')
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw makeBlockedError(kind, 'non-loopback host "' + normalized + '"')
  }
  const allowedPorts = getAllowedPorts()
  const portNum = port === undefined || port === null || port === '' ? null : Number(port)
  if (isStrict()) {
    throw makeBlockedError(kind, 'strict mode denies all outbound (' + normalized + ':' + (portNum ?? '?') + ')')
  }
  if (allowedPorts.size > 0) {
    if (portNum === null || !Number.isInteger(portNum) || !allowedPorts.has(portNum)) {
      throw makeBlockedError(kind, 'port ' + (portNum ?? 'unset') + ' not in HIVE_278_ALLOWED_LOOPBACK_PORTS')
    }
  }
}

function parseUrlInput(input, fallbackProtocol = 'http:') {
  if (input instanceof URL) return input
  if (typeof input === 'string') return new URL(input)
  if (typeof input === 'object' && input !== null) {
    if (typeof input.href === 'string') return new URL(input.href)
    if (input.socketPath) return { socketPath: input.socketPath }
    const protocol = input.protocol ?? fallbackProtocol
    const host = input.hostname ?? input.host ?? 'localhost'
    const port = input.port ?? (protocol === 'https:' ? 443 : 80)
    return { protocol, hostname: String(host).replace(/:\d+$/, ''), port }
  }
  throw makeBlockedError('request', 'unrecognized target ' + typeof input)
}

function assertUrlAllowed(input, fallbackProtocol, kind) {
  const parsed = parseUrlInput(input, fallbackProtocol)
  if (parsed.socketPath) {
    assertDestinationAllowed({ path: parsed.socketPath, kind })
    return
  }
  if (parsed.protocol && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeBlockedError(kind, 'disallowed protocol "' + parsed.protocol + '"')
  }
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80
  const port = parsed.port ? Number(parsed.port) : defaultPort
  assertDestinationAllowed({ host: parsed.hostname, port, kind })
}

function normalizeConnectArgs(args) {
  if (args.length === 0) return {}
  let first = args[0]
  if (Array.isArray(first)) first = first[0]
  if (typeof first === 'object' && first !== null) {
    if (first.path) return { path: first.path }
    return { host: first.host ?? first.hostname ?? 'localhost', port: first.port }
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) {
    return { path: first }
  }
  const port = Number(first)
  const host = typeof args[1] === 'string' ? args[1] : 'localhost'
  return { host, port }
}

function failAsyncOrThrow(err, cb) {
  if (typeof cb === 'function') {
    queueMicrotask(() => cb(err))
    return
  }
  throw err
}

if (!globalThis[GUARD_SYMBOL]) {
  globalThis[GUARD_SYMBOL] = true

  const origSocketConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function guardedSocketConnect(...args) {
    const target = normalizeConnectArgs(args)
    assertDestinationAllowed({ ...target, kind: 'net.connect' })
    return origSocketConnect.apply(this, args)
  }

  const origTlsConnect = tls.connect
  tls.connect = function guardedTlsConnect(...args) {
    const target = normalizeConnectArgs(args)
    assertDestinationAllowed({ ...target, kind: 'tls.connect' })
    return origTlsConnect.apply(this, args)
  }

  function assertHttpArgs(input, options, fallbackProtocol, kind) {
    assertUrlAllowed(input, fallbackProtocol, kind)
    if (typeof options === 'object' && options !== null && !(typeof input === 'object' && input !== null && !(input instanceof URL))) {
      if (options.socketPath || options.hostname || options.host || options.port || options.protocol) {
        const base = input instanceof URL ? { protocol: input.protocol, hostname: input.hostname, port: input.port } : (typeof input === 'string' ? (() => { const u = new URL(input); return { protocol: u.protocol, hostname: u.hostname, port: u.port } })() : {})
        assertUrlAllowed({ ...base, ...options }, fallbackProtocol, kind)
      }
    }
  }
  const origHttpRequest = http.request
  http.request = function guardedHttpRequest(input, options, cb) {
    assertHttpArgs(input, options, 'http:', 'http.request')
    return origHttpRequest.call(this, input, options, cb)
  }
  const origHttpGet = http.get
  http.get = function guardedHttpGet(input, options, cb) {
    assertHttpArgs(input, options, 'http:', 'http.get')
    return origHttpGet.call(this, input, options, cb)
  }

  const origHttpsRequest = https.request
  https.request = function guardedHttpsRequest(input, options, cb) {
    assertHttpArgs(input, options, 'https:', 'https.request')
    return origHttpsRequest.call(this, input, options, cb)
  }
  const origHttpsGet = https.get
  https.get = function guardedHttpsGet(input, options, cb) {
    assertHttpArgs(input, options, 'https:', 'https.get')
    return origHttpsGet.call(this, input, options, cb)
  }

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = function guardedFetch(input, init) {
      const rawUrl = input instanceof Request ? input.url : input
      try {
        assertUrlAllowed(rawUrl, 'http:', 'fetch')
      } catch (err) {
        return Promise.reject(err)
      }
      // Only reject explicit init.redirect === 'follow'; Request objects default to 'follow',
      // so we safely clamp them down to redirect: 'error' instead of breaking bare Request callers.
      const requestedRedirect = init?.redirect
      if (requestedRedirect !== undefined && requestedRedirect !== 'error' && requestedRedirect !== 'manual') {
        return Promise.reject(makeBlockedError('fetch', 'redirect mode "' + requestedRedirect + '" is forbidden'))
      }
      const nextInit = { ...(init ?? {}), redirect: requestedRedirect === 'manual' ? 'manual' : 'error' }
      return origFetch(input, nextInit)
    }
  }

  const origDgramSend = dgram.Socket.prototype.send
  dgram.Socket.prototype.send = function guardedDgramSend(...args) {
    const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined
    let port
    let address = '127.0.0.1'
    if (typeof args[1] === 'number' && typeof args[2] === 'number' && typeof args[3] === 'number') {
      port = args[3]
      if (typeof args[4] === 'string') address = args[4]
    } else if (typeof args[1] === 'number') {
      port = args[1]
      if (typeof args[2] === 'string') address = args[2]
    }
    try {
      assertDestinationAllowed({ host: address, port, kind: 'dgram.send' })
    } catch (err) {
      return failAsyncOrThrow(err, cb)
    }
    return origDgramSend.apply(this, args)
  }

  const origDnsLookup = dns.lookup
  dns.lookup = function guardedDnsLookup(hostname, options, cb) {
    const callback = typeof options === 'function' ? options : cb
    const host = normalizeHost(hostname)
    if (!LOOPBACK_HOSTS.has(host) && !LOOPBACK_IPS.has(host)) {
      return failAsyncOrThrow(makeBlockedError('dns.lookup', 'non-loopback hostname "' + host + '"'), callback)
    }
    return origDnsLookup.apply(this, arguments)
  }
  const origPromisesLookup = dns.promises.lookup
  dns.promises.lookup = async function guardedDnsPromisesLookup(hostname, options) {
    const host = normalizeHost(hostname)
    if (!LOOPBACK_HOSTS.has(host) && !LOOPBACK_IPS.has(host)) {
      throw makeBlockedError('dns.promises.lookup', 'non-loopback hostname "' + host + '"')
    }
    return origPromisesLookup.call(this, hostname, options)
  }
  for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveMx', 'resolveTxt', 'resolveSrv', 'resolveCname', 'resolveNs', 'resolvePtr', 'resolveAny']) {
    if (typeof dns[method] === 'function') {
      dns[method] = function guardedDnsResolve(hostname, ...rest) {
        const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : undefined
        return failAsyncOrThrow(makeBlockedError('dns.' + method, 'external DNS query "' + String(hostname) + '"'), cb)
      }
    }
    if (dns.promises && typeof dns.promises[method] === 'function') {
      dns.promises[method] = async function guardedDnsPromisesResolve(hostname) {
        throw makeBlockedError('dns.promises.' + method, 'external DNS query "' + String(hostname) + '"')
      }
    }
  }
}
