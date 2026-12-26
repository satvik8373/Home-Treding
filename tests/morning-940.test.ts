import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Leg, TradingSession } from '../shared/model.ts'
import { DEFAULT_SETTINGS, MORNING_940_PRESET, sameSettings, validateSettings } from '../shared/settings.ts'
import { resolveTarget, targetPrice, targetLabel } from '../shared/targets.ts'
import { effectiveStopPrice } from '../shared/strategy.ts'
import { applyFill, recordSameDayPrice, sameDayLow, seedSameDayRange, selectMorning940Side, stopLossSignal, targetSignal, candleSignal } from '../server/strategy.ts'
import { replay } from '../server/backtest/replay.ts'
import { dataset } from '../server/backtest/validation.ts'
import { StrategyInsights } from '../server/insights.ts'
import { MemoryRepository } from '../server/backtest/service.ts'
import { BrokerError } from '../server/broker.ts'
import { istTime } from '../server/time.ts'
import { StrategySettingsPanel } from '../src/components/StrategySettingsPanel.tsx'
import { LegCard } from '../src/components/LegCard.tsx'
import { DAY, bar, contract, fixture } from './helpers.ts'

const makeMorningSettings = (overrides = {}) => validateSettings({ ...DEFAULT_SETTINGS, ...MORNING_940_PRESET, ...overrides })

test('old 009 settings remain backward compatible and morning_940 fields validate cleanly', () => {
  assert.deepEqual(validateSettings(DEFAULT_SETTINGS), DEFAULT_SETTINGS)
  const m = makeMorningSettings()
  assert.equal(m.entryMode, 'morning_940')
  assert.equal(m.autoTargetEnabled, true)
  assert.equal(m.autoTarget2Points, 90)
  assert.equal(m.autoTarget1Points, 20)
  assert.equal(m.stopLossPoints, 25)
  assert.equal(m.product, 'MIS')
  assert.equal(sameSettings(DEFAULT_SETTINGS, m), true)
  assert.throws(() => validateSettings({ ...m, entryMode: 'invalid' }), /Only 09:40 Day-Low/)
  assert.throws(() => validateSettings({ ...m, entryMode: 'breakout' }), /Only 09:40 Day-Low/)
  assert.throws(() => validateSettings({ ...m, decisionTime: '09:20' }), /Decision time/)
  assert.throws(() => validateSettings({ ...m, morningCloseRule: 'bad' }), /comparison rule/)
  assert.throws(() => validateSettings({ ...m, stopLossAnchor: 'bad' }), /stop loss anchor/)
})

test('selectMorning940Side honors all configurable close-above rules and handles ties', () => {
  const sOpt = makeMorningSettings({ morningCloseRule: 'option_above_920' })
  assert.equal(selectMorning940Side({ settings: sOpt, ceRefClose: 100, peRefClose: 100, ceClose: 112, peClose: 95 }).selectedSide, 'CE')
  assert.equal(selectMorning940Side({ settings: sOpt, ceRefClose: 100, peRefClose: 100, ceClose: 90, peClose: 108 }).selectedSide, 'PE')
  assert.equal(selectMorning940Side({ settings: sOpt, ceRefClose: 100, peRefClose: 100, ceClose: 105, peClose: 120 }).selectedSide, 'PE')
  assert.equal(selectMorning940Side({ settings: sOpt, ceRefClose: 100, peRefClose: 100, ceClose: 95, peClose: 90 }).selectedSide, null)

  const sSpot = makeMorningSettings({ morningCloseRule: 'spot_above_920' })
  assert.equal(selectMorning940Side({ settings: sSpot, ceRefClose: 100, peRefClose: 100, ceClose: 90, peClose: 110, spotRefClose: 25000, spotClose: 25040 }).selectedSide, 'CE')
  assert.equal(selectMorning940Side({ settings: sSpot, ceRefClose: 100, peRefClose: 100, ceClose: 110, peClose: 90, spotRefClose: 25000, spotClose: 24960 }).selectedSide, 'PE')
  assert.equal(selectMorning940Side({ settings: sSpot, ceRefClose: 100, peRefClose: 100, ceClose: 110, peClose: 90, spotRefClose: 25000, spotClose: null }).selectedSide, null)

  const sHigh = makeMorningSettings({ morningCloseRule: 'option_higher_close' })
  assert.equal(selectMorning940Side({ settings: sHigh, ceRefClose: 100, peRefClose: 100, ceClose: 130, peClose: 115 }).selectedSide, 'CE')
  assert.equal(selectMorning940Side({ settings: sHigh, ceRefClose: 100, peRefClose: 100, ceClose: 115, peClose: 130 }).selectedSide, 'PE')
})

