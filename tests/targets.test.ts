import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SETTINGS, sameSettings, validateSettings, productFor } from '../shared/settings.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StrategySettingsPanel } from '../src/components/StrategySettingsPanel.tsx'
import { targetPrice, targetDeadline, niftyLevels, niftyTargetLevel } from '../shared/targets.ts'
import { INDEX_TOKEN } from '../server/broker.ts'
import { LegCard } from '../src/components/LegCard.tsx'
import { applyFill, targetSignal, priceExitSignal } from '../server/strategy.ts'
import { DAY, fixture, contract } from './helpers.ts'
import { istTime } from '../server/time.ts'
import type { StrategySettings } from '../shared/settings.ts'

test('target types validate and legacy settings keep point-based defaults', () => {
  assert.equal(productFor(DEFAULT_SETTINGS), 'MIS')
  assert.equal(productFor(validateSettings({ ...DEFAULT_SETTINGS, product: 'NRML' })), 'NRML')
  assert.equal(sameSettings(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, product: 'MIS' }), true)
  assert.equal(sameSettings(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, product: 'NRML' }), false)
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, product: 'CNC' }), /NIFTY options/)
  assert.deepEqual(validateSettings(DEFAULT_SETTINGS), DEFAULT_SETTINGS)
  assert.equal(sameSettings(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, target1Rule: { kind: 'points', value: 20 }, target2Rule: { kind: 'points', value: 40 } }), true)
  assert.equal(targetPrice(DEFAULT_SETTINGS, 1, 200), 220)
  for (const rule of [{ kind: 'percent', value: 0 }, { kind: 'price', value: NaN }, { kind: 'minutes', value: 1.5 }, { kind: 'clock', time: '' }, { kind: 'clock', time: '09:99' }, { kind: 'clock', time: '15:15' }, { kind: 'unknown', value: 5 }]) {
    assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, target1Rule: rule }))
  }
  for (const kind of ['minutes', 'percent', 'points', 'price']) assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, target1Rule: { kind, value: 20 }, target2Rule: { kind, value: 10 } }))
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, target1Rule: { kind: 'clock', time: '11:00' }, target2Rule: { kind: 'clock', time: '10:00' } }))
  assert.doesNotThrow(() => validateSettings({ ...DEFAULT_SETTINGS, target1Rule: { kind: 'minutes', value: 10 }, target2Rule: { kind: 'percent', value: 5 } }))
})

test('settings renders only Price and Time choices and saving preferences preserves the locked day snapshot', async () => {
  const f = await fixture(); await f.start('paper')
  const before = JSON.stringify(f.controller.session!.settings)
  const saved = f.controller.saveStrategySettings({ ...DEFAULT_SETTINGS, target1Rule: { kind: 'minutes', value: 10 }, target2Rule: { kind: 'clock', time: '11:00' } })
  assert.equal(JSON.stringify(f.controller.session!.settings), before)
  assert.deepEqual(f.store.get('strategy:settings'), saved)
  const html = renderToStaticMarkup(createElement(StrategySettingsPanel, { saved, effective: DEFAULT_SETTINGS, active: true, online: true, working: '', action: async () => null }))
  for (const kind of ['price', 'time', 'nifty_points']) assert.equal((html.match(new RegExp(`option value="${kind}"`, 'g')) ?? []).length, 2)
  assert.equal((html.match(/<option /g) ?? []).length, 8, 'two broker products and three Exit-by choices per target')
  assert.doesNotMatch(html, /Minutes after original entry/)
  assert.match(html, /Saved duration: 10 min after entry/)
  assert.equal((html.match(/type="time"/g) ?? []).length, 3, 'both targets use clock inputs, plus square-off')
  assert.match(html, /max="15:09"/)
  assert.match(html, /Exit time · IST/)
  assert.match(html, /Day Trade \(MIS\)/)
  assert.match(html, /Carry Forward \(NRML\)/)
  assert.equal(f.broker.submitted.length, 0)
})

