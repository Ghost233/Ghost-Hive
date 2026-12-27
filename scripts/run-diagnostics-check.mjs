#!/usr/bin/env node
// Self-driving end-to-end acceptance for the Ghost Hive diagnostics settings
// section (T58a / #80). It starts the INSTALLED DSH Host against a throwaway
// DSH_HOME, profile, synthetic Git checkout and loopback model, seeds the REAL
// stores with synthetic Hive records that deliberately contain fake
// credentials, personal paths, session ids and session-like text, then drives
// the EXISTING Chrome (127.0.0.1:39227) in its own named background tab.
//
// Inside that tab it intercepts navigator.clipboard.writeText so the text the
// button really passes is captured in page JS and the daily system clipboard is
// never touched. It then compares the captured text with the official Remote
// payload, checks the failure and dark-theme states, verifies that the Hive
// ledger files did not change, and exits non-zero if any check fails.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openSupervisorStore } from '../plugin/dsh-ghost-hive/lib/supervisor.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const CHROME_CDP = process.env.HIVE_CHROME_CDP ?? 'http://127.0.0.1:39227'
const PROFILE = 'hive-diagnostics-probe'
const SECRET = 'hive-SYNTHETIC-' + crypto.randomBytes(8).toString('hex')
const OPAQUE = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm'
const SESSION_A = crypto.randomUUID()
const SESSION_B = crypto.randomUUID()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/diagnostics'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }

async function initCheckout(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, 'README.md'), '# diagnostics fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  return fs.realpathSync(checkout)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}

async function waitForUrl(child, timeoutMs = 45000) {
  let stdout = ''
  child.stdout.on('data', data => { stdout += String(data) })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match) return match[1].trim()
    await sleep(150)
  }
  throw new Error('Host did not print its Web URL in time')
}

function headOf(checkout) { return execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }

function hashFiles(files) {
  const hash = crypto.createHash('sha256')
  for (const file of files) { hash.update(path.basename(file) + '\0'); hash.update(fs.existsSync(file) ? fs.readFileSync(file) : '<missing>'); hash.update('\0') }
  return hash.digest('hex')
}

