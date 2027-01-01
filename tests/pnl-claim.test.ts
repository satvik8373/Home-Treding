import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS, SELL_DEFAULT_SETTINGS, pnlClaimLimits, sameSettings, validateSettings } from '../shared/settings.ts'
import { StrategySettingsPanel } from '../src/components/StrategySettingsPanel.tsx'
import { StrategyTopBar } from '../src/components/StrategyTopBar.tsx'
import { RulesDialog } from '../src/components/RulesDialog.tsx'
import { PortfolioHeroCard } from '../src/components/PortfolioHeroCard.tsx'
import { applyFill } from '../server/strategy.ts'
import { Controller } from '../server/controller.ts'
import { Store } from '../server/store.ts'
import { MultiEngine } from '../server/multiEngine.ts'
import { createApp } from '../server/http.ts'
import { istTime } from '../server/time.ts'
import { DAY, FakeBroker, bar, contract, fixture } from './helpers.ts'

test('pnl claim settings validate toggle, limits, defaults and sameSettings', () => {
  assert.deepEqual(validateSettings(DEFAULT_SETTINGS), DEFAULT_SETTINGS)
  assert.deepEqual(pnlClaimLimits(DEFAULT_SETTINGS), { enabled: false, profitClaimInr: 0, lossClaimInr: 0 })

  const offRemembered = validateSettings({ ...DEFAULT_SETTINGS, pnlGuardEnabled: false, profitClaimInr: 5000, lossClaimInr: 2000 })
  assert.equal(offRemembered.pnlGuardEnabled, false)
  assert.equal(offRemembered.profitClaimInr, 5000)
  assert.equal(offRemembered.lossClaimInr, 2000)
  assert.equal(sameSettings(DEFAULT_SETTINGS, offRemembered), true, 'toggle OFF preserves as-is effective rules')

  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, pnlGuardEnabled: true, profitClaimInr: 0, lossClaimInr: 0 }), /Profit Claim or Loss Claim amount above 0/)
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, pnlGuardEnabled: 'yes' }), /pnlGuardEnabled/)
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, profitClaimInr: -1 }), /profitClaimInr/)
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, lossClaimInr: -5 }), /lossClaimInr/)

  const profitOnly = validateSettings({ ...DEFAULT_SETTINGS, pnlGuardEnabled: true, profitClaimInr: 4500, lossClaimInr: 0 })
  assert.deepEqual(pnlClaimLimits(profitOnly), { enabled: true, profitClaimInr: 4500, lossClaimInr: 0 })
  assert.equal(sameSettings(DEFAULT_SETTINGS, profitOnly), false)
})

test('settings UI, top bar, rules and hero reflect P&L Claim toggle and claimed state', () => {
  const offHtml = renderToStaticMarkup(createElement(StrategySettingsPanel, {
    saved: DEFAULT_SETTINGS,
    effective: DEFAULT_SETTINGS,
    active: false,
    online: true,
    working: '',
    action: async () => null,
  }))
  assert.match(offHtml, /Profit &amp; Loss Claim/)
  assert.match(offHtml, /role="switch"/)
  assert.match(offHtml, /Off \(as-is rules\)/)

  const onSettings = validateSettings({ ...DEFAULT_SETTINGS, pnlGuardEnabled: true, profitClaimInr: 5000, lossClaimInr: 2000 })
  const onHtml = renderToStaticMarkup(createElement(StrategySettingsPanel, {
    saved: onSettings,
    effective: onSettings,
    active: false,
    online: true,
    working: '',
    action: async () => null,
  }))
  assert.match(onHtml, /checked=""/)
  assert.match(onHtml, /\+₹5,000 \/ −₹2,000/)

  const barOn = renderToStaticMarkup(createElement(StrategyTopBar, { settings: onSettings, locked: false, working: '' }))
  const barOff = renderToStaticMarkup(createElement(StrategyTopBar, { settings: DEFAULT_SETTINGS, locked: false, working: '' }))
  assert.match(barOn, /Claim.*\+₹5,000 \/ −₹2,000/)
  assert.doesNotMatch(barOff, /Claim/)

  const rulesOn = renderToStaticMarkup(createElement(RulesDialog, { onClose() {}, settings: onSettings }))
  assert.match(rulesOn, /P&amp;L Claim/)
  assert.match(rulesOn, /\+₹5,000 profit or −₹2,000 loss/)

  const heroClaimed = renderToStaticMarkup(createElement(PortfolioHeroCard, {
    locked: false,
    connected: true,
    online: true,
    working: '',
    now: istTime(DAY, '10:30'),
    mode: 'paper',
    setMode() {},
    liveAck: false,
    setLiveAck() {},
    action: async () => null,
    settings: onSettings,
    session: {
      id: 'claimed-1',
      date: DAY,
      mode: 'paper',
      account: 'test',
      status: 'stopped',
      message: 'Profit Claim reached.',
      atm: 25000,
      expiry: '2026-10-27',
      legs: {},
      pending: null,
      pnlVerified: true,
      claimTriggered: 'PROFIT_CLAIM',
      trades: [],
      activity: [],
      settings: onSettings,
    },
  }))
  assert.match(heroClaimed, /<button class="hero-action-btn btn-primary" disabled=""/)
  assert.match(heroClaimed, /Profit Claim closed today’s session/)
})