test('price targets support points, percentage and fixed premium; T2 cannot skip T1', async () => {
  const f = await fixture(); await f.start('paper')
  const l = f.controller.session!.legs.CE!
  l.position = { average: 200, quantity: 260, entryQuantity: 260, target1Remaining: 130, entryAt: f.now() }
  for (const [kind, value, expected] of [['points', 20, 220], ['percent', 20, 240], ['price', 260, 260]] as const) {
    const s = { ...DEFAULT_SETTINGS, target1Rule: { kind, value } }
    assert.equal(targetPrice(s, 1, 200), expected)
    assert.equal(targetSignal(l, expected - 0.01, s, f.now()), null)
    assert.equal(targetSignal(l, expected, s, f.now()), 'TARGET_1')
  }
  const s: StrategySettings = { ...DEFAULT_SETTINGS, target1Rule: { kind: 'minutes', value: 10 }, target2Rule: { kind: 'price', value: 190 } }
  assert.equal(targetSignal(l, 210, s, f.now()), null)
  l.position.target1Remaining = 0
  assert.equal(targetSignal(l, 210, s, f.now()), 'TARGET_2')
})

test('time exits use original entry, work at a loss, survive persistence and retain stop priority', async () => {
  const f = await fixture(); await f.start('paper')
  const session = f.controller.session!, entryAt = istTime(DAY, '09:25') + 1234
  session.settings = { ...DEFAULT_SETTINGS, target1Rule: { kind: 'minutes', value: 10 }, target2Rule: { kind: 'minutes', value: 20 } }
  applyFill(session, { id: 'buy', tag: 'tag', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: entryAt - 100 }, { orderId: 'paper', status: 'COMPLETE', quantity: 260, average: 200 }, entryAt)
  const l = session.legs.CE!
  assert.equal(l.position!.entryAt, entryAt)
  assert.equal(targetSignal(l, 190, session.settings, entryAt + 600_000 - 1), null)
  assert.equal(targetSignal(l, 190, session.settings, entryAt + 600_000), 'TARGET_1')
  assert.equal(priceExitSignal(l, 75, session.settings, entryAt + 600_000), 'STOP_LOSS')
  l.position!.target1Remaining = 0
  const restored = JSON.parse(JSON.stringify(l))
  assert.equal(targetSignal(restored, 180, session.settings, entryAt + 1200_000), 'TARGET_2')
  assert.equal(targetPrice(session.settings, 2, 200), null)
  assert.equal(targetDeadline(session.settings, 2, entryAt, DAY), entryAt + 1200_000)
  assert.equal(targetDeadline(session.settings, 2, undefined, DAY), null, 'never invent missing entry time')
  const clock: StrategySettings = { ...DEFAULT_SETTINGS, target1Rule: { kind: 'clock', time: '10:30' } }
  l.position!.target1Remaining = 130
  assert.equal(targetSignal(l, 180, clock, istTime(DAY, '10:29')), null)
  assert.equal(targetSignal(l, 180, clock, istTime(DAY, '10:30')), 'TARGET_1')
})

test('each target can be disabled independently in execution', async () => {
  for (const [one, two, expected] of [[false, false, []], [false, true, ['TARGET_2']], [true, false, ['TARGET_1']], [true, true, ['TARGET_1', 'TARGET_2']]] as const) {
    const f = await fixture(); await f.start('paper')
    const s = f.controller.session!
    s.settings = validateSettings({ ...DEFAULT_SETTINGS, target1Enabled: one, target2Enabled: two })
    const entry = { id:'entry', tag:'entry', side:'CE' as const, symbol:contract('CE').symbol, transaction:'BUY' as const, quantity:260, reason:'BREAKOUT' as const, submittedAt:f.now() }
    applyFill(s,entry,{orderId:'test',quantity:260,average:100,status:'COMPLETE'},f.now())
    assert.equal(targetSignal(s.legs.CE!,145,s.settings,f.now()), expected[0] ?? null)
    assert.equal(targetPrice(s.settings,1,100),one ? 120 : null)
    assert.equal(targetPrice(s.settings,2,100),two ? 140 : null)
    const html = renderToStaticMarkup(createElement(StrategySettingsPanel,{saved:s.settings,effective:s.settings,active:false,online:true,working:'',action:async()=>null}))
    assert.match(html,/Enable Target 1/); assert.match(html,/Enable Target 2/)
    assert.equal((html.match(/<fieldset disabled=""/g) ?? []).length,Number(!one)+Number(!two))
  }
})