function seedStores(stateDir, checkout) {
  const head = headOf(checkout)
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Hive 诊断演示空间', multiRepoMode: true })
  const facts = (owner, name, account, remoteUrl) => ({
    gitRoot: checkout, repoName: name,
    remote: { name: 'origin', url: remoteUrl, host: 'github.com', owner, repo: name },
    account, devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
  })
  store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: 'coord', path: checkout }, repoFacts: facts('acme-org', 'service', { status: 'verified', login: 'acme', host: 'github.com' }, 'https://github.com/acme-org/service.git') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-business', title: 'business', path: checkout + '/business' }, repoFacts: facts('acme-org', 'worker', { status: 'unknown', host: 'github.com', reason: '无法读取认证：' + SECRET + ' from /Users/fixture/private/config.json' }, 'https://alice:' + SECRET + '@github.com/acme-org/worker.git') })

  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const hiveSpace = { id: space.id, name: space.name }
  const intake = number => ({ repoKey: 'github.com/acme-org/service', number, host: 'github.com', owner: 'acme-org', repo: 'service' })
  const slot = (number, slotId) => ({ slotId, status: 'granted', spaceId: space.id, issueKey: 'github.com/acme-org/service#' + number })
  const seal = (number, slotId, mutate) => {
    const { record } = executionStore.acquireSeat({ space: hiveSpace, intake: intake(number), slot: slot(number, slotId) })
    executionStore.update(record.id, mutate)
  }
  seal(101, 'slot-101', record => {
    record.status = 'active'; record.worktreePath = checkout + '/.worktree/issue-101'; record.worktreeId = 'worktree-101'
    record.sessionId = SESSION_A; record.originalSessionId = SESSION_A; record.sessions = [{ sessionId: SESSION_A, reason: 'initial', replaces: null }]
    record.deliveries = [{ id: 'delivery-101', status: 'observed' }]
  })
  seal(102, 'slot-102', record => {
    record.status = 'active'; record.worktreePath = checkout + '/.worktree/issue-102'; record.worktreeId = 'worktree-102'
    record.sessionId = SESSION_B; record.originalSessionId = SESSION_B; record.sessions = [{ sessionId: SESSION_B, reason: 'initial', replaces: null }]
    record.deliveries = [{ id: 'delivery-102', status: 'unknown', error: { code: 'NETWORK', message: 'dispatch to https://bob:' + SECRET + '@github.com/acme-org/service failed near /Users/fixture/private/work and session ' + SESSION_B } }]
    record.lastError = { code: 'NETWORK', message: 'token=' + SECRET + ' path ' + checkout + '/.worktree/issue-102' }
  })
  seal(103, 'slot-103', record => {
    record.status = 'failed'; record.worktreePath = checkout + '/.worktree/issue-103'
    record.lastError = { code: 'PRIVATE_' + SECRET, message: 'opaque ' + OPAQUE + ' and ' + SECRET }
  })
  const third = executionStore.getByIssue('github.com/acme-org/service', 103)
  executionStore.releaseSeat(third.id, { reason: 'preparation-failed' })

  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const worktree = (number, status) => {
    const { record } = worktreeStore.register({ spaceId: space.id, repoKey: 'github.com/acme-org/service', number, path: checkout + '/.worktree/issue-' + number, repoIdentity: checkout + '/.git', branch: 'issue/' + number, baseRef: 'origin/dev', baseCommit: head })
    worktreeStore.update(record.id, item => {
      item.status = status
      item.initialization = status === 'failed' ? { status: 'failed', attempts: 1, hook: null, lastExitCode: 3, lastOutput: 'hook printed ' + SECRET + ' from /Users/fixture/private/hook.sh' } : { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null }
      if (status === 'failed') item.lastError = { code: 'INITIALIZATION_FAILED', message: 'worktree init failed at ' + checkout + '/.worktree/issue-' + number }
    })
  }
  worktree(101, 'ready')
  worktree(102, 'failed')

  const supervisorStore = openSupervisorStore(path.join(stateDir, 'supervision.json'))
  supervisorStore.ensure('github.com/acme-org/service#101')
  supervisorStore.recordSuccess('github.com/acme-org/service#101', { at: new Date().toISOString(), advice: '继续。', watermark: { issue: 'x' }, changes: [] })
  supervisorStore.ensure('github.com/acme-org/service#102')
  supervisorStore.recordFailure('github.com/acme-org/service#102', { at: new Date().toISOString(), error: { code: 'RATE_LIMIT', message: 'provider rejected ' + SECRET + ' ' + OPAQUE }, pendingRecheck: null })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-diagnostics-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  fs.mkdirSync(path.join(args.out, 'screenshots'), { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-diagnostics-check-' + runId
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const stateDir = path.join(dshHome, 'data/dsh-ghost-hive')
  for (const dir of [dshHome, userHome, workspace, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const checkout = await initCheckout(workspace)
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh'), DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  const init = await execFileAsync(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv }).catch(error => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? '', failed: true }))
  if (init.failed) throw new Error('profile init failed: ' + init.stderr)
  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
  if (!manifest.dsh.profile.bundles.includes('@local/dsh-ghost-hive')) manifest.dsh.profile.bundles.push('@local/dsh-ghost-hive')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
  fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')

  seedStores(stateDir, checkout)
  const storeFiles = ['spaces.json', 'executions.json', 'worktrees.json', 'supervision.json'].map(name => path.join(stateDir, name))
  const paths = [checkout, checkout + '/business', checkout + '/.worktree/issue-101', checkout + '/.worktree/issue-102', checkout + '/.worktree/issue-103', '/Users/fixture/private/work', '/Users/fixture/private/config.json', '/Users/fixture/private/hook.sh']
  const inputs = { runId, generatedAt: new Date().toISOString(), secret: SECRET, opaqueSensitive: OPAQUE, sessionIds: [SESSION_A, SESSION_B], paths, fixtures: { spaces: 2, executions: 3, worktrees: 2, supervision: 2 } }
  fs.writeFileSync(path.join(args.out, 'inputs.json'), JSON.stringify(inputs, null, 2) + '\n')
  const ledgerBefore = hashFiles(storeFiles)

  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const overlay = [
    '# Temporary overlay generated by scripts/run-diagnostics-check.mjs.',
    '- id: agent-default-model',
    '  config:',
    '    provider: "hive-diagnostics-mock"',
    '    model: "mock-a"',
    '- id: session-title-llm',
    '  disabled: true',
    '- insert:',
    '    - id: llm-pi-ai-hive-diagnostics-mock',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: "hive-diagnostics-mock"',
    '        displayName: "Hive Diagnostics Mock"',
    '        apiKeyEnv: "HIVE_DIAGNOSTICS_MOCK_KEY"',
    '        api: "openai-completions"',
    '        baseURL: "http://127.0.0.1:1/v1"',
    '        models:',
    '          - id: "mock-a"',
    '            name: "Mock A"',
    '            contextWindow: 65536',
    '            maxTokens: 1024',
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '',
  ].join('\n')
  fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

  const webPort = await getFreePort()
  const hostLog = path.join(args.out, 'host.log')
  fs.writeFileSync(hostLog, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: checkout, env: { ...hostEnv, HIVE_DIAGNOSTICS_MOCK_KEY: SECRET }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', chunk => fs.appendFileSync(hostLog, chunk))
  child.stderr.on('data', chunk => fs.appendFileSync(hostLog, chunk))

  const checks = []
  const failures = []
  const check = (id, description, pass, actual) => { checks.push({ id, description, pass: Boolean(pass), actual }); if (!pass) failures.push(id) }
  const session = 'hive-diag-e2e-' + runId
  const browserEnv = { ...process.env, AGENT_BROWSER_SOCKET_DIR: BROWSER_SOCKET_DIR }
  const browser = async (...bargs) => (await execFileAsync(AGENT_BROWSER, ['--session', session, ...bargs], { env: browserEnv, maxBuffer: 16 * 1024 * 1024 })).stdout
  const evalRaw = async expression => (await browser('eval', expression)).trim()
  const evalString = async expression => { const raw = await evalRaw(expression); try { return String(JSON.parse(raw)) } catch { return raw } }
  const evalJson = async expression => { const raw = await evalRaw('JSON.stringify(' + expression + ')'); const text = JSON.parse(raw); return JSON.parse(text) }
  const evalBool = async expression => (await evalRaw('Boolean(' + expression + ')')) === 'true'
  const waitFor = async (expression, label, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try { if (await evalBool(expression)) return } catch { /* page may be navigating */ }
      await sleep(300)
    }
    throw new Error('timed out waiting for ' + label)
  }
  const clickByText = async (selector, text) => evalBool('(() => { const el = [...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(node => node.textContent.includes(' + JSON.stringify(text) + ')); if (!el) return false; el.click(); return true })()')

  let hostUrl = null
  try {
    hostUrl = await waitForUrl(child)
    fs.writeFileSync(path.join(args.out, 'host-url.txt'), hostUrl + '\n')
    process.stdout.write('Host ready: ' + hostUrl + '\n')
    const cdpOk = await fetch(CHROME_CDP + '/json/version', { signal: AbortSignal.timeout(3000) }).then(response => response.ok).catch(() => false)
    check('E00', 'the existing Chrome CDP endpoint is reachable', cdpOk, { cdp: CHROME_CDP })
    if (!cdpOk) throw new Error('Chrome CDP not reachable at ' + CHROME_CDP)
    await browser('open', hostUrl)
    await waitFor("document.readyState === 'complete'", 'page load')
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '继续') || document.querySelector('textarea, [contenteditable]') !== null", 'app ready')
    const settingsVisible = () => evalBool("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Ghost Hive'))")
    let opened = false
    for (let attempt = 0; attempt < 3 && !opened; attempt += 1) {
      // The preview notice is a modal: the settings shortcut is blocked until it is
      // really gone, so click it again whenever it is still present.
      const noticeClicked = await evalBool('(() => { const b = [...document.querySelectorAll(\'button\')].find(x => x.textContent.trim() === \'继续\'); if (!b) return false; b.click(); return true })()')
      if (noticeClicked) { await sleep(800); continue }
      await browser('click', 'body').catch(() => {})
      await browser('press', 'Meta+Alt+,')
      await sleep(1200)
      opened = await settingsVisible()
    }
    if (!opened) {
      const openedByTrigger = await evalBool("(() => { const el = document.querySelector('button[aria-label=\"设置\"], button[aria-label=\"Settings\"], button[title=\"设置\"]'); if (!el) return false; el.click(); return true })()")
      check('E00b', 'settings can be opened from the page', openedByTrigger, { openedByShortcut: false, openedByTrigger })
      if (!openedByTrigger) throw new Error('settings did not open')
    }
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Ghost Hive'))", 'settings section')
    await clickByText('button', 'Ghost Hive')
    await waitFor("document.querySelector('.hive-diagnostics') !== null", 'diagnostics section')
    const cards = await evalJson("[...document.querySelectorAll('.hive-card')].map(card => ({ label: card.querySelector('h3')?.textContent ?? '', status: card.querySelector('.hive-card-status')?.textContent ?? '', value: card.querySelector('.hive-value')?.textContent ?? '' }))")
    check('E01', 'all six capabilities are shown', cards.length === 6 && ['调度', '原生会话', '远端', '监督', '工作树', '待恢复'].every(label => cards.some(card => card.label === label)), cards)
    const summary = await evalString("document.querySelector('.hive-summary')?.innerText ?? ''")
    check('E02', 'the overall summary and per-capability counts are displayed', summary.includes('总体') && cards.every(card => card.value !== ''), { summary, cards })
    const sectionText = await evalString("document.querySelector('.hive-diagnostics').innerText")
    fs.writeFileSync(path.join(args.out, 'section.txt'), sectionText + '\n')
    await browser('screenshot', path.join(args.out, 'screenshots/01-diagnostics.png'))

    const preview = await evalString("document.querySelector('.hive-copy-preview')?.value ?? ''")
    const intercepted = await evalBool("(() => { try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__hiveCopied = String(text) } } }); return true } catch { return false } })()")
    check('E03', 'clipboard write is intercepted inside this tab only', intercepted, { session })
    await clickByText('button', '复制脱敏诊断')
    await waitFor("typeof window.__hiveCopied === 'string'", 'captured clipboard text')
    await waitFor("document.body.innerText.includes('已复制脱敏诊断')", 'copy success notice')
    const captured = await evalString('window.__hiveCopied')
    check('E04', 'the copy button passes exactly the official Remote-redacted text', captured.length > 0 && captured === preview, { capturedLength: captured.length, previewLength: preview.length, equal: captured === preview })

    const pageText = await evalString("document.querySelector('.hive-diagnostics').innerText")
    const forbidden = [SECRET, OPAQUE, ...inputs.sessionIds, ...paths, 'alice:', 'bob:']
    const leaks = forbidden.filter(value => pageText.includes(value) || preview.includes(value) || captured.includes(value))
    check('E05', 'no synthetic credential, opaque value, session id or path appears in the page, the Remote text or the captured copy', leaks.length === 0, { checked: forbidden.length, leaks })
    fs.writeFileSync(path.join(args.out, 'copied-redacted.txt'), captured)
    fs.writeFileSync(path.join(args.out, 'redaction-check.txt'), ['checked ' + forbidden.length + ' synthetic values', 'leaks ' + JSON.stringify(leaks), 'result ' + (leaks.length === 0 ? 'PASS' : 'FAIL'), ''].join('\n'))
    check('E06', 'an unknown error code is projected only as a stable classification', pageText.includes('UNCLASSIFIED') && !pageText.includes('PRIVATE_'), { hasUnclassified: pageText.includes('UNCLASSIFIED'), hasPrivatePrefix: pageText.includes('PRIVATE_') })

    const privateClipboardMessage = 'PRIVATE-CLIPBOARD ' + SECRET + ' /Users/fixture/private/file'
    await evalBool('(() => { navigator.clipboard.writeText = async () => { throw new Error(' + JSON.stringify(privateClipboardMessage) + ') }; return true })()')
    await clickByText('button', '复制脱敏诊断')
    await waitFor("document.body.innerText.includes('复制失败')", 'copy failure notice')
    const failureNotice = await evalString("[...document.querySelectorAll('.hive-notice')].map(node => node.textContent).join(' ')")
    check('E07', 'a clipboard failure shows a known hint, never the raw error text', failureNotice.includes('复制失败') && !failureNotice.includes(SECRET) && !failureNotice.includes('/Users/'), failureNotice)

    await clickByText('button', '查看诊断日志')
    await waitFor("document.querySelectorAll('.hive-log li').length > 0", 'diagnostic log rows')
    await browser('screenshot', path.join(args.out, 'screenshots/02-log.png'))
    await clickByText('button', '通用设置')
    await clickByText('button', '深色')
    await clickByText('button', 'Ghost Hive 诊断')
    await waitFor("document.querySelector('.hive-diagnostics') !== null", 'diagnostics after theme change')
    await browser('screenshot', path.join(args.out, 'screenshots/03-dark.png'))
    await clickByText('button', '通用设置')
    await clickByText('button', '浅色')
    await clickByText('button', 'Ghost Hive 诊断')
    await waitFor("document.querySelector('.hive-diagnostics') !== null", 'diagnostics after theme restore')

    const ledgerAfter = hashFiles(storeFiles)
    check('E08', 'the Hive ledger files are byte-identical after browsing', ledgerBefore === ledgerAfter, { before: ledgerBefore, after: ledgerAfter })

    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    await clickByText('button', '刷新')
    await waitFor("document.body.innerText.includes('读取诊断失败')", 'Remote failure hint', 15000)
    const errorText = await evalString("[...document.querySelectorAll('.hive-error-text')].map(node => node.textContent).join(' ')")
    check('E09', 'a failed Remote read shows the known hint, not raw debug text', errorText.includes('读取诊断失败') && !errorText.includes(SECRET), errorText)
    await browser('screenshot', path.join(args.out, 'screenshots/04-remote-error.png'))
  } catch (error) {
    const pageContext = await evalJson("({ url: location.href, text: (document.body?.innerText ?? '').slice(0, 600) })").catch(() => null)
    check('E99', 'the acceptance flow ran to completion', false, { error: String(error?.message ?? error), pageContext })
  } finally {
    await execFileAsync(AGENT_BROWSER, ['--session', session, 'close'], { env: browserEnv }).catch(() => {})
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)).catch(() => {}) }
    const summary = { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures }
    fs.writeFileSync(path.join(args.out, 'acceptance.json'), JSON.stringify({ hostUrl, session, checks, summary }, null, 2) + '\n')
    process.stdout.write('checks ' + summary.passed + '/' + summary.total + (summary.failed.length ? ' failed: ' + summary.failed.join(',') : '') + '\n')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else process.stdout.write('temp kept: ' + temp + '\n')
    if (failures.length > 0) return 1
  }
  return 0
}

process.exitCode = await main()
