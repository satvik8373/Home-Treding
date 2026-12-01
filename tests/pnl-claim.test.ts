import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_SETTINGS, pnlClaimLimits, sameSettings, validateSettings } from '../shared/settings.ts'
import { StrategySettingsPanel } from '../src/components/StrategySettingsPanel.tsx'
import { StrategyTopBar } from '../src/components/StrategyTopBar.tsx'
import { RulesDialog } from '../src/components/RulesDialog.tsx'
import { PortfolioHeroCard } from '../src/components/PortfolioHeroCard.tsx'
import { applyFill } from '../server/strategy.ts'
import { replay } from '../server/backtest/replay.ts'
import { dataset } from '../server/backtest/validation.ts'
import { istTime } from '../server/time.ts'
import { DAY, bar, contract, fixture } from './helpers.ts'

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

test('backtest replay closes immediately on Profit Claim or Loss Claim and ignores further bars', () => {
  const c = (time: string, open: number, high: number, low: number, close: number) => ({
    start: istTime(DAY, time),
    end: istTime(DAY, time) + 300_000,
    open,
    high,
    low,
    close,
  })
  const makeBars = (overrides: Record<string, [number, number, number, number]>) => {
    const start0 = istTime(DAY, '09:15')
    const cutoffStart = istTime(DAY, '15:10')
    const ceBars = []
    const peBars = []
    for (let start = start0; start <= cutoffStart; start += 300_000) {
      const hhmm = new Date(start + 330 * 60_000).toISOString().slice(11, 16)
      const [o, h, l, cl] = overrides[hhmm] ?? (hhmm === '09:15' ? [100, 100, 100, 100] : [99, 100, 98, 99])
      ceBars.push(c(hhmm, o, h, l, cl))
      peBars.push(c(hhmm, 95, 96, 94, 95))
    }
    return dataset({
      version: 1,
      date: DAY,
      spotReferenceClose: 25000,
      contracts: { CE: contract('CE'), PE: contract('PE') },
      candles: { CE: ceBars, PE: peBars },
    }, istTime(DAY, '16:00'), 'import')
  }

  // Profit Claim +₹2600 (entry 260 qty @100 -> ₹110 triggers before Target 1 ₹120; later 09:35 breakout ignored)
  const profitData = makeBars({
    '09:20': [100, 102, 100, 101], // breakout signal
    '09:25': [100, 114, 100, 101], // enter @100, intrabar reaches ₹110 (+₹2600)
    '09:30': [100, 100, 99, 99],   // reset below breakout
    '09:35': [101, 105, 100, 102], // would re-enter if session had not stopped!
  })
  const profitResult = replay(profitData, {
    slippagePoints: 0,
    feePerOrder: 0,
    strategySettings: validateSettings({ ...DEFAULT_SETTINGS, enabledSides: ['CE'], pnlGuardEnabled: true, profitClaimInr: 2600, lossClaimInr: 0 }),
  })
  assert.deepEqual(profitResult.fills.map(f => [f.reason, f.price]), [['BREAKOUT', 100], ['PROFIT_CLAIM', 110]])
  assert.equal(profitResult.grossPnl, 2600)

  // Loss Claim -₹1560 (entry 260 qty @100 -> ₹94 triggers before STOP_LOSS ₹75; later bars ignored)
  const lossData = makeBars({
    '09:20': [100, 102, 100, 101],
    '09:25': [100, 101, 92, 99],   // intrabar touches ₹94 (-₹1560) before stop 75
    '09:35': [101, 105, 100, 102],
  })
  const lossResult = replay(lossData, {
    slippagePoints: 0,
    feePerOrder: 0,
    strategySettings: validateSettings({ ...DEFAULT_SETTINGS, enabledSides: ['CE'], pnlGuardEnabled: true, profitClaimInr: 0, lossClaimInr: 1560 }),
  })
  assert.deepEqual(lossResult.fills.map(f => [f.reason, f.price]), [['BREAKOUT', 100], ['LOSS_CLAIM', 94]])
  assert.equal(lossResult.grossPnl, -1560)

  // Same profit dataset with toggle OFF continues normally (ignores +₹2600, exits via reset/session end)
  const offResult = replay(profitData, {
    slippagePoints: 0,
    feePerOrder: 0,
    strategySettings: validateSettings({ ...DEFAULT_SETTINGS, enabledSides: ['CE'], pnlGuardEnabled: false, profitClaimInr: 2600, lossClaimInr: 1560 }),
  })
  assert.equal(offResult.fills.some(f => f.reason === 'PROFIT_CLAIM' || f.reason === 'LOSS_CLAIM'), false)
})