test('no-target mode preserves regular exits and closes at the configured 15:15 cutoff', async () => {
  const f = await fixture(); await f.start('paper')
  const s = f.controller.session!
  s.settings = validateSettings({...DEFAULT_SETTINGS,target1Enabled:false,target2Enabled:false,cutoff:'15:15'})
  assert.equal(s.settings.cutoff,'15:15')
  applyFill(s,{id:'entry',tag:'entry',side:'CE',symbol:contract('CE').symbol,transaction:'BUY',quantity:260,reason:'BREAKOUT',submittedAt:f.now()},{orderId:'test',quantity:260,average:100,status:'COMPLETE'},f.now())
  f.setTime(istTime(DAY,'15:10'));f.mark('CE',150);await f.controller.pump()
  assert.equal(s.legs.CE!.position!.quantity,260)
  f.setTime(istTime(DAY,'15:15'));f.mark('CE',150);await f.controller.pump()
  assert.equal(s.status,'stopped');assert.equal(s.trades.at(-1)!.reason,'SESSION_END')
  const l = {...s.legs.CE!,position:{average:100,quantity:260,entryQuantity:260,target1Remaining:0}}
  assert.equal(priceExitSignal(l,75,s.settings,f.now()),'STOP_LOSS')
})

test('both targets enabled keep normal exits before square-off, with the original 15:10 default', async () => {
  assert.equal(DEFAULT_SETTINGS.cutoff,'15:10')
  for (const direction of ['buy','sell'] as const) {
    const f = await fixture(); await f.start('paper')
    const s = f.controller.session!
    s.settings = {...DEFAULT_SETTINGS,direction,target1Enabled:true,target2Enabled:true}
    const short = direction === 'sell'
    applyFill(s,{id:'entry',tag:'entry',side:'CE',symbol:contract('CE').symbol,transaction:short?'SELL':'BUY',quantity:260,reason:'BREAKOUT',submittedAt:f.now()},{orderId:'test',quantity:260,average:100,status:'COMPLETE'},f.now())
    f.setTime(istTime(DAY,'09:30')); f.mark('CE',short?60:140)
    await f.controller.pump(); await f.controller.pump()
    assert.deepEqual(s.trades.map(trade=>trade.reason),['BREAKOUT','TARGET_1','TARGET_2'])
    assert.equal(s.legs.CE!.position,null)
    assert.equal(f.now(),istTime(DAY,'09:30'))
  }
})

test('controller pump executes due time targets without requiring a new candle or a profitable price', async () => {
  const f = await fixture(); await f.start('paper')
  const s = f.controller.session!, entry = istTime(DAY, '09:25')
  s.settings = { ...DEFAULT_SETTINGS, target1Rule: { kind: 'minutes', value: 10 }, target2Rule: { kind: 'minutes', value: 20 } }
  applyFill(s, { id: 'buy', tag: 'buy', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: entry }, { orderId: 'PAPER-test', quantity: 260, average: 200, status: 'COMPLETE' }, entry)
  for (const [time, quantity] of [['09:34', 260], ['09:35', 130], ['09:44', 130], ['09:45', 0]] as const) {
    f.setTime(istTime(DAY, time)); f.mark('CE', 190)
    await f.controller.pump()
    assert.equal(s.legs.CE!.position?.quantity ?? 0, quantity)
  }
  assert.deepEqual(s.trades.map(t => t.reason), ['BREAKOUT', 'TARGET_1', 'TARGET_2'])
  assert.equal(s.trades[1].pnl, -1300)
  assert.equal(f.broker.submitted.length, 0, 'Paper scheduling never sends a broker order')
})

