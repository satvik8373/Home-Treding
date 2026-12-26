import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { createGateway } from '../api/gateway.ts'
import { createApp } from '../server/http.ts'
import { fixture } from './helpers.ts'
import { accessStatus } from '../shared/deployment.ts'

const env = { N009_ENGINE_ORIGIN: 'https://engine.example.test', N009_GATEWAY_SECRET: 'a'.repeat(40), N009_DASHBOARD_PASSWORD: 'b'.repeat(32) }
async function serve(t: TestContext, handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
async function login(root: string) {
  const response = await fetch(`${root}/api/gateway?route=access`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: env.N009_DASHBOARD_PASSWORD }) })
  assert.equal(response.status, 200)
  const cookie = response.headers.get('set-cookie')!
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict; Path=\//)
  return cookie.split(';')[0]
}

test('unconfigured Vercel deployment fails closed with an explicit setup response', async t => {
  const root = await serve(t, createGateway(() => ({}), async () => { throw new Error('must not connect') }))
  const response = await fetch(`${root}/api/gateway?route=state`)
  assert.equal(response.status, 503)
  assert.equal((await response.json() as { configured: boolean }).configured, false)
})

test('dashboard access enables engine requests only for an explicit successful authenticated response', () => {
  assert.equal(accessStatus(503, { configured: false }), 'setup')
  assert.equal(accessStatus(200, { configured: false }), 'setup')
  assert.equal(accessStatus(200, { configured: true, authenticated: false }), 'locked')
  assert.equal(accessStatus(200, { configured: true, authenticated: true }), 'open')
  for (const [status, body] of [[503, { configured: true, authenticated: true }], [401, { configured: true, authenticated: true }], [500, { configured: false }], [200, null], [200, {}], [200, { configured: 'true', authenticated: true }], [200, { configured: true, authenticated: 'true' }], [200, []]] as const) {
    assert.equal(accessStatus(status, body), 'unavailable')
  }
})

test('dashboard login blocks unauthenticated access, wrong passwords, cross-site login and tampered sessions', async t => {
  const root = await serve(t, createGateway(() => env))
  assert.equal((await fetch(`${root}/api/gateway?route=state`)).status, 401)
  const post = (password: string, origin?: string) => fetch(`${root}/api/gateway?route=access`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ password }) })
  assert.equal((await post('wrong')).status, 401)
  assert.equal((await post(env.N009_DASHBOARD_PASSWORD, 'https://attacker.example.test')).status, 403)
  const cookie = await login(root)
  const valid = await fetch(`${root}/api/gateway?route=access`, { headers: { cookie } })
  assert.equal((await valid.json() as { authenticated: boolean }).authenticated, true)
  assert.equal((await fetch(`${root}/api/gateway?route=state`, { headers: { cookie: cookie + 'tampered' } })).status, 401)
  const logout = await fetch(`${root}/api/gateway?route=access`, { method: 'DELETE', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/)
})

test('gateway forwards only engine authentication and CSRF, preserving routes, query and JSON body', async t => {
  const calls: { url: string; options?: RequestInit }[] = []
  const root = await serve(t, createGateway(() => env, async (url, options) => { calls.push({ url: String(url), options }); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }) }))
  const cookie = await login(root)
  const response = await fetch(`${root}/api/gateway?route=backtest/run&symbol=CE`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-009-csrf': 'csrf-test', authorization: 'never-forward' }, body: '{"startDate":"2026-11-03"}' })
  assert.equal(response.status, 200)
  const forwarded = calls.find(c => !c.url.endsWith('/api/health'))!
  assert.ok(forwarded)
  assert.equal(forwarded.url, 'https://engine.example.test/api/backtest/run?symbol=CE')
  const headers = new Headers(forwarded.options?.headers)
  assert.equal(headers.get('x-009-gateway-secret'), env.N009_GATEWAY_SECRET)
  assert.equal(headers.get('x-009-csrf'), 'csrf-test')
  assert.equal(headers.get('authorization'), null)
  assert.equal(headers.get('cookie'), null)
  assert.equal(forwarded.options?.body, '{"startDate":"2026-11-03"}')
  assert.equal((await fetch(`${root}/api/gateway?route=../state`, { headers: { cookie } })).status, 400)
})

test('gateway connection failures return a sanitized error without environment credentials', async t => {
  const root = await serve(t, createGateway(() => env, async () => { throw new Error(env.N009_GATEWAY_SECRET) }))
  const cookie = await login(root), response = await fetch(`${root}/api/gateway?route=state`, { headers: { cookie } })
  assert.equal(response.status, 503)
  assert.equal((await response.text()).includes(env.N009_GATEWAY_SECRET), false)
})

test('remote engine requires the gateway secret even with a spoofed localhost host; CSRF remains enforced', async t => {
  const f = await fixture(), app = createApp(f.controller, process.cwd(), 4310, undefined, env.N009_GATEWAY_SECRET)
  const root = await serve(t, app)
  assert.equal((await fetch(`${root}/api/state`, { headers: { host: 'localhost:4310' } })).status, 401)
  const headers = { host: 'remote-engine.example.test', 'x-009-gateway-secret': env.N009_GATEWAY_SECRET }
  const response = await fetch(`${root}/api/state`, { headers })
  assert.equal(response.status, 200)
  assert.equal((await response.text()).includes(env.N009_GATEWAY_SECRET), false)
  assert.equal((await fetch(`${root}/api/backtest/run`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })).status, 403)
  assert.equal(f.broker.submitted.length, 0)
})

