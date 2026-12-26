import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { cloudDispatch } from '../cloud-runtime/dispatch.mjs'
import type { CloudRequest, CloudResponse } from '../server/cloud/database.ts'
import { openIdentity, sealIdentity, tenantId, verifyGoogleUser, SignInServiceUnavailable } from '../cloud-runtime/identity.mjs'
import type { VerifiedUser } from '../cloud-runtime/identity.mjs'
import { createFirestoreRegistryFromEnv, resolveServerAssignment } from '../cloud-runtime/registry.mjs'
import type { RegistryStore, ServerId } from '../cloud-runtime/registry.mjs'

interface ServerTarget { id: ServerId; origin: URL; secret: string }
interface ServerHealthState { status: 'up' | 'down' | 'unknown'; downSince: string | null; checkedAt: string | null; version: string | null; workspaceIsolation: boolean | null; latencyMs: number | null; disk: { usedPercent: number; freeBytes: number; totalBytes: number; warning: boolean } | null }

function validateOrigin(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid engine origin.')
  }
  return url
}

function parseServers(env: NodeJS.ProcessEnv): { servers: Map<ServerId, ServerTarget>; sessionSecret: string } {
  const sessionSecret = (env.N009_GATEWAY_SECRET ?? '').trim()
  const servers = new Map<ServerId, ServerTarget>()
  const awsOrigin = (env.N009_ENGINE_AWS ?? '').trim()
  const oracleOrigin = (env.N009_ENGINE_ORACLE ?? '').trim()
  const legacyOrigin = (env.N009_ENGINE_ORIGIN ?? '').trim()
  if (awsOrigin) {
    const awsSecret = (env.N009_GATEWAY_SECRET_AWS ?? sessionSecret).trim()
    if (awsSecret.length < 32) throw new Error('Invalid AWS gateway secret.')
    servers.set('aws', { id: 'aws', origin: validateOrigin(awsOrigin), secret: awsSecret })
  }
  if (oracleOrigin) {
    const oracleSecret = (env.N009_GATEWAY_SECRET_ORACLE ?? '').trim()
    if (oracleSecret.length < 32) throw new Error('Invalid Oracle gateway secret.')
    servers.set('oracle', { id: 'oracle', origin: validateOrigin(oracleOrigin), secret: oracleSecret })
  }
  // Legacy single-engine fallback so existing live deployment continues without interruption.
  if (servers.size === 0 && legacyOrigin) {
    if (sessionSecret.length < 32) throw new Error('Invalid gateway secret.')
    servers.set('aws', { id: 'aws', origin: validateOrigin(legacyOrigin), secret: sessionSecret })
  }
  if (sessionSecret.length < 32 || servers.size === 0) throw new Error('Engine servers not configured.')
  return { servers, sessionSecret }
}

const COOKIE = '__Host-n009', REFRESH_COOKIE = '__Host-n009-refresh', REMEMBER_TTL = 30 * 24 * 60 * 60_000, TTL = 12 * 60 * 60_000
const READONLY_RATE_WINDOW_MS = 60_000, READONLY_MAX_PER_MIN = 30, READONLY_CHART_MAX_PER_MIN = 6
const READONLY_ALLOWED_QUERIES: Record<string, Set<string>> = {
  state: new Set(),
  analytics: new Set(['from', 'to', 'mode', 'strategy', 'product', 'group']),
  'history/orders-trades': new Set(['mode', 'from', 'to', 'sessionId']),
  'trades.csv': new Set(['strategy']),
  'orders.csv': new Set(['strategy']),
  'market/chart': new Set(['symbol']),
  insights: new Set(['mode']),
}
const SENSITIVE_KEYS = new Set([
  'csrf', 'account', 'accounts', 'clientcode', 'clientid', 'userid', 'username', 'uid', 'email', 'name',
  'phone', 'mobile', 'pan', 'funds', 'balance', 'margin', 'availablefunds', 'cash',
  'apikey', 'secret', 'password', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'credentials',
  'authorization', 'cookie', 'totp', 'otp', 'pin', 'linked', 'gatewaysecret',
])
const normalizeKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '')
function redactSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) if (s.length >= 8) out = out.replaceAll(s, '[REDACTED]')
  return out
}
function stripSensitive(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (Array.isArray(value)) return value.map(item => stripSensitive(item, secrets))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(normalizeKey(key))) continue
    result[key] = stripSensitive(item, secrets)
  }
  return result
}
const equal = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
const sign = (value: string, secret: string) => createHmac('sha256', secret).update(value).digest('hex')
const reply = (res: ServerResponse, status: number, body: object) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)) }
async function bodyOf(req: IncomingMessage & { body?: unknown }): Promise<string> {
  if (req.body !== undefined) {
    const text = typeof req.body === 'string' ? req.body : JSON.stringify(req.body)
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('too-large')
    return text
  }
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 2 * 1024 * 1024) throw new Error('too-large'); chunks.push(bytes) }
  return Buffer.concat(chunks).toString('utf8')
}

