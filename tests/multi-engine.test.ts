import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Store } from '../server/store.ts'
import { MultiEngine } from '../server/multiEngine.ts'
import { createApp } from '../server/http.ts'
import { FakeBroker } from './helpers.ts'
import { istTime } from '../server/time.ts'
import { StrategyInsights } from '../server/insights.ts'
import { readDiskHealth } from '../server/diskHealth.ts'
import { confirmManualAction } from '../src/components/LegCard.tsx'
import { ENGINE_VERSION } from '../shared/version.ts'
import { DEFAULT_SETTINGS, SELL_DEFAULT_SETTINGS } from '../shared/settings.ts'
import type { TradingSession } from '../shared/model.ts'

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'n009-multi-'))
  const store = new Store(dir)
  const broker = new FakeBroker()
  const now = istTime('2026-12-28', '09:16')
  const saved = { apiKey: 'test-key', accessToken: 'test-token', account: 'TEST123', name: 'Test User', expiresAt: now + 86_400_000, authMethod: 'totp' as const }
  store.saveBroker(saved)
  broker.credentials = saved
  const feed = { status: 'disconnected' as const, lastTickAt: null, connect() {}, close() {}, onMark: () => {}, onChange: () => {} }
  const multi = new MultiEngine(broker, store, feed, () => now)
  await multi.restore()
  return { dir, store, broker, feed, multi, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('Paper mode runs BUY and SELL simultaneously in isolated slots and rejects BOTH', async () => {
  const s = await setup()
  try {
    await s.multi.start('paper', 'buy')
    await s.multi.start('paper', 'sell')
    await assert.rejects(() => s.multi.start('paper', 'both' as 'buy'), /Buy or Sell/i)
    const snap = s.multi.snapshot('csrf')
    assert.equal(snap.sessions?.buy?.status, 'armed')
    assert.equal(snap.sessions?.sell?.status, 'armed')
    assert.equal('both' in (snap.sessions ?? {}), false)
    assert.equal('both' in (snap.strategyProfiles ?? {}), false)
    assert.notEqual(snap.sessions?.buy?.id, snap.sessions?.sell?.id)
    assert.equal(s.broker.submitted.length, 0)

    // Stopping one slot leaves the other running.
    await s.multi.stop('sell')
    assert.equal(s.multi.sessionFor('buy')?.status, 'armed')
    assert.ok(['stopping', 'stopped'].includes(s.multi.sessionFor('sell')?.status ?? ''))

    // Stop all closes all remaining active slots.
    await s.multi.stop('all')
    assert.ok(['stopping', 'stopped'].includes(s.multi.sessionFor('buy')?.status ?? ''))
  } finally {
    s.cleanup()
  }
})

test('Live mode allows only one active strategy at a time to prevent broker position netting', async () => {
  const s = await setup()
  try {
    await s.multi.start('live', 'buy')
    await assert.rejects(() => s.multi.start('live', 'sell'), /Only one Live|already active/i)
    // Paper strategy can still run alongside the single Live strategy!
    await s.multi.start('paper', 'sell')
    assert.equal(s.multi.sessionFor('buy')?.mode, 'live')
    assert.equal(s.multi.sessionFor('sell')?.mode, 'paper')
    assert.equal(s.multi.sessionFor('sell')?.status, 'armed')
  } finally {
    s.cleanup()
  }
})

test('Store persists BUY and SELL slots and HTTP routes reject BOTH cleanly', async () => {
  const s = await setup()
  const app = createApp(s.multi.primary, process.cwd(), 4310, s.store, undefined, undefined, { multiEngine: s.multi })
  const server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const st = await (await fetch(`${base}/api/state`)).json() as { csrf: string; strategyProfiles: Record<string, unknown>; sessions: Record<string, unknown> }
    assert.equal('both' in st.strategyProfiles, false)
    assert.equal('both' in st.sessions, false)

    const headers = { 'content-type': 'application/json', 'x-009-csrf': st.csrf }
    for (const strategy of ['buy', 'sell']) {
      const r = await fetch(`${base}/api/strategy/start`, { method: 'POST', headers, body: JSON.stringify({ mode: 'paper', strategy }) })
      assert.equal(r.status, 202)
    }
    const rejectBothStart = await fetch(`${base}/api/strategy/start`, { method: 'POST', headers, body: JSON.stringify({ mode: 'paper', strategy: 'both' }) })
    assert.equal(rejectBothStart.status, 400)
    const rejectBothSettingsGet = await fetch(`${base}/api/strategy/settings?strategy=both`)
    assert.equal(rejectBothSettingsGet.status, 400)
    const rejectBothSettingsPost = await fetch(`${base}/api/strategy/settings`, { method: 'POST', headers, body: JSON.stringify({ ...DEFAULT_SETTINGS, direction: 'both' }) })
    assert.equal(rejectBothSettingsPost.status, 400)
    const rejectBothStop = await fetch(`${base}/api/strategy/stop`, { method: 'POST', headers, body: JSON.stringify({ strategy: 'both' }) })
    assert.equal(rejectBothStop.status, 400)
    const rejectBothProtection = await fetch(`${base}/api/strategy/protection`, { method: 'POST', headers, body: JSON.stringify({ strategy: 'both', pnlGuardEnabled: false }) })
    assert.equal(rejectBothProtection.status, 400)
    const rejectBothManual = await fetch(`${base}/api/strategy/manual`, { method: 'POST', headers, body: JSON.stringify({ strategy: 'both', action: 'exit_leg', side: 'CE' }) })
    assert.equal(rejectBothManual.status, 400)
    assert.equal((await fetch(`${base}/api/trades.csv?strategy=both`)).status, 400)
    assert.equal((await fetch(`${base}/api/orders.csv?strategy=both`)).status, 400)

    const after = await (await fetch(`${base}/api/state`)).json() as { sessions: Record<string, { status: string; id: string }> }
    assert.equal(after.sessions.buy.status, 'armed')
    assert.equal(after.sessions.sell.status, 'armed')
    assert.equal((await fetch(`${base}/api/trades.csv?strategy=buy`)).status, 200)
    assert.equal((await fetch(`${base}/api/orders.csv?strategy=sell`)).status, 200)

    const stopAll = await fetch(`${base}/api/strategy/stop`, { method: 'POST', headers, body: JSON.stringify({ strategy: 'all' }) })
    assert.equal(stopAll.status, 202)
  } finally {
    server.closeAllConnections()
    server.close()
    s.cleanup()
  }
})