test('same-day low tracking strictly ignores previous day candles and ticks', () => {
  const leg: Leg = {
    contract: contract('CE'),
    reference: bar('09:15', 140),
    upper: 140.13,
    lower: 139.87,
    position: null,
    realized: 0,
    entries: 0,
    lastCandleEnd: 0,
    exitReason: null,
  }
  const prevDayBar = {
    start: istTime('2026-10-22', '09:15'),
    end: istTime('2026-10-22', '09:20'),
    open: 50,
    high: 60,
    low: 10,
    close: 55,
  }
  const todayBar1 = { ...bar('09:15', 140), open: 145, high: 150, low: 120, close: 140 }
  const todayBar2 = { ...bar('09:20', 142), open: 140, high: 148, low: 125, close: 142 }
  seedSameDayRange(leg, [prevDayBar, todayBar1, todayBar2], DAY)
  assert.equal(sameDayLow(leg, DAY), 120, 'previous day low 10 must be ignored')
  assert.equal(recordSameDayPrice(leg, 5, istTime('2026-10-22', '15:00'), DAY), false, 'previous day tick must be ignored')
  assert.equal(sameDayLow(leg, DAY), 120)
  assert.equal(recordSameDayPrice(leg, 118.5, istTime(DAY, '09:26'), DAY), true)
  assert.equal(sameDayLow(leg, DAY), 118.5)
  assert.equal(sameDayLow(leg, '2026-10-27'), null, 'same-day low never leaks to next day')
})

test('auto target formulas calculate T2 = Low + 90 (and 80/100) and T1 options accurately', () => {
  const s90 = makeMorningSettings({ autoTarget1Mode: 'entry_plus_points', autoTarget1Points: 20, autoTarget2Mode: 'low_plus_points', autoTarget2Points: 90 })
  assert.equal(targetPrice(s90, 1, 160, 'buy', { dayLow: 120 }), 180)
  assert.equal(targetPrice(s90, 2, 160, 'buy', { dayLow: 120 }), 210)
  assert.match(targetLabel(s90, 2), /Low \+₹90/)

  const s80 = makeMorningSettings({ autoTarget2Points: 80 })
  const s100 = makeMorningSettings({ autoTarget2Points: 100 })
  assert.equal(targetPrice(s80, 2, 150, 'buy', { dayLow: 120 }), 200)
  assert.equal(targetPrice(s100, 2, 150, 'buy', { dayLow: 120 }), 220)

  const sRatio = makeMorningSettings({ autoTarget1Mode: 'low_plus_ratio', autoTarget1Ratio: 0.5, autoTarget2Mode: 'entry_plus_diff' })
  // Entry 160, Low 120 => diff = 40 => T1 = 160 + 20 = 180, T2 = 160 + 40 = 200
  assert.equal(targetPrice(sRatio, 1, 160, 'buy', { dayLow: 120 }), 180)
  assert.equal(targetPrice(sRatio, 2, 160, 'buy', { dayLow: 120 }), 200)

  // Safety guard: if Low+90 <= entry price, skip rather than firing lossy instant exit!
  const skipped = resolveTarget(s90, 2, 220, 'buy', { dayLow: 120 })
  assert.equal(skipped.price, null)
  assert.equal(skipped.source, 'skipped')
  assert.match(skipped.skippedReason ?? '', /at\/below entry/)
})

test('stop loss anchors (reference, entry, decision_close) and disableCandleExit work accurately', () => {
  const sEntry = makeMorningSettings({ stopLossAnchor: 'entry', stopLossPoints: 20, disableCandleExit: true })
  const sDec = makeMorningSettings({ stopLossAnchor: 'decision_close', stopLossPoints: 30, disableCandleExit: true })
  const sRef = makeMorningSettings({ stopLossAnchor: 'reference', stopLossPoints: 25 })
  assert.equal(effectiveStopPrice({ referenceClose: 150, entryPrice: 170, decisionClose: 165 }, sEntry, 'buy'), 150)
  assert.equal(effectiveStopPrice({ referenceClose: 150, entryPrice: 170, decisionClose: 165 }, sDec, 'buy'), 135)
  assert.equal(effectiveStopPrice({ referenceClose: 150, entryPrice: 170, decisionClose: 165 }, sRef, 'buy'), 125)

  const leg: Leg = {
    contract: contract('CE'),
    reference: bar('09:15', 150),
    upper: 150.14,
    lower: 149.86,
    position: { entryAt: istTime(DAY, '09:40'), quantity: 260, average: 170, target1Remaining: 130, entryQuantity: 260, direction: 'buy' as const, entryDayLow: 120, entryDecisionClose: 165 },
    realized: 0,
    entries: 1,
    lastCandleEnd: istTime(DAY, '09:40'),
    exitReason: null,
    decisionClose: 165,
  }
  assert.equal(candleSignal(leg, { ...bar('09:45', 140), low: 138, close: 140 }, istTime(DAY, '09:50'), DAY, sEntry), null, 'candle exit disabled when SL & target only')
  assert.equal(stopLossSignal(leg, 150, sEntry), 'STOP_LOSS')
  assert.equal(stopLossSignal(leg, 151, sEntry), null)
  assert.equal(stopLossSignal(leg, 135, sDec), 'STOP_LOSS')
  assert.equal(targetSignal(leg, 190, sEntry, istTime(DAY, '09:50')), 'TARGET_1')
})

