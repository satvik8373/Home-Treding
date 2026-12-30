import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_SETTINGS, SELL_DEFAULT_SETTINGS, isSquareOffEnabled, sameSettings, validateSettings } from '../shared/settings.ts'
import { applyFill } from '../server/strategy.ts'
import { Store } from '../server/store.ts'
import { MultiEngine } from '../server/multiEngine.ts'
import { createApp } from '../server/http.ts'
import { istTime } from '../server/time.ts'
import { StrategySettingsPanel } from '../src/components/StrategySettingsPanel.tsx'
import { DAY, FakeBroker, contract, fixture } from './helpers.ts'

test('POST /api/strategy/settings saves while running, syncs MultiEngine slots, and survives refresh + engine restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-settings-persist-'))
  const now = istTime(DAY, '09:20') + 1000
  const savedBroker = { apiKey: 'test-key', accessToken: 'test-token', account: 'TEST123', name: 'Test User', expiresAt: istTime('2026-10-27', '23:59'), authMethod: 'totp' as const }
  const feed = { status: 'connected' as const, lastTickAt: null, connect() {}, close() {}, onMark: () => {}, onChange: () => {} }

  const store1 = new Store(dir)
  store1.saveBroker(savedBroker)
  const broker1 = new FakeBroker(); broker1.credentials = savedBroker
  const multi1 = new MultiEngine(broker1, store1, feed, () => now)
  const app1 = createApp(multi1.slots.buy, process.cwd(), 4310, store1, undefined, undefined, { multiEngine: multi1 })
  const server1 = createServer(app1)
  await new Promise<void>(resolve => server1.listen(0, '127.0.0.1', resolve))
  try {
    await multi1.restore()
    await multi1.start('paper', 'sell')
    for (let i = 0; i < 30 && (!multi1.sessionFor('sell')?.legs.CE || multi1.slots.sell.busy); i++) await new Promise(r => setImmediate(r))
    const base1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`
    const st1 = await (await fetch(`${base1}/api/state`)).json() as { csrf: string }
    const headers1 = { 'content-type': 'application/json', 'x-009-csrf': st1.csrf }

    const buyPayload = { ...DEFAULT_SETTINGS, direction: 'buy' as const, entryLots: 6, target1Lots: 3, squareOffEnabled: false, pnlGuardEnabled: true, profitClaimInr: 5000, lossClaimInr: 2500 }
    const saveBuy = await fetch(`${base1}/api/strategy/settings`, { method: 'POST', headers: headers1, body: JSON.stringify(buyPayload) })
    assert.equal(saveBuy.status, 200)
    const saveBuyJson = await saveBuy.json() as { saved: Record<string, unknown> }
    assert.equal(saveBuyJson.saved.entryLots, 6)
    assert.equal(saveBuyJson.saved.squareOffEnabled, false)
    assert.equal(saveBuyJson.saved.pnlGuardEnabled, true)
    assert.equal(saveBuyJson.saved.profitClaimInr, 5000)

    const sellPayload = { ...SELL_DEFAULT_SETTINGS, entryLots: 5, target1Lots: 2, stopLossPoints: 18 }
    const saveSell = await fetch(`${base1}/api/strategy/settings`, { method: 'POST', headers: headers1, body: JSON.stringify(sellPayload) })
    assert.equal(saveSell.status, 200)

    // Toggle squareOffEnabled via /api/strategy/protection while SELL is running.
    const toggleSell = await fetch(`${base1}/api/strategy/protection`, { method: 'POST', headers: headers1, body: JSON.stringify({ strategy: 'sell', squareOffEnabled: false }) })
    assert.equal(toggleSell.status, 200)
    assert.equal(multi1.sessionFor('sell')!.settings!.squareOffEnabled, false)

    // Simulated refresh: both /api/state and /api/strategy/settings return updated values across slots.
    const refreshedState = await (await fetch(`${base1}/api/state`)).json() as { strategyProfiles: Record<string, Record<string, unknown>> }
    assert.equal(refreshedState.strategyProfiles.buy.entryLots, 6)
    assert.equal(refreshedState.strategyProfiles.buy.squareOffEnabled, false)
    assert.equal(refreshedState.strategyProfiles.buy.pnlGuardEnabled, true)
    assert.equal(refreshedState.strategyProfiles.sell.entryLots, 5)
    assert.equal(refreshedState.strategyProfiles.sell.stopLossPoints, 18)
    assert.equal(refreshedState.strategyProfiles.sell.squareOffEnabled, false)

    const buyReload = await (await fetch(`${base1}/api/strategy/settings?strategy=buy`)).json() as { saved: Record<string, unknown> }
    assert.equal(buyReload.saved.entryLots, 6)
    assert.equal(buyReload.saved.squareOffEnabled, false)
    assert.equal(buyReload.saved.profitClaimInr, 5000)
    await multi1.checkpointForRestart()
  } finally {
    server1.closeAllConnections()
    server1.close()
    store1.close()
  }

  // Full engine restart from SQLite on disk.
  const store2 = new Store(dir)
  const broker2 = new FakeBroker(); broker2.credentials = savedBroker
  const multi2 = new MultiEngine(broker2, store2, feed, () => now)
  const app2 = createApp(multi2.slots.buy, process.cwd(), 4310, store2, undefined, undefined, { multiEngine: multi2 })
  const server2 = createServer(app2)
  await new Promise<void>(resolve => server2.listen(0, '127.0.0.1', resolve))
  try {
    await multi2.restore()
    const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`
    const afterRestart = await (await fetch(`${base2}/api/state`)).json() as { strategyProfiles: Record<string, Record<string, unknown>> }
    assert.equal(afterRestart.strategyProfiles.buy.entryLots, 6)
    assert.equal(afterRestart.strategyProfiles.buy.squareOffEnabled, false)
    assert.equal(afterRestart.strategyProfiles.buy.pnlGuardEnabled, true)
    assert.equal(afterRestart.strategyProfiles.sell.entryLots, 5)
    assert.equal(afterRestart.strategyProfiles.sell.stopLossPoints, 18)
    assert.equal(afterRestart.strategyProfiles.sell.squareOffEnabled, false)
  } finally {
    server2.closeAllConnections()
    server2.close()
    store2.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('square-off ON closes at 15:10 cutoff; square-off OFF skips 15:10 auto square-off (still keeps SL/manual Stop)', async () => {
  assert.equal(isSquareOffEnabled(DEFAULT_SETTINGS), true)
  assert.equal(sameSettings(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, squareOffEnabled: true }), true)
  assert.equal(sameSettings(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, squareOffEnabled: false }), false)
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, squareOffEnabled: 'off' }), /squareOffEnabled/)

  const f = await fixture()
  await f.start('paper')
  const s = f.controller.session!
  s.settings = validateSettings({ ...DEFAULT_SETTINGS, product: 'NRML', cutoff: '15:10', squareOffEnabled: true })
  applyFill(s, { id: 'buy-in', tag: 'buy-in', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-1', quantity: 260, average: 120, status: 'COMPLETE' }, f.now())

  f.setTime(istTime(DAY, '15:10'))
  f.mark('CE', 130)
  await f.controller.pump()
  assert.equal(s.status, 'stopped')
  assert.equal(s.legs.CE!.position, null)
  assert.equal(s.trades.at(-1)!.reason, 'SESSION_END')

  const g = await fixture()
  await g.start('paper')
  const sg = g.controller.session!
  sg.settings = validateSettings({ ...DEFAULT_SETTINGS, cutoff: '15:10', squareOffEnabled: false, stopLossPoints: 25 })
  applyFill(sg, { id: 'buy-off', tag: 'buy-off', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: g.now() }, { orderId: 'PAPER-2', quantity: 260, average: 120, status: 'COMPLETE' }, g.now())

  g.setTime(istTime(DAY, '15:10'))
  g.mark('CE', 125)
  await g.controller.pump()
  assert.equal(sg.status, 'running')
  assert.equal(sg.legs.CE!.position!.quantity, 260)

  // Manual Stop still closes immediately.
  await g.controller.stop()
  await g.controller.pump()
  assert.equal(sg.status, 'stopped')
  assert.equal(sg.legs.CE!.position, null)
  assert.equal(sg.trades.at(-1)!.reason, 'MANUAL_STOP')
})

test('settings UI renders Square-off ON/OFF toggle inside Protection & session and no Carry Forward card', () => {
  const html = renderToStaticMarkup(createElement(StrategySettingsPanel, {
    saved: DEFAULT_SETTINGS, effective: DEFAULT_SETTINGS, active: false, online: true, working: '', action: async () => null,
  }))
  assert.match(html, /Enable automatic Square-off time/)
  assert.doesNotMatch(html, /Carry Forward \(Overnight\)/)
  assert.doesNotMatch(html, /Square Off &amp; Carry Forward/)
  assert.doesNotMatch(html, /Enable Carry Forward overnight/)
  assert.doesNotMatch(html, /Enable Carry Forward Reference Stop/)
})