const readonlyEnv = {
  ...env,
  N009_READONLY_TOKEN: 'r'.repeat(64),
  N009_READONLY_WORKSPACE: 'c'.repeat(64),
}

test('readonly token allows GET /api/state with csrf and sensitive fields stripped recursively', async t => {
  const seenHeaders: Headers[] = []
  const root = await serve(t, createGateway(() => readonlyEnv, async (url, options) => {
    const u = String(url)
    seenHeaders.push(new Headers(options?.headers))
    if (u.endsWith('/api/health')) return new Response(JSON.stringify({ ok: true, workspaceIsolation: true }), { headers: { 'content-type': 'application/json' } })
    return new Response(JSON.stringify({
      csrf: 'secret-csrf',
      serverTime: 123,
      broker: { connected: true, account: 'ACCT123', apiKey: 'APIKEY123', funds: 50000, nested: { clientCode: 'CC99', credentials: { token: 'TOK1' } } },
      session: { id: 's1', date: '2026-12-26', account: 'ACCT123', strategy: 'morning_940', note: `leak ${env.N009_GATEWAY_SECRET} ${env.N009_DASHBOARD_PASSWORD}` },
    }), { headers: { 'content-type': 'application/json' } })
  }))
  const res = await fetch(`${root}/api/gateway?route=state&path=state`, { headers: { authorization: `Bearer ${readonlyEnv.N009_READONLY_TOKEN}` } })
  assert.equal(res.status, 200)
  const text = await res.text()
  for (const forbidden of ['secret-csrf', 'ACCT123', 'APIKEY123', '50000', 'CC99', 'TOK1', env.N009_GATEWAY_SECRET, env.N009_DASHBOARD_PASSWORD]) {
    assert.equal(text.includes(forbidden), false, `must strip ${forbidden}`)
  }
  const body = JSON.parse(text) as { csrf?: unknown; broker: { connected: boolean }; session: { id: string; strategy: string } }
  assert.equal(body.csrf, undefined)
  assert.equal(body.broker.connected, true)
  assert.equal(body.session.id, 's1')
  assert.equal(body.session.strategy, 'morning_940')
  for (const h of seenHeaders) {
    assert.equal(h.get('authorization'), null)
    assert.equal(h.get('cookie'), null)
    assert.equal(h.get('x-009-gateway-secret'), env.N009_GATEWAY_SECRET)
    assert.ok(h.get('x-009-workspace'))
  }
})

test('readonly token enforces 401 for missing/wrong token, 403 for non-GET and disallowed routes, and 400 for disallowed query params', async t => {
  const root = await serve(t, createGateway(() => readonlyEnv, async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })))
  assert.equal((await fetch(`${root}/api/gateway?route=state`)).status, 401)
  assert.equal((await fetch(`${root}/api/gateway?route=state`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
  const auth = { authorization: `Bearer ${readonlyEnv.N009_READONLY_TOKEN}` }
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.equal((await fetch(`${root}/api/gateway?route=state`, { method, headers: auth })).status, 403)
  }
  for (const blocked of ['strategy/start', 'broker/login', 'setup/network', 'access', 'insights/memory', 'backtest/run', 'history/fetch', 'unknown']) {
    assert.equal((await fetch(`${root}/api/gateway?route=${blocked}`, { headers: auth })).status, 403, blocked)
  }
  assert.equal((await fetch(`${root}/api/gateway?route=analytics&account=secret`, { headers: auth })).status, 400)
  assert.equal((await fetch(`${root}/api/gateway?route=state&evil=1`, { headers: auth })).status, 400)
  assert.equal((await fetch(`${root}/api/gateway?route=state&path=other`, { headers: auth })).status, 400)
})

test('readonly token returns 503 if workspace is unset or engine lacks workspaceIsolation, and 429 on rate limit', async t => {
  const noWs = await serve(t, createGateway(() => ({ ...env, N009_READONLY_TOKEN: readonlyEnv.N009_READONLY_TOKEN })))
  const auth = { authorization: `Bearer ${readonlyEnv.N009_READONLY_TOKEN}` }
  assert.equal((await fetch(`${noWs}/api/gateway?route=state`, { headers: auth })).status, 503)

  const noIso = await serve(t, createGateway(() => readonlyEnv, async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })))
  assert.equal((await fetch(`${noIso}/api/gateway?route=state`, { headers: auth })).status, 503)

  const chartRoot = await serve(t, createGateway(() => readonlyEnv, async url => {
    if (String(url).endsWith('/api/health')) return new Response('{"ok":true,"workspaceIsolation":true}', { headers: { 'content-type': 'application/json' } })
    return new Response('{"candles":[]}', { headers: { 'content-type': 'application/json' } })
  }))
  for (let i = 0; i < 6; i++) {
    assert.equal((await fetch(`${chartRoot}/api/gateway?route=market/chart&symbol=NIFTY`, { headers: auth })).status, 200)
  }
  const limited = await fetch(`${chartRoot}/api/gateway?route=market/chart&symbol=NIFTY`, { headers: auth })
  assert.equal(limited.status, 429)
  assert.ok(limited.headers.get('retry-after'))
})