test('live and paper modes both run morning_940 with manual intervention', async () => {
  const f = await fixture()
  f.controller.saveStrategySettings(makeMorningSettings())
  await f.start('live')
  assert.equal(f.controller.session?.mode, 'live')
  await f.controller.stop()
  await f.controller.pump()

  // Paper mode runs and allows manual intervention (exit_leg, switch_side, force_entry, override_levels, pause_auto)
  await f.start('paper')
  const session = f.controller.session!
  assert.equal(session.legs.CE?.dayLowDate, DAY)

  // Feed fresh prices and perform manual entry + level override + switch side + exit
  f.setTime(istTime(DAY, '09:41'))
  f.feed.onMark({ token: contract('CE').token, price: 160, receivedAt: f.now(), source: 'websocket' })
  f.feed.onMark({ token: contract('PE').token, price: 110, receivedAt: f.now(), source: 'websocket' })

  await f.controller.manualAction({ action: 'force_entry', side: 'CE', direction: 'buy' })
  assert.equal(session.legs.CE!.position?.average, 160)
  assert.equal(session.manualInterventions?.length, 1)

  await f.controller.manualAction({ action: 'override_levels', side: 'CE', target1: 185, target2: 215, stopLoss: 140 })
  assert.equal(session.legs.CE!.manualOverride?.target2, 215)
  assert.equal(targetSignal(session.legs.CE!, 185, makeMorningSettings(), f.now()), 'TARGET_1')

  // Switch from CE to PE
  await f.controller.manualAction({ action: 'switch_side', side: 'CE' })
  assert.equal(session.legs.CE!.position, null)
  assert.equal(session.legs.PE!.position?.average, 110)
  assert.equal(session.autoEntriesPaused, true)

  // Exit PE manually
  await f.controller.manualAction({ action: 'exit_leg', side: 'PE' })
  assert.equal(session.legs.PE!.position, null)
})

test('broker transient disconnect retries and auto-resumes; next-day position auto-cleans', async () => {
  const f = await fixture()
  await f.start('paper')
  const session = f.controller.session!
  session.legs.CE!.position = { entryAt: f.now(), quantity: 65, average: 100, target1Remaining: 0, entryQuantity: 65, direction: 'buy' }

  // Simulate transient disconnect in pump via verifyAccount error
  const origVerify = f.broker.verifyAccount
  f.broker.verifyAccount = async () => { throw new BrokerError('Temporary outage', false, false, 503) }
  f.broker.quotes = async () => { throw new BrokerError('Temporary outage', false, false, 503) }
  // Mark disconnected via onAuthFailure then test transient path directly via restore()
  await f.controller.restore()
  assert.equal(f.controller.snapshot().broker.connection?.phase, 'retrying')
  assert.ok(f.controller.snapshot().broker.connection?.nextRetryAt != null)

  // Recover same day -> auto-resumes running session!
  f.broker.verifyAccount = origVerify
  await f.controller.restore()
  assert.equal(f.controller.snapshot().broker.connection?.phase, 'connected')
  assert.equal(session.status, 'running')

  // Move to next trading day -> token expires at midnight; once reconnected, automatic cleanup runs (no carry-forward)!
  f.setTime(istTime('2026-10-27', '09:16'))
  f.broker.credentials!.expiresAt = istTime('2026-10-27', '23:59')
  await f.controller.restore()
  await f.controller.pump()
  f.feed.onMark({ token: contract('CE').token, price: 102, receivedAt: f.now(), source: 'websocket' })
  await f.controller.pump()
  await f.controller.pump()
  assert.equal(session.legs.CE!.position, null)
  assert.equal(session.status, 'stopped')
  assert.equal(session.trades.at(-1)?.reason, 'SESSION_END')
})

