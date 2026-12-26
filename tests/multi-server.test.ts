import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { createGateway } from '../api/gateway.ts'
import { resolveServerAssignment } from '../server/registry/firestore.ts'
import type { RegistryStore, ServerAssignment } from '../server/registry/firestore.ts'
import { ENGINE_VERSION } from '../shared/version.ts'
import { openIdentity } from '../shared/identity.ts'

class MemoryRegistry implements RegistryStore {
  rows = new Map<string, ServerAssignment>()
  async get(workspaceId: string) { return this.rows.get(workspaceId) ?? null }
  async list() { return [...this.rows.values()] }
  async createIfAbsent(assignment: ServerAssignment) {
    const existing = this.rows.get(assignment.workspace_id)
    if (existing) return { created: false, assignment: existing }
    this.rows.set(assignment.workspace_id, assignment)
    return { created: true, assignment }
  }
}

const dualEnv = {
  N009_ENGINE_AWS: 'https://aws.example.test',
  N009_GATEWAY_SECRET_AWS: 'a'.repeat(40),
  N009_ENGINE_ORACLE: 'https://oracle.example.test',
  N009_GATEWAY_SECRET_ORACLE: 'o'.repeat(40),
  N009_GATEWAY_SECRET: 's'.repeat(40),
  N009_DASHBOARD_PASSWORD: 'p'.repeat(32),
  N009_FIREBASE_PROJECT_ID: 'mavrix-trading',
  N009_MULTIUSER: 'true',
  N009_READONLY_TOKEN: 'r'.repeat(64),
  N009_ADMIN_TOKEN: 'd'.repeat(64),
}

async function serve(t: TestContext, handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function loginGoogle(root: string) {
  const res = await fetch(`${root}/api/gateway?route=access`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: 'valid-token' }),
  })
  assert.equal(res.status, 200)
  return res.headers.get('set-cookie')!.split(';')[0]
}

test('new user assigns to server with fewer active users; concurrent calls assign once', async () => {
  const registry = new MemoryRegistry()
  const u1 = '1'.repeat(64), u2 = '2'.repeat(64), u3 = '3'.repeat(64)
  const a1 = await resolveServerAssignment(registry, u1, ['aws', 'oracle'])
  assert.equal(a1?.server_id, 'aws')
  const a2 = await resolveServerAssignment(registry, u2, ['aws', 'oracle'])
  assert.equal(a2?.server_id, 'oracle')
  // Concurrent calls for the same new user must resolve to the exact same server.
  const [c1, c2, c3] = await Promise.all([
    resolveServerAssignment(registry, u3, ['aws', 'oracle']),
    resolveServerAssignment(registry, u3, ['aws', 'oracle']),
    resolveServerAssignment(registry, u3, ['aws', 'oracle']),
  ])
  assert.equal(c1?.server_id, c2?.server_id)
  assert.equal(c2?.server_id, c3?.server_id)
  // Subsequent lookup never switches server even if counts change.
  const again = await resolveServerAssignment(registry, u1, ['oracle', 'aws'])
  assert.equal(again?.server_id, 'aws')
})