test('toggle OFF ignores configured claim rupee thresholds and preserves normal targets/stops', async () => {
  const f = await fixture()
  f.controller.saveStrategySettings({ ...DEFAULT_SETTINGS, entryLots: 3, target1Lots: 1, pnlGuardEnabled: false, profitClaimInr: 100, lossClaimInr: 100 })
  await f.start('paper')
  const session = f.controller.session!
  applyFill(session, { id: 'buy-ce', tag: 'buy-ce', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 195, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-1', quantity: 195, average: 100, status: 'COMPLETE' }, f.now())

  f.setTime(istTime(DAY, '09:26'))
  f.feed.onMark({ token: contract('CE').token, price: 105, receivedAt: f.now(), source: 'websocket' })
  await f.controller.pump()
  assert.equal(session.legs.CE!.position?.quantity, 195, 'profit above +₹100 does not trigger when toggle is OFF')
  assert.equal(session.status, 'running')

  f.feed.onMark({ token: contract('CE').token, price: 98, receivedAt: f.now(), source: 'websocket' })
  await f.controller.pump()
  assert.equal(session.legs.CE!.position?.quantity, 195, 'loss beyond -₹100 does not trigger when toggle is OFF')
  assert.equal(session.status, 'running')
})

test('Live Profit Claim closes all open legs immediately without waiting for targets and locks day session', async () => {
  const f = await fixture()
  f.controller.saveStrategySettings({ ...DEFAULT_SETTINGS, entryLots: 3, target1Lots: 1, target1Points: 20, target2Points: 40, pnlGuardEnabled: true, profitClaimInr: 3000, lossClaimInr: 2000 })
  await f.start('live')
  const session = f.controller.session!
  session.legs.CE!.pendingBreakout = { candle: bar('09:20', 101), evaluatedAt: f.now() }

  applyFill(session, { id: 'e1', tag: 'e1', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 195, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'ORD-1', quantity: 195, average: 100, status: 'COMPLETE' }, f.now())
  applyFill(session, { id: 'e2', tag: 'e2', side: 'PE', symbol: contract('PE').symbol, transaction: 'BUY', quantity: 195, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'ORD-2', quantity: 195, average: 100, status: 'COMPLETE' }, f.now())
  f.broker.holdings.set(contract('CE').symbol, 195)
  f.broker.holdings.set(contract('PE').symbol, 195)
  f.broker.plans.push({ average: 112 }, { average: 104 })

  // Combined open profit: 195*(112-100) + 195*(104-100) = 2340 + 780 = 3120 >= 3000 (both well below 120 T1)
  f.setTime(istTime(DAY, '09:30'))
  f.feed.onMark({ token: contract('CE').token, price: 112, receivedAt: f.now(), source: 'websocket' })
  f.feed.onMark({ token: contract('PE').token, price: 104, receivedAt: f.now(), source: 'websocket' })
  await f.controller.pump()
  await f.controller.pump()

  assert.equal(session.claimTriggered, 'PROFIT_CLAIM')
  assert.equal(session.status, 'stopped')
  assert.equal(session.legs.CE!.position, null)
  assert.equal(session.legs.PE!.position, null)
  assert.equal(session.legs.CE!.pendingBreakout, null)
  assert.deepEqual(f.broker.submitted.map(o => [o.side, o.transaction, o.reason, o.quantity]), [
    ['CE', 'SELL', 'PROFIT_CLAIM', 195],
    ['PE', 'SELL', 'PROFIT_CLAIM', 195],
  ])
  await assert.rejects(() => f.controller.start('live'), /Profit Claim already closed/)
})

test('Paper Loss Claim combines realized and open P&L to stop early before reference stop or candle exit', async () => {
  const f = await fixture()
  f.controller.saveStrategySettings({ ...DEFAULT_SETTINGS, entryLots: 3, target1Lots: 1, stopLossPoints: 25, pnlGuardEnabled: true, profitClaimInr: 5000, lossClaimInr: 1500 })
  await f.start('paper')
  const session = f.controller.session!

  // Realize -650 loss on PE earlier
  applyFill(session, { id: 'p-in', tag: 'p-in', side: 'PE', symbol: contract('PE').symbol, transaction: 'BUY', quantity: 65, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-1', quantity: 65, average: 100, status: 'COMPLETE' }, f.now())
  applyFill(session, { id: 'p-out', tag: 'p-out', side: 'PE', symbol: contract('PE').symbol, transaction: 'SELL', quantity: 65, reason: 'LOWER_CLOSE', submittedAt: f.now() }, { orderId: 'PAPER-2', quantity: 65, average: 90, status: 'COMPLETE' }, f.now())
  assert.equal(session.legs.PE!.realized, -650)

  // Open CE @ 100 (qty 195); price 95 gives -975 open => total = -1625 <= -1500 (above 75 STOP_LOSS & 99.91 LOWER_CLOSE)
  applyFill(session, { id: 'c-in', tag: 'c-in', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 195, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-3', quantity: 195, average: 100, status: 'COMPLETE' }, f.now())

  f.setTime(istTime(DAY, '09:32'))
  f.feed.onMark({ token: contract('CE').token, price: 95, receivedAt: f.now(), source: 'websocket' })
  await f.controller.pump()

  assert.equal(session.claimTriggered, 'LOSS_CLAIM')
  assert.equal(session.status, 'stopped')
  assert.equal(session.legs.CE!.position, null)
  assert.equal(session.trades.at(-1)!.reason, 'LOSS_CLAIM')
  await assert.rejects(() => f.controller.start('paper'), /Loss Claim already closed/)
})

test('BUY and SELL profiles always expose explicit protection fields and backfill missing legacy keys', async () => {
  const f = await fixture()
  // Simulate a legacy SELL profile saved without any protection fields (exact live bug reported).
  const legacySell: Record<string, unknown> = { ...SELL_DEFAULT_SETTINGS }
  delete legacySell.pnlGuardEnabled
  delete legacySell.profitClaimInr
  delete legacySell.lossClaimInr
  delete legacySell.squareOffEnabled
  f.store.put('strategy:settings:sell', legacySell)

  const restarted = new Controller(f.broker, f.store, f.feed, f.now)
  for (const dir of ['buy', 'sell'] as const) {
    const profile = restarted.strategySettings(dir)
    assert.equal(profile.pnlGuardEnabled, false)
    assert.equal(profile.profitClaimInr, 0)
    assert.equal(profile.lossClaimInr, 0)
    assert.equal(profile.squareOffEnabled, true)
  }
  const backfilledRaw = f.store.get<Record<string, unknown>>('strategy:settings:sell')!
  assert.equal(backfilledRaw.pnlGuardEnabled, false)
  assert.equal(backfilledRaw.profitClaimInr, 0)
  assert.equal(backfilledRaw.lossClaimInr, 0)
  assert.equal(backfilledRaw.squareOffEnabled, true)
})

test('Paper mode proof: SELL protection set live while running triggers square-off on profit/loss limit and blocks re-entry', async () => {
  // 1) SELL Profit Claim set via saveStrategySettings while running with already-breached open short position.
  const f = await fixture()
  await f.controller.start('paper', 'sell')
  for (let i = 0; i < 30 && (!f.controller.session?.legs.CE || f.controller.busy); i++) await new Promise(resolve => setImmediate(resolve))
  const s = f.controller.session!
  applyFill(s, { id: 'sell-ce', tag: 'sell-ce', side: 'CE', symbol: contract('CE').symbol, transaction: 'SELL', quantity: 260, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-S1', quantity: 260, average: 100, status: 'COMPLETE' }, f.now())
  // Short CE profit: 260 * (100 - 94) = +1560 >= +1000
  f.setTime(istTime(DAY, '09:35'))
  f.feed.onMark({ token: contract('CE').token, price: 94, receivedAt: f.now(), source: 'websocket' })
  f.controller.saveStrategySettings({ ...SELL_DEFAULT_SETTINGS, pnlGuardEnabled: true, profitClaimInr: 1000, lossClaimInr: 800 })
  assert.equal(s.settings?.pnlGuardEnabled, true)
  assert.equal(s.settings?.profitClaimInr, 1000)
  assert.equal(s.settings?.lossClaimInr, 800)
  await new Promise(resolve => setImmediate(resolve))
  await f.controller.pump()

  assert.equal(s.claimTriggered, 'PROFIT_CLAIM')
  assert.equal(s.status, 'stopped')
  assert.equal(s.legs.CE!.position, null)
  assert.equal(s.trades.at(-1)!.transaction, 'BUY')
  assert.equal(s.trades.at(-1)!.reason, 'PROFIT_CLAIM')
  await assert.rejects(() => f.controller.start('paper', 'sell'), /Profit Claim already closed/)
  await assert.rejects(() => f.controller.manualAction({ action: 'force_entry', side: 'CE', direction: 'sell' }), /P&L Claim closed/)

  // 2) SELL Loss Claim updated via updateCurrentProtection while running triggers immediate square-off + blocks new entry.
  const g = await fixture()
  await g.controller.start('paper', 'sell')
  for (let i = 0; i < 30 && (!g.controller.session?.legs.PE || g.controller.busy); i++) await new Promise(resolve => setImmediate(resolve))
  const sg = g.controller.session!
  applyFill(sg, { id: 'sell-pe', tag: 'sell-pe', side: 'PE', symbol: contract('PE').symbol, transaction: 'SELL', quantity: 260, reason: 'BREAKOUT', submittedAt: g.now() }, { orderId: 'PAPER-S2', quantity: 260, average: 100, status: 'COMPLETE' }, g.now())
  // Short PE loss: 260 * (100 - 105) = -1300 <= -1000
  g.setTime(istTime(DAY, '09:38'))
  g.feed.onMark({ token: contract('PE').token, price: 105, receivedAt: g.now(), source: 'websocket' })
  await g.controller.updateCurrentProtection({ strategy: 'sell', pnlGuardEnabled: true, profitClaimInr: 5000, lossClaimInr: 1000 })

  assert.equal(sg.claimTriggered, 'LOSS_CLAIM')
  assert.equal(sg.status, 'stopped')
  assert.equal(sg.legs.PE!.position, null)
  assert.equal(sg.trades.at(-1)!.transaction, 'BUY')
  assert.equal(sg.trades.at(-1)!.reason, 'LOSS_CLAIM')
  await assert.rejects(() => g.controller.start('paper', 'sell'), /Loss Claim already closed/)
  await assert.rejects(() => g.controller.manualAction({ action: 'force_entry', side: 'PE', direction: 'sell' }), /P&L Claim closed/)
})

test('Paper mode proof: BUY protection set via saveStrategySettings while running survives restart and deducts estimated fees', async () => {
  const f = await fixture()
  await f.controller.start('paper', 'buy')
  for (let i = 0; i < 30 && (!f.controller.session?.legs.CE || f.controller.busy); i++) await new Promise(resolve => setImmediate(resolve))
  const s = f.controller.session!
  s.settings = { ...s.settings!, feePerOrderEstimate: 20 }
  applyFill(s, { id: 'buy-ce', tag: 'buy-ce', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-B1', quantity: 260, average: 100, status: 'COMPLETE' }, f.now())

  // Gross open = 260 * (105 - 100) = +1300, fee = 20*1 = 20 => net = 1280.
  // With limit 1290, net (1280) does NOT trigger yet even though gross (1300) > 1290!
  f.setTime(istTime(DAY, '09:40'))
  f.feed.onMark({ token: contract('CE').token, price: 105, receivedAt: f.now(), source: 'websocket' })
  f.controller.saveStrategySettings({ ...DEFAULT_SETTINGS, feePerOrderEstimate: 20, pnlGuardEnabled: true, profitClaimInr: 1290, lossClaimInr: 900 })
  await new Promise(resolve => setImmediate(resolve))
  await f.controller.pump()
  assert.equal(s.claimTriggered, undefined, 'fee deduction keeps net ₹1280 below ₹1290 limit')
  assert.equal(s.legs.CE!.position?.quantity, 260)

  // Now lower limit to 1200 => net (1280) >= 1200 triggers immediate square-off!
  f.controller.saveStrategySettings({ ...DEFAULT_SETTINGS, feePerOrderEstimate: 20, pnlGuardEnabled: true, profitClaimInr: 1200, lossClaimInr: 900 })
  await new Promise(resolve => setImmediate(resolve))
  await f.controller.pump()

  assert.equal(s.claimTriggered, 'PROFIT_CLAIM')
  assert.equal(s.status, 'stopped')
  assert.equal(s.legs.CE!.position, null)
  assert.equal(s.trades.at(-1)!.reason, 'PROFIT_CLAIM')
  await assert.rejects(() => f.controller.start('paper', 'buy'), /Profit Claim already closed/)
  await assert.rejects(() => f.controller.manualAction({ action: 'force_entry', side: 'CE', direction: 'buy' }), /P&L Claim closed/)

  // Restart retains saved BUY protection values.
  const restarted = new Controller(f.broker, f.store, f.feed, f.now)
  assert.equal(restarted.strategySettings('buy').pnlGuardEnabled, true)
  assert.equal(restarted.strategySettings('buy').profitClaimInr, 1200)
  assert.equal(restarted.strategySettings('buy').lossClaimInr, 900)
  assert.equal(restarted.session?.settings?.pnlGuardEnabled, true)
})

test('Paper mode proof: BUY Loss Claim with fee deduction closes both legs, blocks start/force_entry/switch_side, and persists across restart', async () => {
  const f = await fixture()
  await f.controller.start('paper', 'buy')
  for (let i = 0; i < 30 && (!f.controller.session?.legs.CE || f.controller.busy); i++) await new Promise(resolve => setImmediate(resolve))
  const s = f.controller.session!
  s.settings = { ...s.settings!, feePerOrderEstimate: 50, stopLossPoints: 25 }
  applyFill(s, { id: 'b-ce', tag: 'b-ce', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 195, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-LC1', quantity: 195, average: 100, status: 'COMPLETE' }, f.now())
  applyFill(s, { id: 'b-pe', tag: 'b-pe', side: 'PE', symbol: contract('PE').symbol, transaction: 'BUY', quantity: 195, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'PAPER-LC2', quantity: 195, average: 100, status: 'COMPLETE' }, f.now())

  // Gross open: CE 195*(97-100)=-585, PE 195*(98-100)=-390 => gross = -975.
  // Fees: 50 * 2 fills = 100 => net = -1075 <= -1000 Loss Claim (gross alone -975 would NOT have breached -1000!).
  f.setTime(istTime(DAY, '09:42'))
  f.feed.onMark({ token: contract('CE').token, price: 97, receivedAt: f.now(), source: 'websocket' })
  f.feed.onMark({ token: contract('PE').token, price: 98, receivedAt: f.now(), source: 'websocket' })
  await f.controller.updateCurrentProtection({ strategy: 'buy', pnlGuardEnabled: true, profitClaimInr: 0, lossClaimInr: 1000 })

  assert.equal(s.claimTriggered, 'LOSS_CLAIM')
  assert.equal(s.claimPnl, -1075)
  assert.equal(s.status, 'stopped')
  assert.equal(s.legs.CE!.position, null)
  assert.equal(s.legs.PE!.position, null)
  assert.deepEqual(s.trades.slice(-2).map(t => [t.side, t.transaction, t.reason]), [
    ['CE', 'SELL', 'LOSS_CLAIM'],
    ['PE', 'SELL', 'LOSS_CLAIM'],
  ])
  await assert.rejects(() => f.controller.start('paper', 'buy'), /Loss Claim already closed/)
  await assert.rejects(() => f.controller.manualAction({ action: 'force_entry', side: 'CE', direction: 'buy' }), /P&L Claim closed/)
  await assert.rejects(() => f.controller.manualAction({ action: 'switch_side', side: 'CE', direction: 'buy' }), /P&L Claim closed/)

  const restarted = new Controller(f.broker, f.store, f.feed, f.now)
  assert.equal(restarted.strategySettings('buy').pnlGuardEnabled, true)
  assert.equal(restarted.strategySettings('buy').lossClaimInr, 1000)
  assert.equal(restarted.session?.claimTriggered, 'LOSS_CLAIM')
})

test('Paper mode proof: HTTP /api/strategy/protection updates stop-loss and loss limits live for BUY and SELL and survives SQLite restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-prot-loss-'))
  let now = istTime(DAY, '09:20') + 1000
  const savedBroker = { apiKey: 'test-key', accessToken: 'test-token', account: 'TEST123', name: 'Test User', expiresAt: istTime(DAY, '23:59'), authMethod: 'totp' as const }
  const feed = {
    status: 'connected' as const,
    lastTickAt: now,
    connect() {},
    close() {},
    onMark: (_m: import('../shared/model.ts').Mark) => {},
    onChange: () => {},
  }

  const store1 = new Store(dir)
  store1.saveBroker(savedBroker)
  const broker1 = new FakeBroker(); broker1.credentials = savedBroker
  const multi1 = new MultiEngine(broker1, store1, feed, () => now)
  const app1 = createApp(multi1.primary, process.cwd(), 4310, store1, undefined, undefined, { multiEngine: multi1 })
  const server1 = createServer(app1)
  await new Promise<void>(resolve => server1.listen(0, '127.0.0.1', resolve))
  try {
    await multi1.restore()
    await multi1.start('paper', 'buy')
    await multi1.start('paper', 'sell')
    for (let i = 0; i < 40 && (!multi1.sessionFor('buy')?.legs.CE || !multi1.sessionFor('sell')?.legs.CE || multi1.slots.buy.busy || multi1.slots.sell.busy); i++) {
      await new Promise(resolve => setImmediate(resolve))
    }

    const base1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`
    const st1 = await (await fetch(`${base1}/api/state`)).json() as { csrf: string }
    const headers1 = { 'content-type': 'application/json', 'x-009-csrf': st1.csrf }

    // Set distinct live protection + stopLossPoints on BUY and SELL via HTTP.
    assert.equal((await fetch(`${base1}/api/strategy/protection`, {
      method: 'POST', headers: headers1,
      body: JSON.stringify({ strategy: 'buy', pnlGuardEnabled: true, profitClaimInr: 4000, lossClaimInr: 1200, stopLossPoints: 8 }),
    })).status, 200)
    assert.equal((await fetch(`${base1}/api/strategy/protection`, {
      method: 'POST', headers: headers1,
      body: JSON.stringify({ strategy: 'sell', pnlGuardEnabled: true, profitClaimInr: 3500, lossClaimInr: 900, stopLossPoints: 6 }),
    })).status, 200)

    const buyS = multi1.sessionFor('buy')!
    const sellS = multi1.sessionFor('sell')!
    assert.equal(buyS.settings?.stopLossPoints, 8)
    assert.equal(buyS.settings?.lossClaimInr, 1200)
    assert.equal(sellS.settings?.stopLossPoints, 6)
    assert.equal(sellS.settings?.lossClaimInr, 900)

    // Verify GET /api/strategy/settings returns identical protection values for both BUY and SELL.
    const buyGet = await (await fetch(`${base1}/api/strategy/settings?strategy=buy`)).json() as { saved: Record<string, unknown>; effective: Record<string, unknown> }
    const sellGet = await (await fetch(`${base1}/api/strategy/settings?strategy=sell`)).json() as { saved: Record<string, unknown>; effective: Record<string, unknown> }
    assert.equal(buyGet.saved.lossClaimInr, 1200)
    assert.equal(buyGet.effective.stopLossPoints, 8)
    assert.equal(sellGet.saved.lossClaimInr, 900)
    assert.equal(sellGet.effective.stopLossPoints, 6)

    // UI renders explicit protection & loss values for SELL profile as well as BUY.
    const sellUi = renderToStaticMarkup(createElement(StrategySettingsPanel, {
      saved: validateSettings(sellGet.saved), effective: validateSettings(sellGet.effective),
      active: true, online: true, working: '', action: async () => null,
    }))
    assert.match(sellUi, /Profit &amp; Loss Claim/)
    assert.match(sellUi, /\+₹3,500 \/ −₹900/)
    assert.match(sellUi, /value="900"/)

    // Trigger SELL STOP_LOSS via live tick above ref (100 + 6 = 106) and BUY STOP_LOSS below ref (100 - 8 = 92).
    applyFill(buyS, { id: 'h-buy', tag: 'h-buy', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 65, reason: 'BREAKOUT', submittedAt: now }, { orderId: 'P-HB', quantity: 65, average: 100, status: 'COMPLETE' }, now)
    applyFill(sellS, { id: 'h-sell', tag: 'h-sell', side: 'PE', symbol: contract('PE').symbol, transaction: 'SELL', quantity: 65, reason: 'BREAKOUT', submittedAt: now }, { orderId: 'P-HS', quantity: 65, average: 100, status: 'COMPLETE' }, now)

    now = istTime(DAY, '09:45')
    feed.lastTickAt = now
    feed.onMark({ token: contract('CE').token, price: 92, receivedAt: now, source: 'websocket' })
    feed.onMark({ token: contract('PE').token, price: 106, receivedAt: now, source: 'websocket' })
    await new Promise(resolve => setImmediate(resolve))
    await multi1.pump()

    assert.equal(buyS.legs.CE!.position, null)
    assert.equal(buyS.trades.at(-1)!.reason, 'STOP_LOSS')
    assert.equal(sellS.legs.PE!.position, null)
    assert.equal(sellS.trades.at(-1)!.reason, 'STOP_LOSS')
    assert.equal(sellS.trades.at(-1)!.transaction, 'BUY')

    // Now test live tick triggering SELL LOSS_CLAIM on a subsequent short entry (loss = 260 * (100-104) = -1040 <= -900, below ref+6 stop 106!).
    applyFill(sellS, { id: 'h-sell2', tag: 'h-sell2', side: 'CE', symbol: contract('CE').symbol, transaction: 'SELL', quantity: 260, reason: 'MANUAL_ENTRY', submittedAt: now }, { orderId: 'P-HS2', quantity: 260, average: 100, status: 'COMPLETE' }, now)
    now = istTime(DAY, '09:46')
    feed.lastTickAt = now
    feed.onMark({ token: contract('CE').token, price: 104, receivedAt: now, source: 'websocket' })
    await new Promise(resolve => setImmediate(resolve))
    await multi1.pump()
    assert.equal(sellS.claimTriggered, 'LOSS_CLAIM')
    assert.equal(sellS.status, 'stopped')
    assert.equal(sellS.legs.CE!.position, null)
    assert.equal(sellS.trades.at(-1)!.reason, 'LOSS_CLAIM')

    await multi1.checkpointForRestart()
  } finally {
    server1.closeAllConnections()
    server1.close()
    store1.close()
  }

  // Restart from SQLite on disk and confirm BUY & SELL protection + loss settings persist verbatim.
  const store2 = new Store(dir)
  const broker2 = new FakeBroker(); broker2.credentials = savedBroker
  const multi2 = new MultiEngine(broker2, store2, feed, () => now)
  await multi2.restore()
  try {
    assert.equal(multi2.strategySettings('buy').pnlGuardEnabled, true)
    assert.equal(multi2.strategySettings('buy').profitClaimInr, 4000)
    assert.equal(multi2.strategySettings('buy').lossClaimInr, 1200)
    assert.equal(multi2.strategySettings('buy').stopLossPoints, 8)
    assert.equal(multi2.strategySettings('sell').pnlGuardEnabled, true)
    assert.equal(multi2.strategySettings('sell').profitClaimInr, 3500)
    assert.equal(multi2.strategySettings('sell').lossClaimInr, 900)
    assert.equal(multi2.strategySettings('sell').stopLossPoints, 6)
    assert.equal(multi2.sessionFor('sell')?.claimTriggered, 'LOSS_CLAIM')
  } finally {
    store2.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