test('protection update applies P&L claim mid-day and flags stale marks cleanly', async () => {
  const f = await fixture()
  await f.start('paper')
  const session = f.controller.session!
  applyFill(session, { id: 'buy-1', tag: 'buy-1', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 65, reason: 'BREAKOUT', submittedAt: f.now() }, { orderId: 'P-1', quantity: 65, average: 100, status: 'COMPLETE' }, f.now())

  await f.controller.updateCurrentProtection({ pnlGuardEnabled: true, profitClaimInr: 650, lossClaimInr: 500, stopLossPoints: 20, disableCandleExit: true })
  assert.equal(session.settings?.pnlGuardEnabled, true)
  assert.equal(session.settings?.stopLossPoints, 20)
  assert.equal(session.settings?.disableCandleExit, true)

  // Stale mark triggers claimWarning instead of silently skipping
  f.setTime(istTime(DAY, '09:35'))
  await f.controller.pump()
  assert.match(session.claimWarning ?? '', /waiting for fresh CE market price/)

  // Fresh profitable mark clears warning & triggers Profit Claim exit
  f.feed.onMark({ token: contract('CE').token, price: 112, receivedAt: f.now(), source: 'websocket' })
  await f.controller.pump()
  assert.equal(session.claimTriggered, 'PROFIT_CLAIM')
  assert.equal(session.legs.CE!.position, null)
  assert.equal(session.claimWarning, null)
})

test('backtest replay runs 09:40 day-low mode with Auto T1/T2 and P&L Claim', () => {
  const makeBars = (ceOverrides: Record<string, [number, number, number, number]>, peOverrides: Record<string, [number, number, number, number]> = {}) => {
    const start0 = istTime(DAY, '09:15'), cutoffStart = istTime(DAY, '15:10')
    const ceBars = [], peBars = []
    for (let start = start0; start <= cutoffStart; start += 300_000) {
      const hhmm = new Date(start + 330 * 60_000).toISOString().slice(11, 16)
      const [co, ch, cl, ccl] = ceOverrides[hhmm] ?? (hhmm === '09:15' ? [140, 145, 120, 140] : [140, 145, 138, 141])
      const [po, ph, pl, pcl] = peOverrides[hhmm] ?? (hhmm === '09:15' ? [140, 142, 130, 140] : [132, 135, 128, 130])
      ceBars.push({ start, end: start + 300_000, open: co, high: ch, low: cl, close: ccl })
      peBars.push({ start, end: start + 300_000, open: po, high: ph, low: pl, close: pcl })
    }
    return dataset({ version: 1, date: DAY, spotReferenceClose: 25000, contracts: { CE: contract('CE'), PE: contract('PE') }, candles: { CE: ceBars, PE: peBars } }, istTime(DAY, '16:00'), 'import')
  }

  const data = makeBars({
    '09:15': [140, 145, 120, 140], // day low = 120, ref close = 140
    '09:35': [152, 162, 150, 160], // 09:40 decision candle closes at 160 (+20 above 9:20 close)
    '09:40': [160, 165, 158, 164], // entry at 160
    '09:50': [175, 185, 174, 182], // T1 = Entry + 20 = 180 hit!
    '10:00': [198, 214, 195, 212], // T2 = Low 120 + 90 = 210 hit!
  })
  const m = makeMorningSettings()
  const dayResult = replay(data, { slippagePoints: 0, feePerOrder: 0, strategySettings: m })
  assert.equal(dayResult.morningDecision?.selectedSide, 'CE')
  assert.deepEqual(dayResult.fills.map(f => [f.side, f.transaction, f.reason, f.price]), [
    ['CE', 'BUY', 'BREAKOUT', 160],
    ['CE', 'SELL', 'TARGET_1', 180],
    ['CE', 'SELL', 'TARGET_2', 210],
  ])
  assert.equal(dayResult.grossPnl, 130 * 20 + 130 * 50)

  // Profit Claim +₹2600 exits at observed 09:50 gap-open ₹175 (+₹3900) before T1 (₹180)
  const claimSettings = makeMorningSettings({ pnlGuardEnabled: true, profitClaimInr: 2600, lossClaimInr: 0 })
  const claimResult = replay(data, { slippagePoints: 0, feePerOrder: 0, strategySettings: claimSettings })
  assert.deepEqual(claimResult.fills.map(f => [f.reason, f.price]), [['BREAKOUT', 160], ['PROFIT_CLAIM', 175]])
  assert.equal(claimResult.grossPnl, 3900)
})