test('dual-server routing isolates AWS and Oracle users with distinct secrets and no failover on outage', async t => {
  const registry = new MemoryRegistry()
  let oracleDown = false
  let currentUid = 'user-aws'
  const hits: { origin: string; secret: string | null; tenant: string | null }[] = []

  const root = await serve(t, createGateway(
    () => dualEnv,
    async (url, options) => {
      const parsed = new URL(String(url))
      const isOracle = parsed.origin === dualEnv.N009_ENGINE_ORACLE
      const expectedSecret = isOracle ? dualEnv.N009_GATEWAY_SECRET_ORACLE : dualEnv.N009_GATEWAY_SECRET_AWS
      const h = new Headers(options?.headers)
      assert.equal(h.get('x-009-gateway-secret'), expectedSecret, 'each server must receive only its own secret')
      if (isOracle && oracleDown) throw new Error('oracle unreachable')
      const identity = openIdentity(h.get('x-009-workspace') ?? '', expectedSecret, 'engine')
      assert.ok(identity, 'x-009-workspace must verify with target server secret')
      if (parsed.pathname === '/api/health') {
        return new Response(JSON.stringify({ ok: true, workspaceIsolation: true, serverId: isOracle ? 'oracle' : 'aws', version: ENGINE_VERSION }), { headers: { 'content-type': 'application/json' } })
      }
      hits.push({ origin: parsed.origin, secret: h.get('x-009-gateway-secret'), tenant: identity.tenant })
      return new Response(JSON.stringify({ from: isOracle ? 'oracle' : 'aws', tenant: identity.tenant }), { headers: { 'content-type': 'application/json' } })
    },
    undefined,
    async () => ({ uid: currentUid, expires: Date.now() + 3_600_000, name: currentUid, email: `${currentUid}@example.test` }),
    () => registry,
  ))

  // First user -> aws
  currentUid = 'user-aws'
  const awsCookie = await loginGoogle(root)
  const rAws = await fetch(`${root}/api/gateway?route=state`, { headers: { cookie: awsCookie } })
  assert.equal(rAws.status, 200)
  assert.equal((await rAws.json() as { from: string }).from, 'aws')

  // Second user -> oracle (fewer active users)
  currentUid = 'user-oracle'
  const oracleCookie = await loginGoogle(root)
  const rOracle = await fetch(`${root}/api/gateway?route=state`, { headers: { cookie: oracleCookie } })
  assert.equal(rOracle.status, 200)
  assert.equal((await rOracle.json() as { from: string }).from, 'oracle')

  // Oracle goes down: Oracle user gets 503 (NO failover to AWS), AWS user stays 200.
  oracleDown = true
  const rOracleDown = await fetch(`${root}/api/gateway?route=state`, { headers: { cookie: oracleCookie } })
  assert.equal(rOracleDown.status, 503)
  assert.match((await rOracleDown.json() as { error: string }).error, /Engine temporarily unavailable/i)

  const rAwsStillUp = await fetch(`${root}/api/gateway?route=state`, { headers: { cookie: awsCookie } })
  assert.equal(rAwsStillUp.status, 200)
  assert.equal((await rAwsStillUp.json() as { from: string }).from, 'aws')

  // Admin server health reports both servers, downSince on oracle, and aggregate user counts without PII.
  assert.equal((await fetch(`${root}/api/gateway?route=admin/servers`)).status, 401)
  const adminRes = await fetch(`${root}/api/gateway?route=admin/servers`, { headers: { authorization: `Bearer ${dualEnv.N009_ADMIN_TOKEN}` } })
  assert.equal(adminRes.status, 200)
  const adminBody = await adminRes.json() as { versionMatch: boolean; totals: { totalRegisteredUsers: number; totalActiveUsers: number }; servers: { serverId: string; status: string; downSince: string | null; version: string | null }[] }
  assert.equal(adminBody.totals.totalRegisteredUsers, 2)
  assert.equal(adminBody.totals.totalActiveUsers, 2)
  assert.equal(adminBody.servers.find(s => s.serverId === 'aws')?.status, 'up')
  assert.equal(adminBody.servers.find(s => s.serverId === 'oracle')?.status, 'down')
  assert.ok(adminBody.servers.find(s => s.serverId === 'oracle')?.downSince)
  assert.equal(adminBody.servers.find(s => s.serverId === 'aws')?.version, ENGINE_VERSION)
})

test('readonly token routes via registry to the correct server and reports versionMatch when both servers are up', async t => {
  const registry = new MemoryRegistry()
  const oracleWs = 'b'.repeat(64)
  registry.rows.set(oracleWs, { workspace_id: oracleWs, server_id: 'oracle', assigned_at: new Date().toISOString(), status: 'active' })

  const root = await serve(t, createGateway(
    () => ({ ...dualEnv, N009_READONLY_WORKSPACE: oracleWs }),
    async url => {
      const parsed = new URL(String(url))
      const isOracle = parsed.origin === dualEnv.N009_ENGINE_ORACLE
      if (parsed.pathname === '/api/health') {
        return new Response(JSON.stringify({ ok: true, workspaceIsolation: true, serverId: isOracle ? 'oracle' : 'aws', version: ENGINE_VERSION }), { headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ csrf: 'hide-me', source: isOracle ? 'oracle' : 'aws' }), { headers: { 'content-type': 'application/json' } })
    },
    undefined,
    undefined,
    () => registry,
  ))

  const auth = { authorization: `Bearer ${dualEnv.N009_READONLY_TOKEN}` }
  assert.equal((await fetch(`${root}/api/gateway?route=state`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
  assert.equal((await fetch(`${root}/api/gateway?route=state`, { method: 'POST', headers: auth })).status, 403)
  const ok = await fetch(`${root}/api/gateway?route=state`, { headers: auth })
  assert.equal(ok.status, 200)
  const data = await ok.json() as { csrf?: unknown; source: string }
  assert.equal(data.source, 'oracle')
  assert.equal(data.csrf, undefined)

  const admin = await fetch(`${root}/api/gateway?route=admin/servers`, { headers: { authorization: `Bearer ${dualEnv.N009_ADMIN_TOKEN}` } })
  const adminBody = await admin.json() as { versionMatch: boolean }
  assert.equal(adminBody.versionMatch, true)
})
