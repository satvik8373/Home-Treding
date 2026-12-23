import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candleSignal, levels, stopLossSignal, effectiveStop } from '../server/strategy.ts'
import { replay } from '../server/backtest/replay.ts'
import { dataset } from '../server/backtest/validation.ts'
import { DEFAULT_SETTINGS, validateSettings } from '../shared/settings.ts'
import { bar, contract, DAY } from './helpers.ts'
import type { Candle, Leg } from '../shared/model.ts'
import { istTime } from '../server/time.ts'

const v11 = { ...DEFAULT_SETTINGS, version: '1.1' as const }
const strong = (time: string, close: number): Candle => ({ start: istTime(DAY, time), end: istTime(DAY, time) + 300_000, open: close - 4, high: close + 1, low: close - 5, close })
const leg = (settings = v11): Leg => ({ contract: contract('CE'), reference: bar('09:15'), ...levels(100, settings), position: null, realized: 0, entries: 0, lastCandleEnd: istTime(DAY, '09:20'), exitReason: null })

test('version validates, defaults to V1.0, and V1.0 levels are unchanged', () => {
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS }).version, undefined)
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, version: '1.1' }).version, '1.1')
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, version: '2.0' }))
  assert.deepEqual(levels(100), { upper: 100.09, lower: 99.91 })
  assert.equal(levels(100, v11).upper, 105) // max(+5 pts, +2%)
  assert.equal(levels(1000, v11).upper, 1020)
  assert.equal(levels(100, { ...v11, direction: 'sell' }).upper, 100.09, 'sell unchanged')
})

test('V1.1 buy needs strong candle, no chase, no entry after 14:30, max 2 entries', () => {
  const weak = { ...strong('09:20', 106), open: 105.9, high: 115, low: 95 }
  assert.equal(candleSignal(leg(), weak, weak.end + 1000, DAY, v11), null)
  const good = strong('09:20', 106)
  assert.equal(candleSignal(leg(), good, good.end + 1000, DAY, v11), 'BREAKOUT')
  const chase = strong('09:20', 141)
  assert.equal(candleSignal(leg(), chase, chase.end + 1000, DAY, v11), null)
  const late = strong('14:30', 106)
  assert.equal(candleSignal(leg(), late, late.end + 1000, DAY, v11), null)
  const capped = leg(); capped.entries = 2; capped.reentryReady = true
  assert.equal(candleSignal(capped, good, good.end + 1000, DAY, v11), null)
})

test('V1.1 buy stop is entry-based, breakeven after T1, then trailing', () => {
  const l = leg()
  l.position = { quantity: 260, entryQuantity: 260, target1Remaining: 130, average: 200, direction: 'buy' }
  assert.equal(effectiveStop(l, v11), 180)
  assert.equal(stopLossSignal(l, 181, v11), null)
  assert.equal(stopLossSignal(l, 180, v11), 'STOP_LOSS')
  l.position.quantity = 130; l.position.target1Remaining = 0
  assert.equal(effectiveStop(l, v11), 200)
  stopLossSignal(l, 235, v11) // peak 235
  assert.equal(effectiveStop(l, v11), 225)
  assert.equal(stopLossSignal(l, 225, v11), 'STOP_LOSS')
  // V1.0 keeps reference stop only
  assert.equal(effectiveStop(l, DEFAULT_SETTINGS), 75)
})

test('V1.1 backtest: one long leg only and entry stop', () => {
  const bars = (vals: number[][]): Candle[] => vals.map((v, i) => ({ start: istTime(DAY, '09:15') + i * 300_000, end: istTime(DAY, '09:20') + i * 300_000, open: v[0], high: v[1], low: v[2], close: v[3] }))
  const both = [[100, 101, 99, 100], [102, 107, 101, 106], [106, 120, 100, 115], [115, 116, 90, 95]]
  const data = dataset({ version: 1, date: DAY, spotReferenceClose: 25000, contracts: { CE: contract('CE'), PE: contract('PE') }, candles: { CE: bars(both), PE: bars(both) } }, istTime(DAY, '16:00'), 'import')
  const result = replay(data, { slippagePoints: 0, feePerOrder: 0, strategySettings: v11 })
  assert.equal(result.fills.filter(f => f.reason === 'BREAKOUT').length, 1)
  const v10 = replay(data, { slippagePoints: 0, feePerOrder: 0, strategySettings: DEFAULT_SETTINGS })
  assert.ok(v10.fills.filter(f => f.reason === 'BREAKOUT').length >= 1)
})