test('StrategyInsights writes persistent strategy-memory.json and computes strictly real suggestions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'n009-mem-'))
  try {
    const repo = new MemoryRepository()
    const insights = new StrategyInsights(dir, repo, () => null, () => istTime(DAY, '10:00'))
    const empty = insights.analyze('paper')
    assert.equal(empty.regime, 'awaiting_data')
    assert.match(empty.historySuggestions[0].title, /Insufficient trade history/)

    const saved = insights.saveNote(DAY, 'Expiry day — sideways chop', { spotRefClose: 25000, ceDayLow: 120, peDayLow: 95 })
    assert.equal(saved.notes, 'Expiry day — sideways chop')
    assert.ok(existsSync(join(dir, 'strategy-memory.json')))
    const raw = JSON.parse(readFileSync(join(dir, 'strategy-memory.json'), 'utf8'))
    assert.equal(raw.days[0].ceDayLow, 120)

    const loaded = insights.analyze('paper')
    assert.equal(loaded.recentMemory[0].notes, 'Expiry day — sideways chop')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings UI and LegCard render new selectable controls without breaking classic layout', () => {
  const m = makeMorningSettings()
  const settingsHtml = renderToStaticMarkup(createElement(StrategySettingsPanel, {
    saved: m, effective: m, active: false, hasSession: true, online: true, working: '', action: async () => null,
  }))
  assert.doesNotMatch(settingsHtml, /Strategy logic selector/)
  assert.doesNotMatch(settingsHtml, /Classic 009 Breakout/)
  assert.match(settingsHtml, /Enable Auto target/)
  assert.match(settingsHtml, /Enable Target 1/)
  assert.match(settingsHtml, /Enable Target 2/)
  assert.match(settingsHtml, /Target 2 formula/)
  assert.match(settingsHtml, /Apply protection to today’s session/)
  assert.match(settingsHtml, /Advanced rules/)

  // Auto target toggle OFF uses manual points directly (without same-day low)
  const manualTargetSettings = makeMorningSettings({ autoTargetEnabled: false, target1Points: 18, target2Points: 45 })
  assert.equal(targetPrice(manualTargetSettings, 1, 150, 'buy', { dayLow: 120 }), 168)
  assert.equal(targetPrice(manualTargetSettings, 2, 150, 'buy', { dayLow: 120 }), 195)

  // Ensure morning_940 saved under sell direction still executes BUY/SELL (never accidental short)
  const sellDirMorning = makeMorningSettings({ direction: 'sell' })
  const testSession: TradingSession = {
    id: 'm-sell-guard', date: DAY, mode: 'paper' as const, account: 'test', status: 'running' as const,
    message: '', atm: 25000, expiry: '2026-10-27', pending: null, pnlVerified: true, trades: [], activity: [],
    settings: sellDirMorning,
    legs: {
      CE: { contract: contract('CE'), reference: bar('09:15', 140), upper: 140.13, lower: 139.87, position: null, realized: 0, entries: 0, lastCandleEnd: 0, exitReason: null, dayLow: 120, dayLowDate: DAY },
    },
  }
  applyFill(testSession, { id: 'm1', tag: 'm1', side: 'CE', symbol: contract('CE').symbol, transaction: 'BUY', quantity: 65, reason: 'BREAKOUT', submittedAt: istTime(DAY, '09:40') }, { orderId: 'P-M1', quantity: 65, average: 160, status: 'COMPLETE' }, istTime(DAY, '09:40'))
  assert.equal(testSession.legs.CE?.position?.direction, 'buy')

  const legHtml = renderToStaticMarkup(createElement(LegCard, {
    side: 'CE',
    now: istTime(DAY, '09:45'),
    settings: m,
    online: true,
    session: { id: 's1', date: DAY, mode: 'paper', account: 'test', status: 'running', message: '', atm: 25000, expiry: '2026-10-27', legs: {}, pending: null, pnlVerified: true, trades: [], activity: [] },
    leg: {
      contract: contract('CE'),
      reference: bar('09:15', 140),
      upper: 140.13,
      lower: 139.87,
      dayLow: 120,
      dayLowDate: DAY,
      decisionClose: 160,
      position: { entryAt: istTime(DAY, '09:40'), quantity: 260, average: 160, target1Remaining: 130, entryQuantity: 260, direction: 'buy', entryDayLow: 120, entryDecisionClose: 160 },
      realized: 0,
      entries: 1,
      lastCandleEnd: istTime(DAY, '09:40'),
      exitReason: null,
    },
    action: async () => null,
  }))
  assert.match(legHtml, /Day low \(today\)/)
  assert.match(legHtml, /120\.00/)
  assert.match(legHtml, /180\.00 \(auto\)/)
  assert.match(legHtml, /210\.00 \(auto\)/)
  assert.match(legHtml, /Exit CE/)
  assert.match(legHtml, /Switch to PE/)
})