test('nifty_points Target 1 triggers on NIFTY upper + 99 pts for BUY CE & SELL PE, and mirror lower - 99 pts for BUY PE & SELL CE', async () => {
  // Choose spot opening close whose +0.09% upper breakout is exactly 23450.00.
  const spotRefClose = Math.round((23450 / 1.0009 + Number.EPSILON) * 100) / 100
  assert.equal(niftyLevels(spotRefClose, DEFAULT_SETTINGS).upper, 23450)
  const expectedLower = niftyLevels(spotRefClose, DEFAULT_SETTINGS).lower

  const buySettings = validateSettings({ ...DEFAULT_SETTINGS, direction: 'buy', target1Rule: { kind: 'nifty_points', value: 99 }, target2Rule: { kind: 'points', value: 40 } })
  const sellSettings = validateSettings({ ...DEFAULT_SETTINGS, direction: 'sell', target1Rule: { kind: 'nifty_points', value: 99 }, target2Rule: { kind: 'points', value: 40 } })
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, target1Rule: { kind: 'nifty_points', value: 0 } }))
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, target1Rule: { kind: 'nifty_points', value: 5001 } }))

  assert.equal(targetPrice(buySettings, 1, 100), null)
  assert.equal(niftyTargetLevel(buySettings, 1, 'CE', spotRefClose)?.level, 23549)
  assert.equal(niftyTargetLevel(sellSettings, 1, 'PE', spotRefClose)?.level, 23549)
  assert.equal(niftyTargetLevel(buySettings, 1, 'PE', spotRefClose)?.level, Math.round((expectedLower - 99 + Number.EPSILON) * 100) / 100)
  assert.equal(niftyTargetLevel(sellSettings, 1, 'CE', spotRefClose)?.level, Math.round((expectedLower - 99 + Number.EPSILON) * 100) / 100)

  // 1) BUY CE closes Target 1 partial lots when NIFTY spot hits 23549 (even if option premium hasn't reached +20 pts).
  const fBuy = await fixture()
  fBuy.controller.saveStrategySettings(buySettings)
  await fBuy.controller.start('paper', 'buy')
  for (let i = 0; i < 30 && (!fBuy.controller.session?.legs.CE || fBuy.controller.busy); i++) await new Promise(r => setImmediate(r))
  const sBuy = fBuy.controller.session!
  sBuy.spotReference = { start: istTime(DAY, '09:15'), end: istTime(DAY, '09:20'), open: spotRefClose, high: spotRefClose, low: spotRefClose, close: spotRefClose }
  applyFill(sBuy, { id: 'bce', tag: 'bce', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: fBuy.now() }, { orderId: 'P-BCE', quantity: 260, average: 100, status: 'COMPLETE' }, fBuy.now())
  applyFill(sBuy, { id: 'bpe', tag: 'bpe', side: 'PE', symbol: contract('PE').symbol, transaction: 'BUY', quantity: 260, reason: 'BREAKOUT', submittedAt: fBuy.now() }, { orderId: 'P-BPE', quantity: 260, average: 100, status: 'COMPLETE' }, fBuy.now())

  // LegCard shows exact computed NIFTY Target 1 price.
  const ceHtml = renderToStaticMarkup(createElement(LegCard, {
    side: 'CE', leg: sBuy.legs.CE, now: fBuy.now(), settings: buySettings, spotRefClose,
  }))
  assert.match(ceHtml, /NIFTY 23,549\.00/)

  fBuy.setTime(istTime(DAY, '09:30'))
  fBuy.mark('CE', 105)
  fBuy.mark('PE', 98)
  // Just below 23549 -> no exit yet.
  fBuy.feed.onMark({ token: INDEX_TOKEN, price: 23548.99, receivedAt: fBuy.now(), source: 'websocket' })
  await fBuy.controller.pump()
  assert.equal(sBuy.legs.CE!.position!.quantity, 260)
  assert.equal(sBuy.legs.PE!.position!.quantity, 260)

  // Hits 23549 -> BUY CE Target 1 (130 units) closes, BUY PE stays open!
  fBuy.feed.onMark({ token: INDEX_TOKEN, price: 23549, receivedAt: fBuy.now(), source: 'websocket' })
  await fBuy.controller.pump()
  assert.equal(sBuy.legs.CE!.position!.quantity, 130)
  assert.equal(sBuy.legs.PE!.position!.quantity, 260)
  assert.equal(sBuy.trades.at(-1)!.side, 'CE')
  assert.equal(sBuy.trades.at(-1)!.transaction, 'SELL')
  assert.equal(sBuy.trades.at(-1)!.reason, 'TARGET_1')

  // Mirror downside: hits lower - 99 -> BUY PE Target 1 closes!
  fBuy.feed.onMark({ token: INDEX_TOKEN, price: expectedLower - 99, receivedAt: fBuy.now(), source: 'websocket' })
  await fBuy.controller.pump()
  assert.equal(sBuy.legs.PE!.position!.quantity, 130)
  assert.equal(sBuy.trades.at(-1)!.side, 'PE')
  assert.equal(sBuy.trades.at(-1)!.reason, 'TARGET_1')

  // 2) SELL PE closes Target 1 partial lots (BUY-back) when NIFTY spot hits 23549 (via REST spotQuote fallback!).
  const fSell = await fixture()
  fSell.controller.saveStrategySettings(sellSettings)
  await fSell.controller.start('paper', 'sell')
  for (let i = 0; i < 30 && (!fSell.controller.session?.legs.PE || fSell.controller.busy); i++) await new Promise(r => setImmediate(r))
  const sSell = fSell.controller.session!
  sSell.spotReference = { start: istTime(DAY, '09:15'), end: istTime(DAY, '09:20'), open: spotRefClose, high: spotRefClose, low: spotRefClose, close: spotRefClose }
  applyFill(sSell, { id: 'spe', tag: 'spe', side: 'PE', symbol: contract('PE').symbol, transaction: 'SELL', quantity: 260, reason: 'BREAKOUT', submittedAt: fSell.now() }, { orderId: 'P-SPE', quantity: 260, average: 100, status: 'COMPLETE' }, fSell.now())
  applyFill(sSell, { id: 'sce', tag: 'sce', side: 'CE', symbol: contract('CE').symbol, transaction: 'SELL', quantity: 260, reason: 'BREAKOUT', submittedAt: fSell.now() }, { orderId: 'P-SCE', quantity: 260, average: 100, status: 'COMPLETE' }, fSell.now())

  fSell.setTime(istTime(DAY, '09:35'))
  fSell.mark('PE', 95)
  fSell.mark('CE', 102)
  // Stale/missing spot tick does NOT trigger Target 1.
  fSell.controller.marks[INDEX_TOKEN] = { token: INDEX_TOKEN, price: 23600, receivedAt: fSell.now() - 10_000, source: 'websocket' }
  await fSell.controller.pump()
  assert.equal(sSell.legs.PE!.position!.quantity, 260)

  // Fresh REST spotQuote fallback arrives at 23550 -> SELL PE Target 1 closes, SELL CE stays open!
  fSell.broker.spotQuote = async () => ({ token: INDEX_TOKEN, price: 23550, receivedAt: fSell.now(), source: 'rest' })
  await fSell.controller.pump()
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
  await fSell.controller.pump()
  assert.equal(sSell.legs.PE!.position!.quantity, 130)
  assert.equal(sSell.legs.CE!.position!.quantity, 260)
  assert.equal(sSell.trades.at(-1)!.side, 'PE')
  assert.equal(sSell.trades.at(-1)!.transaction, 'BUY')
  assert.equal(sSell.trades.at(-1)!.reason, 'TARGET_1')

  // Stop-loss retains priority over NIFTY Target 1 when option crosses SL on the same check.
  assert.equal(priceExitSignal(sSell.legs.CE!, 125, sellSettings, fSell.now(), expectedLower - 100, spotRefClose), 'STOP_LOSS')
})