test('Live manual actions require confirmation naming the strategy; Paper actions do not', () => {
  const prompts: string[] = []
  const liveSession = { mode: 'live' as const, settings: { ...DEFAULT_SETTINGS, direction: 'buy' as const } }
  const paperSession = { mode: 'paper' as const, settings: { ...SELL_DEFAULT_SETTINGS } }

  // Paper never calls confirmFn
  assert.equal(confirmManualAction(paperSession, 'Exit CE position on', msg => { prompts.push(msg); return false }), true)
  assert.equal(prompts.length, 0)

  // Live calls confirmFn with strategy name and honors cancel/accept
  assert.equal(confirmManualAction(liveSession, 'Exit CE position on', msg => { prompts.push(msg); return false }), false)
  assert.match(prompts[0], /LIVE BUY/)
  assert.equal(confirmManualAction(liveSession, 'Exit CE position on', msg => { prompts.push(msg); return true }), true)
})

test('Feed stale detection blocks new entries after 30s without ticks and reconnect re-subscribes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-feed-'))
  const store = new Store(dir)
  const broker = new FakeBroker()
  let now = istTime('2026-12-28', '09:16')
  const saved = { apiKey: 'test-key', accessToken: 'test-token', account: 'TEST123', name: 'Test User', expiresAt: now + 86_400_000, authMethod: 'totp' as const }
  store.saveBroker(saved)
  broker.credentials = saved
  let connects = 0
  const feed = {
    status: 'connected' as 'disconnected' | 'connecting' | 'connected',
    lastTickAt: null as number | null,
    connect() { connects++ },
    close() {},
    onMark: (_m: import('../shared/model.ts').Mark) => {},
    onChange: () => {},
  }
  const multi = new MultiEngine(broker, store, feed, () => now)
  try {
    await multi.restore()
    await multi.start('paper', 'buy')
    await multi.start('paper', 'sell')

    // No tick yet -> stale
    assert.equal(multi.isFeedStale(now), true)
    assert.equal(multi.slots.buy.isEntryFeedBlocked?.(), true)

    // Fresh tick arrives -> healthy for both slots
    feed.onMark({ token: '26000', price: 25000, receivedAt: now, source: 'websocket' })
    assert.equal(multi.isFeedStale(now + 10_000), false)
    assert.equal(multi.slots.buy.isEntryFeedBlocked?.(), false)

    // 31 seconds later with no tick -> stale warning & entries blocked
    assert.equal(multi.isFeedStale(now + 31_000), true)

    // Simulate disconnect + reconnect -> re-subscribes union of tokens
    const beforeConnects = connects
    feed.status = 'disconnected'
    feed.onChange()
    feed.status = 'connected'
    feed.onChange()
    assert.ok(connects > beforeConnects)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Restart recovery restores BUY and SELL paper sessions intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-restart-'))
  const now = istTime('2026-12-28', '09:16')
  const saved = { apiKey: 'test-key', accessToken: 'test-token', account: 'TEST123', name: 'Test User', expiresAt: now + 86_400_000, authMethod: 'totp' as const }
  const feed = { status: 'disconnected' as const, lastTickAt: null, connect() {}, close() {}, onMark: () => {}, onChange: () => {} }

  const store1 = new Store(dir)
  store1.saveBroker(saved)
  const broker1 = new FakeBroker(); broker1.credentials = saved
  const multi1 = new MultiEngine(broker1, store1, feed, () => now)
  await multi1.restore()
  await multi1.start('paper', 'buy')
  await multi1.start('paper', 'sell')
  const idsBefore = {
    buy: multi1.sessionFor('buy')?.id,
    sell: multi1.sessionFor('sell')?.id,
  }
  await multi1.checkpointForRestart()
  store1.close()

  // Simulate process restart with brand-new Store & MultiEngine
  const store2 = new Store(dir)
  const broker2 = new FakeBroker(); broker2.credentials = saved
  const multi2 = new MultiEngine(broker2, store2, feed, () => now)
  await multi2.restore()
  assert.equal(multi2.sessionFor('buy')?.id, idsBefore.buy)
  assert.equal(multi2.sessionFor('sell')?.id, idsBefore.sell)
  assert.equal(multi2.sessionFor('buy')?.status, 'armed')
  assert.equal(multi2.sessionFor('sell')?.status, 'armed')
  store2.close()
  rmSync(dir, { recursive: true, force: true })
})