/** Authenticated stateless gateway only. SQLite and the trading loop stay on each user's assigned persistent engine. */
export function createGateway(
  environment: () => NodeJS.ProcessEnv = () => process.env,
  fetcher: typeof fetch = fetch,
  cloud: (request: CloudRequest, env: NodeJS.ProcessEnv) => Promise<CloudResponse> = cloudDispatch,
  verifyUser: (token: string, project: string, allowSessionRenewal?: boolean) => Promise<VerifiedUser> = verifyGoogleUser,
  registryFactory: (env: NodeJS.ProcessEnv) => RegistryStore | null = createFirestoreRegistryFromEnv,
) {
  const rateBuckets = new Map<string, { count: number; resetAt: number }>()
  const serverHealth = new Map<ServerId, ServerHealthState>()
  const recordHealth = (id: ServerId, up: boolean, version: string | null = null, workspaceIsolation: boolean | null = null, latencyMs: number | null = null, disk: ServerHealthState['disk'] = null) => {
    const nowIso = new Date().toISOString()
    const prev = serverHealth.get(id)
    serverHealth.set(id, {
      status: up ? 'up' : 'down',
      downSince: up ? null : (prev?.status === 'down' && prev.downSince ? prev.downSince : nowIso),
      checkedAt: nowIso,
      version: up ? version : (prev?.version ?? null),
      workspaceIsolation: up ? workspaceIsolation : null,
      latencyMs,
      disk: up ? disk : (prev?.disk ?? null),
    })
  }
  const consumeRate = (bucketKey: string, max: number): number => {
    const now = Date.now()
    const current = rateBuckets.get(bucketKey)
    if (!current || now >= current.resetAt) {
      rateBuckets.set(bucketKey, { count: 1, resetAt: now + READONLY_RATE_WINDOW_MS })
      return 0
    }
    if (current.count >= max) return Math.max(1, Math.ceil((current.resetAt - now) / 1000))
    current.count += 1
    return 0
  }
  return async function gateway(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff')
    const env = environment(), password = env.N009_DASHBOARD_PASSWORD ?? ''
    const hosted = env.N009_ENGINE_TRANSPORT === 'cloud'
    let secret = env.N009_GATEWAY_SECRET ?? ''
    let servers = new Map<ServerId, ServerTarget>()
    try {
      if (secret.length < 32 || password.length < 24) throw new Error()
      if (hosted) {
        if (!/^postgres(?:ql)?:\/\//.test(env.DATABASE_URL ?? '') || !/^[a-f0-9]{64}$/i.test(env.N009_STATE_KEY ?? '')) throw new Error()
      } else {
        const parsed = parseServers(env)
        servers = parsed.servers
        secret = parsed.sessionSecret
      }
    } catch { return reply(res, 503, { configured: false, error: 'Deployment setup required. Configure the engine connection and dashboard access in Vercel.' }) }
    const resolveTarget = async (workspaceId: string, allowAssign: boolean): Promise<{ target: ServerTarget } | { status: number; error: string }> => {
      let registry: RegistryStore | null = null
      try { registry = registryFactory(env) } catch { return { status: 503, error: 'Server registry temporarily unavailable.' } }
      if (!registry) {
        if (servers.size > 1) return { status: 503, error: 'Server registry is required for multi-server routing.' }
        const only = servers.values().next().value as ServerTarget | undefined
        return only ? { target: only } : { status: 503, error: 'No engine server configured.' }
      }
      try {
        const assignment = await resolveServerAssignment(registry, workspaceId, [...servers.keys()], { allowAssign })
        if (!assignment) return { status: 404, error: 'Workspace is not registered on any server.' }
        if (assignment.status !== 'active') return { status: 403, error: 'Workspace is disabled.' }
        const target = servers.get(assignment.server_id)
        if (!target) return { status: 503, error: 'Engine temporarily unavailable. Please try again later.' }
        return { target }
      } catch {
        return { status: 503, error: 'Server registry temporarily unavailable.' }
      }
    }
    const probeHealth = async (target: ServerTarget, workspaceId: string, signal: AbortSignal) => {
      const startedAt = Date.now()
      const headers: Record<string, string> = {
        'x-009-gateway-secret': target.secret,
        'x-009-workspace': sealIdentity({ tenant: workspaceId, expires: Date.now() + 60_000 }, target.secret, 'engine'),
      }
      try {
        const capability = await fetcher(new URL('/api/health', target.origin), { headers, redirect: 'error', signal })
        const latencyMs = Date.now() - startedAt
        if (!capability.ok) {
          recordHealth(target.id, false, null, null, latencyMs)
          return { ok: false as const, headers, status: 503, error: 'Engine temporarily unavailable. Please try again later.' }
        }
        const proof = await capability.json() as { workspaceIsolation?: unknown; version?: unknown; disk?: ServerHealthState['disk'] }
        const version = typeof proof?.version === 'string' ? proof.version : null
        const isolated = proof?.workspaceIsolation === true
        const disk = proof?.disk && typeof proof.disk.usedPercent === 'number' ? proof.disk : null
        recordHealth(target.id, true, version, isolated, latencyMs, disk)
        if (workspaceId !== 'owner' && !isolated) {
          return { ok: false as const, headers, status: 503, error: 'Separate user workspaces are not available on this engine.' }
        }
        return { ok: true as const, headers, version, isolated, latencyMs }
      } catch {
        recordHealth(target.id, false, null, null, Date.now() - startedAt)
        return { ok: false as const, headers, status: 503, error: 'Engine temporarily unavailable. Please try again later.' }
      }
    }
    const url = new URL(req.url ?? '/', 'https://dashboard.invalid')
    const route = url.searchParams.get('route') ?? url.pathname.replace(/^\/api\//, '')
    url.searchParams.delete('route')
    // Vercel rewrites `/api/:path*` to `/api/gateway?route=:path*` and also appends `path` matching the route segment(s).
    const rewritePaths = url.searchParams.getAll('path')
    if (rewritePaths.length > 0 && rewritePaths.join('/').replaceAll(',', '/') === route) {
      url.searchParams.delete('path')
    }
    if (!/^[a-zA-Z0-9_./-]+$/.test(route) || route.split('/').some(part => part === '.' || part === '..')) return reply(res, 400, { error: 'Invalid API route.' })
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    if (route === 'admin/servers') {
      const adminToken = (env.N009_ADMIN_TOKEN ?? '').trim()
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader)
      const offered = match?.[1] ?? ''
      if (adminToken.length < 32 || !offered || !equal(offered, adminToken)) return reply(res, 401, { error: 'Admin token required.' })
      if (req.method !== 'GET') return reply(res, 403, { error: 'Admin server status is read-only.' })
      let registryCounts: Record<ServerId, { active: number; disabled: number }> = { aws: { active: 0, disabled: 0 }, oracle: { active: 0, disabled: 0 } }
      let totalRegisteredUsers = 0, totalActiveUsers = 0, totalDisabledUsers = 0
      try {
        const registry = registryFactory(env)
        if (registry) {
          const all = await registry.list()
          totalRegisteredUsers = all.length
          for (const row of all) {
            if (row.status === 'active') { registryCounts[row.server_id].active++; totalActiveUsers++ }
            else { registryCounts[row.server_id].disabled++; totalDisabledUsers++ }
          }
        }
      } catch { /* health still returned below */ }
      const entries = await Promise.all([...servers.values()].map(async target => {
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8_000)
        try {
          await probeHealth(target, 'owner', controller.signal)
        } finally { clearTimeout(timer) }
        const h = serverHealth.get(target.id)
        return {
          serverId: target.id,
          status: h?.status ?? 'unknown',
          downSince: h?.downSince ?? null,
          checkedAt: h?.checkedAt ?? null,
          version: h?.version ?? null,
          workspaceIsolation: h?.workspaceIsolation ?? null,
          latencyMs: h?.latencyMs ?? null,
          disk: h?.disk ?? null,
          activeUsers: registryCounts[target.id].active,
          disabledUsers: registryCounts[target.id].disabled,
        }
      }))
      const versions = [...new Set(entries.map(e => e.version).filter(Boolean))]
      return reply(res, 200, {
        checkedAt: new Date().toISOString(),
        versionMatch: entries.length < 2 ? true : versions.length === 1 && entries.every(e => e.version !== null),
        totals: { totalRegisteredUsers, totalActiveUsers, totalDisabledUsers },
        servers: entries,
      })
    }
    if (/^Bearer\s+/i.test(authHeader)) {
      const logReadonly = (status: number) => console.log(JSON.stringify({ event: 'readonly_api', at: new Date().toISOString(), route, status }))
      const readonlyToken = (env.N009_READONLY_TOKEN ?? '').trim()
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader)
      const offered = match?.[1] ?? ''
      if (readonlyToken.length < 32 || !offered || !equal(offered, readonlyToken)) {
        logReadonly(401)
        return reply(res, 401, { error: 'Invalid read-only API token.' })
      }
      if (req.method !== 'GET') {
        logReadonly(403)
        return reply(res, 403, { error: 'Read-only API token allows GET requests only.' })
      }
      const allowedQueries = Object.hasOwn(READONLY_ALLOWED_QUERIES, route) ? READONLY_ALLOWED_QUERIES[route] : null
      if (!allowedQueries) {
        logReadonly(403)
        return reply(res, 403, { error: 'This route is not permitted for read-only access.' })
      }
      for (const key of url.searchParams.keys()) {
        if (!allowedQueries.has(key)) {
          logReadonly(400)
          return reply(res, 400, { error: 'Unsupported query parameter for read-only access.' })
        }
      }
      const tokenHash = createHash('sha256').update(offered).digest('hex').slice(0, 16)
      const totalWait = consumeRate(`total:${tokenHash}`, READONLY_MAX_PER_MIN)
      const chartWait = route === 'market/chart' ? consumeRate(`chart:${tokenHash}`, READONLY_CHART_MAX_PER_MIN) : 0
      const retryAfter = Math.max(totalWait, chartWait)
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter))
        logReadonly(429)
        return reply(res, 429, { error: 'Rate limit exceeded. Try again later.' })
      }
      const readonlyWorkspace = (env.N009_READONLY_WORKSPACE ?? '').trim()
      if (readonlyWorkspace !== 'owner' && !/^[a-f0-9]{64}$/.test(readonlyWorkspace)) {
        logReadonly(503)
        return reply(res, 503, { error: 'Read-only workspace is not configured.' })
      }
      if (hosted) {
        logReadonly(503)
        return reply(res, 503, { error: 'Read-only API access is not supported on cloud Paper transport.' })
      }
      const resolved = await resolveTarget(readonlyWorkspace, false)
      if ('error' in resolved) {
        logReadonly(resolved.status)
        return reply(res, resolved.status, { error: resolved.error })
      }
      const { target: server } = resolved
      const target = new URL(`/api/${route}`, server.origin); target.search = url.search
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25_000)
      res.on('close', () => controller.abort())
      try {
        const health = await probeHealth(server, readonlyWorkspace, controller.signal)
        if (!health.ok) {
          logReadonly(health.status)
          return reply(res, health.status, { error: health.error })
        }
        const upstream = await fetcher(target, { method: 'GET', headers: health.headers, redirect: 'error', signal: controller.signal })
        const contentType = upstream.headers.get('content-type') ?? ''
        const raw = await upstream.text()
        const secretsToRedact = [secret, password, readonlyToken, env.N009_GATEWAY_SECRET_AWS ?? '', env.N009_GATEWAY_SECRET_ORACLE ?? '', env.N009_ADMIN_TOKEN ?? '']
        res.statusCode = upstream.status
        for (const name of ['content-type', 'content-disposition']) { const value = upstream.headers.get(name); if (value) res.setHeader(name, value) }
        if (contentType.includes('application/json')) {
          try {
            const parsed = JSON.parse(raw) as unknown
            const sanitized = stripSensitive(parsed, secretsToRedact)
            res.end(JSON.stringify(sanitized))
          } catch {
            res.end(redactSecrets(raw, secretsToRedact))
          }
        } else {
          res.end(redactSecrets(raw, secretsToRedact))
        }
        logReadonly(upstream.status)
      } catch {
        recordHealth(server.id, false)
        logReadonly(502)
        if (!res.headersSent) reply(res, 502, { error: 'Engine temporarily unavailable. Please try again later.' })
        else res.end()
      } finally { clearTimeout(timer) }
      return
    }
    if (!['GET', 'HEAD'].includes(req.method ?? 'GET')) {
      const origin = req.headers.origin
      if (req.headers['sec-fetch-site'] === 'cross-site' || origin && origin !== `https://${req.headers.host}`) return reply(res, 403, { error: 'Cross-site requests are blocked.' })
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return reply(res, 415, { error: 'JSON request required.' })
    }
    const readCookie = (name: string) => (req.headers.cookie ?? '').split(';').map(item => item.trim()).find(item => item.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''
    const token = readCookie(COOKIE)
    const [expiry, signature = ''] = token.split('.')
    const legacyAuthenticated = /^\d+$/.test(expiry ?? '') && Number(expiry) > Date.now() && Number(expiry) <= Date.now() + TTL && equal(signature, sign(expiry, secret))
    const googleEnabled = !!env.N009_FIREBASE_PROJECT_ID && env.N009_MULTIUSER === 'true' && !hosted
    const identity = googleEnabled ? openIdentity(token, secret, `dashboard:${env.N009_FIREBASE_PROJECT_ID}`) : null
    const workspace = identity?.expires && identity.expires <= Date.now() + TTL ? identity.tenant : legacyAuthenticated ? 'owner' : null
    const authenticated = workspace !== null
    if (route === 'access') {
      if (req.method === 'GET') {
        const grant = authenticated && workspace !== 'owner' ? openIdentity(readCookie(REFRESH_COOKIE), secret, `refresh:${env.N009_FIREBASE_PROJECT_ID}`) : null
        const rememberedUntil = grant?.tenant === workspace && grant.expires <= Date.now() + REMEMBER_TTL ? grant.expires : null
        return reply(res, 200, { configured: true, authenticated, googleEnabled, user: !authenticated ? null : workspace === 'owner' ? { kind: 'owner', name: 'Workspace owner', email: null, expiresAt: Number(expiry) } : { kind: 'google', name: identity?.profile?.name || 'Google account', email: identity?.profile?.email || null, workspace: identity?.tenant, expiresAt: identity?.expires, rememberedUntil } })
      }
      if (req.method === 'DELETE') { res.setHeader('Set-Cookie', [COOKIE, REFRESH_COOKIE].map(name => `${name}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`)); return reply(res, 200, { authenticated: false }) }
      if (req.method !== 'POST') return reply(res, 405, { error: 'Method not allowed.' })
      try {
        const body = JSON.parse(await bodyOf(req)) as { password?: unknown; idToken?: unknown; resume?: unknown }
        if (body.idToken !== undefined) {
          if (!googleEnabled || typeof body.idToken !== 'string') return reply(res, 401, { error: 'Google sign-in is unavailable.' })
          try {
            const renewing = body.resume === true
            const grant = renewing ? openIdentity(readCookie(REFRESH_COOKIE), secret, `refresh:${env.N009_FIREBASE_PROJECT_ID}`) : null
            if (renewing && (!grant || grant.expires > Date.now() + REMEMBER_TTL)) throw new Error()
            const user = await verifyUser(body.idToken, env.N009_FIREBASE_PROJECT_ID!, renewing)
            const tenant = tenantId(`${env.N009_FIREBASE_PROJECT_ID}:${user.uid}`)
            if (renewing && grant?.tenant !== tenant) throw new Error()
            const expires = Math.min(user.expires, Date.now() + 60 * 60_000)
            if (!user.uid || user.uid.length > 128 || expires <= Date.now()) throw new Error()
            const session = sealIdentity({ tenant, expires, profile: { name: user.name?.slice(0, 100), email: user.email?.slice(0, 254) } }, secret, `dashboard:${env.N009_FIREBASE_PROJECT_ID}`)
            const cookies = [`${COOKIE}=${session}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${Math.floor((expires - Date.now()) / 1000)}`]
            if (!renewing) {
              const refresh = sealIdentity({ tenant, expires: Date.now() + REMEMBER_TTL }, secret, `refresh:${env.N009_FIREBASE_PROJECT_ID}`)
              cookies.push(`${REFRESH_COOKIE}=${refresh}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${REMEMBER_TTL / 1000}`)
            }
            res.setHeader('Set-Cookie', cookies)
            return reply(res, 200, { authenticated: true })
          } catch (error) {
            if (error instanceof SignInServiceUnavailable || error instanceof Error && error.name === 'SignInServiceUnavailable') return reply(res, 503, { error: 'Google verification is temporarily unavailable. Your saved sign-in is retained; retry shortly.' })
            return reply(res, 401, { error: 'Google sign-in could not be verified. Sign in again.' })
          }
        }
        if (typeof body.password !== 'string' || !equal(body.password, password)) return reply(res, 401, { error: 'Incorrect dashboard password.' })
        const expires = String(Date.now() + TTL)
        res.setHeader('Set-Cookie', [`${COOKIE}=${expires}.${sign(expires, secret)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${TTL / 1000}`, `${REFRESH_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`])
        return reply(res, 200, { authenticated: true })
      } catch { return reply(res, 400, { error: 'Invalid login request.' }) }
    }
    if (!authenticated) return reply(res, 401, { error: 'Unlock the private dashboard to continue.' })
    if (hosted) {
      try {
        const result = await cloud({ route, method: req.method ?? 'GET', query: url.search, csrf: typeof req.headers['x-009-csrf'] === 'string' ? req.headers['x-009-csrf'] : '', body: ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : await bodyOf(req) }, env)
        res.statusCode = result.status
        for (const name of ['content-type', 'content-disposition']) if (result.headers[name]) res.setHeader(name, result.headers[name])
        res.end(req.method === 'HEAD' ? undefined : result.body)
      } catch { reply(res, 503, { error: 'Hosted engine unavailable. Refresh status before repeating an action.' }) }
      return
    }
    const resolved = await resolveTarget(workspace!, true)
    if ('error' in resolved) return reply(res, resolved.status, { error: resolved.error })
    const { target: server } = resolved
    const target = new URL(`/api/${route}`, server.origin); target.search = url.search
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25_000)
    res.on('close', () => controller.abort())
    try {
      const health = await probeHealth(server, workspace!, controller.signal)
      if (!health.ok) return reply(res, health.status, { error: health.error })
      const headers: Record<string, string> = { ...health.headers }
      if (typeof req.headers['x-009-csrf'] === 'string') headers['x-009-csrf'] = req.headers['x-009-csrf']
      if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type']
      const body = ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : await bodyOf(req)
      const upstream = await fetcher(target, { method: req.method, headers, body, redirect: 'error', signal: controller.signal })
      res.statusCode = upstream.status
      for (const name of ['content-type', 'content-disposition', 'x-accel-buffering']) { const value = upstream.headers.get(name); if (value) res.setHeader(name, value) }
      if (upstream.body && req.method !== 'HEAD') await pipeline(Readable.fromWeb(upstream.body as never), res)
      else res.end()
    } catch {
      recordHealth(server.id, false)
      if (!res.headersSent) reply(res, 502, { error: 'Engine temporarily unavailable. Please try again later.' })
      else res.end()
    } finally { clearTimeout(timer) }
  }
}
export default createGateway()