test('Insights includes per-strategy BUY/SELL breakdown (without BOTH), preserves legacy records, disk health, and bumped version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-insights-'))
  const store = new Store(dir)
  try {
    const mkSession = (id: string, dirSettings: Record<string, unknown>, pnl: number, reason: 'TARGET_2' | 'STOP_LOSS'): TradingSession => ({
      id, date: '2026-12-26', account: 'TEST123', mode: 'paper', status: 'stopped', message: 'done',
      atm: 25000, expiry: '2026-12-31', legs: {}, pending: null, pnlVerified: true, activity: [], orderAudit: [],
      settings: dirSettings as unknown as typeof DEFAULT_SETTINGS,
      trades: dirSettings.direction === 'sell'
        ? [
            { id: `${id}-in`, orderId: `${id}-o1`, at: 1000, mode: 'paper', side: 'CE', symbol: 'NIFTY25000CE', transaction: 'SELL', quantity: 65, price: 100, reason: 'BREAKOUT', pnl: null },
            { id: `${id}-out`, orderId: `${id}-o2`, at: 2000, mode: 'paper', side: 'CE', symbol: 'NIFTY25000CE', transaction: 'BUY', quantity: 65, price: 100 - pnl / 65, reason, pnl },
          ]
        : [
            { id: `${id}-in`, orderId: `${id}-o1`, at: 1000, mode: 'paper', side: 'CE', symbol: 'NIFTY25000CE', transaction: 'BUY', quantity: 65, price: 100, reason: 'BREAKOUT', pnl: null },
            { id: `${id}-out`, orderId: `${id}-o2`, at: 2000, mode: 'paper', side: 'CE', symbol: 'NIFTY25000CE', transaction: 'SELL', quantity: 65, price: 100 + pnl / 65, reason, pnl },
          ],
    })
    store.saveSession(mkSession('s-buy', { ...DEFAULT_SETTINGS, direction: 'buy' }, 650, 'TARGET_2'))
    store.saveSession(mkSession('s-sell', { ...SELL_DEFAULT_SETTINGS }, -325, 'STOP_LOSS'))
    // Legacy archived BOTH record stays in SQLite untouched without exposing a BOTH breakdown bucket.
    store.saveSession(mkSession('s-both-legacy', { ...DEFAULT_SETTINGS, direction: 'both' }, 1300, 'TARGET_2'))

    const insights = new StrategyInsights(dir, store, () => null)
    const report = insights.analyze('paper')
    assert.equal(report.byStrategy?.buy.grossPnl, 650)
    assert.equal(report.byStrategy?.buy.targetExits, 1)
    assert.equal(report.byStrategy?.sell.grossPnl, -325)
    assert.equal(report.byStrategy?.sell.stopLossExits, 1)
    assert.equal('both' in (report.byStrategy ?? {}), false)
    assert.equal(report.stats.grossPnl, 1625)
    assert.ok(store.get('session:history:s-both-legacy'), 'legacy BOTH history record must remain intact')

    const disk = readDiskHealth(dir)
    assert.ok(disk && disk.totalBytes > 0 && typeof disk.warning === 'boolean')
    assert.equal(ENGINE_VERSION, '2027.01.01-nifty-target-v1')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TOTP verify syncs broker.connected and phase across BUY and SELL slots even when primaryDir changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-totp-sync-'))
  const store = new Store(dir)
  const now = istTime('2026-12-28', '09:16')
  const saved = { apiKey: 'test-key', accessToken: 'test-token', account: 'TEST123', name: 'Test User', expiresAt: now + 86_400_000, authMethod: 'totp' as const }
  const broker = new FakeBroker() as FakeBroker & {
    login?: (u: string, p: string) => Promise<void>
    verify?: (c: string, m: 'otp' | 'totp', k: string) => Promise<typeof saved>
  }
  broker.verify = async () => saved
  const feed = { status: 'disconnected' as const, lastTickAt: null, connect() {}, close() {}, onMark: () => {}, onChange: () => {} }
  const multi = new MultiEngine(broker, store, feed, () => now)
  try {
    store.saveBroker({ ...saved, expiresAt: now - 1000 })
    broker.credentials = { ...saved, expiresAt: now - 1000 }
    await multi.restore()
    assert.equal(multi.snapshot('csrf').broker.connected, false)

    const flowId = await multi.slots.buy.beginTotp(undefined)
    await multi.slots.buy.verifyLogin(flowId, '123456', 'totp')

    await multi.start('paper', 'sell')
    const snap = multi.snapshot('csrf')
    assert.equal(snap.broker.connected, true)
    assert.equal(snap.broker.connection?.phase, 'connected')
    assert.equal(multi.slots.buy.connected(), true)
    assert.equal(multi.slots.sell.connected(), true)

    await multi.stop('sell')
    await multi.slots.buy.disconnect()
    const afterDisconnect = multi.snapshot('csrf')
    assert.equal(afterDisconnect.broker.connected, false)
    assert.equal(afterDisconnect.broker.connection?.phase, 'idle')
    assert.equal(multi.slots.sell.connected(), false)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
