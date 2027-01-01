import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PortfolioHeroCard } from '../src/components/PortfolioHeroCard'
import { HomeLogsPanel } from '../src/components/HomeLogsPanel'
import { LegCard } from '../src/components/LegCard'
import { OrdersPanel } from '../src/components/OrdersPanel'
import { TradesPanel } from '../src/components/TradesPanel'
import { MultiStrategySummary, computeMultiStrategyTotals } from '../src/components/MultiStrategySummary'
import { StrategyTopBar } from '../src/components/StrategyTopBar'
import { DEFAULT_SETTINGS, SELL_DEFAULT_SETTINGS } from '../shared/settings'
import type { TradingSession, OrderAudit, Trade } from '../shared/model'

const now = Date.UTC(2026, 10, 13, 4, 30)
const base = { locked: false, connected: true, online: true, working: '', now, mode: 'paper' as const, setMode() {}, liveAck: false, setLiveAck() {}, action: async () => {}, settings: DEFAULT_SETTINGS }
const session = (status: TradingSession['status']) => ({ id: 'ui-test', date: '2026-11-13', status, mode: 'paper', message: 'Waiting for the reference candle.', pnlVerified: false, trades: [], legs: {}, pending: null, activity: [], account: 'test', atm: null, expiry: null }) as TradingSession
const renderHero = (changes = {}) => renderToStaticMarkup(createElement(PortfolioHeroCard, { ...base, ...changes }))

test('armed and preparing sessions retain accurate status labels', () => {
  assert.match(renderHero({ session: session('armed'), locked: true }), />Armed</)
  assert.match(renderHero({ session: session('preparing'), locked: true }), />Loading reference</)
})
test('unavailable Live cannot start even with prior acknowledgement', () => {
  const html = renderHero({ mode: 'live', liveAck: true, liveAvailable: false })
  assert.match(html, /<button class="hero-action-btn btn-primary" disabled=""[\s\S]*?Start Strategy/)
})
test('offline and outside-window states explain why Start is unavailable', () => {
  assert.match(renderHero({ online: false }), /Waiting for the engine connection/)
  assert.match(renderHero({ now: Date.UTC(2026, 10, 14, 4, 30) }), /Start window: weekdays/)
})
test('hero labels gross P&L and never labels it net', () => {
  const html = renderHero({ total: 100, session: session('stopped') })
  assert.match(html, /Gross · before charges/)
  assert.doesNotMatch(html, /Net Session P&amp;L/)
})
test('pending and rejected orders retain quantities, reasons and broker details', () => {
  const order: OrderAudit = { id: 'order', tag: 'tag', side: 'CE', symbol: 'TEST', transaction: 'BUY', quantity: 65, reason: 'BREAKOUT', submittedAt: now, updatedAt: now, mode: 'live', status: 'rejected', filled: 0, average: null, detail: 'Broker rejected this request.' }
  const html = renderToStaticMarkup(createElement(OrdersPanel, { session: { ...session('blocked'), pending: order, orderAudit: [order] } }))
  assert.match(html, /0 \/ —/)
  assert.match(html, /Broker rejected this request/)
  assert.match(html, /Filled \/ average/)
  assert.doesNotMatch(html, /Awaiting Confirmation/)
})
test('unknown exit P&L remains unknown in the original table', () => {
  const trade: Trade = { id: 'fill', at: now, side: 'CE', symbol: 'TEST', transaction: 'SELL', quantity: 65, price: 100, reason: 'LOWER_CLOSE', orderId: 'test', mode: 'live', pnl: null }
  assert.doesNotMatch(renderToStaticMarkup(createElement(TradesPanel, { trades: [trade] })), /Entry/)
})
test('trade records render semantic tables with full quantities, timestamps and premium amounts', () => {
  const trade: Trade = { id: 'table-fill', at: now, side: 'PE', symbol: 'TEST-CONTRACT', transaction: 'BUY', quantity: 65, price: 100, reason: 'BREAKOUT', orderId: 'simulated', mode: 'paper', pnl: null }
  const html = renderToStaticMarkup(createElement(TradesPanel, { trades: [trade], exportAvailable: true }))
  assert.match(html, /<table/)
  assert.match(html, /Date \/ time IST/)
  assert.match(html, /Action/); assert.match(html, /13 Nov 2026/); assert.match(html, /10:00:00/)
  assert.match(html, /Premium amount/)
  assert.match(html, /6,500.00/)
  assert.doesNotMatch(html, /aria-haspopup="dialog"/)
  assert.match(html, /\/api\/trades.csv/)
})

test('hero removes inline logs while bottom HomeLogsPanel shows all engine activity, orders, trades, decisions and errors', () => {
  const s = {
    ...session('blocked'),
    message: 'Broker check blocked execution.',
    pnlVerified: false,
    activity: [
      { at: now - 2000, level: 'info' as const, message: 'Reference candles locked.' },
      { at: now - 1000, level: 'error' as const, message: 'CE quantity mismatch detected.' },
    ],
    orderAudit: [
      { id: 'o1', tag: 't1', orderId: 'ORD-1', side: 'CE' as const, symbol: 'NIFTY-CE', transaction: 'BUY' as const, quantity: 65, reason: 'BREAKOUT' as const, submittedAt: now - 1500, updatedAt: now - 1400, mode: 'live' as const, status: 'rejected' as const, filled: 0, average: null, detail: 'RMS margin shortfall.' },
    ],
    trades: [
      { id: 'tr1', at: now - 3000, side: 'PE' as const, symbol: 'NIFTY-PE', transaction: 'SELL' as const, quantity: 65, price: 120, reason: 'TARGET_1' as const, orderId: 'ORD-0', mode: 'live' as const, pnl: 1300 },
    ],
    decisionAudit: [
      { side: 'CE' as const, candle: { start: now - 60_000, end: now, open: 100, high: 104, low: 98, close: 102 }, evaluatedAt: now - 500, signal: 'BREAKOUT' as const, explanation: 'Completed close reached breakout level.' },
    ],
  }
  const heroHtml = renderHero({ session: s })
  assert.doesNotMatch(heroHtml, /hero-session-message-inline/)

  const logsHtml = renderToStaticMarkup(createElement(HomeLogsPanel, {
    session: s,
    broker: { connected: false, account: null, name: null, expiresAt: null, feed: 'disconnected', feedError: 'WebSocket HTTP 502', lastTickAt: null },
    online: true,
    deploymentAvailable: true,
    now,
    working: '',
    connected: false,
    error: 'Action request failed.',
    onDismissError() {},
    notice: { message: 'Square-off queued.', at: now },
    onDismissNotice() {},
    runtimeLogs: [{ id: 'ui-1', at: now, level: 'error', source: 'ui', title: 'Action error', message: 'Action request failed.' }],
    onClearRuntimeLogs() {},
    onReconcile() {},
  }))
  assert.match(logsHtml, /panel activity-panel home-activity-logs/)
  assert.match(logsHtml, /activity-list home-activity-list/)
  assert.match(logsHtml, /System Logs &amp; Errors/)
  assert.match(logsHtml, /Action request failed/)
  assert.match(logsHtml, /WebSocket HTTP 502/)
  assert.match(logsHtml, /Broker check blocked execution/)
  assert.match(logsHtml, /CE quantity mismatch detected/)
  assert.match(logsHtml, /RMS margin shortfall/)
  assert.match(logsHtml, /Completed close reached breakout level/)
  assert.match(logsHtml, /Reconcile/)

  const ceHtml = renderToStaticMarkup(createElement(LegCard, { side: 'CE', now, settings: DEFAULT_SETTINGS }))
  const peHtml = renderToStaticMarkup(createElement(LegCard, { side: 'PE', now, settings: DEFAULT_SETTINGS }))
  assert.match(ceHtml, /tile tile--wide leg-card/)
  assert.match(ceHtml, /CALL/)
  assert.match(ceHtml, /Target 1/)
  assert.match(peHtml, /PUT/)
  assert.match(peHtml, /Target 2/)
})

test('Combined P&L (BUY + SELL) shows only when both are ON today, resets on new day, and deducts estimated fees', () => {
  const mkLeg = (token: string, realized: number, direction: 'buy' | 'sell', avg: number, qty: number) => ({
    contract: { token, symbol: `NIFTY-${token}`, expiry: '2026-11-19', strike: 25000, lotSize: 65, side: 'CE' as const },
    reference: { start: now - 60_000, end: now, open: 100, high: 105, low: 95, close: 100 },
    upper: 100.09, lower: 99.91, realized, entries: 1, lastCandleEnd: now, exitReason: null,
    position: qty ? { entryAt: now - 1000, average: avg, quantity: qty, entryQuantity: qty, target1Remaining: 0, direction } : null,
  })
  const mkTrade = (id: string, mode: 'paper' | 'live' = 'paper'): Trade => ({
    id, at: now, side: 'CE', symbol: 'NIFTY-101', transaction: 'BUY', quantity: 100, price: 100, reason: 'BREAKOUT', orderId: id, mode, pnl: null,
  })
  const buySession: TradingSession = {
    ...session('running'), id: 'b1', mode: 'paper', pnlVerified: true,
    settings: { ...DEFAULT_SETTINGS, feePerOrderEstimate: 20 },
    trades: [mkTrade('t1', 'paper'), mkTrade('t2', 'paper')],
    legs: { CE: mkLeg('101', 500, 'buy', 100, 100) },
  }
  const sellSession: TradingSession = {
    ...session('running'), id: 's1', mode: 'live', pnlVerified: true,
    settings: { ...SELL_DEFAULT_SETTINGS, feePerOrderEstimate: 10 },
    trades: [mkTrade('t3', 'live')],
    legs: { CE: mkLeg('102', -200, 'sell', 150, 50) },
  }
  const marks = {
    '101': { token: '101', price: 110, receivedAt: now, source: 'websocket' as const }, // buy open: +1000
    '102': { token: '102', price: 140, receivedAt: now, source: 'websocket' as const }, // sell open: +500
  }

  // Only BUY ON -> hidden
  const onlyBuy = computeMultiStrategyTotals({ buy: buySession }, marks, now)
  assert.equal(onlyBuy.bothActive, false)
  assert.equal(renderToStaticMarkup(createElement(MultiStrategySummary, { totals: onlyBuy, selectedDirection: 'buy' })), '')

  // Only SELL ON -> hidden
  const onlySell = computeMultiStrategyTotals({ sell: sellSession }, marks, now)
  assert.equal(onlySell.bothActive, false)
  assert.equal(renderToStaticMarkup(createElement(MultiStrategySummary, { totals: onlySell, selectedDirection: 'sell' })), '')

  // BUY running + SELL stopped -> hidden
  const oneStopped = computeMultiStrategyTotals({ buy: buySession, sell: { ...sellSession, status: 'stopped', legs: {} } }, marks, now)
  assert.equal(oneStopped.bothActive, false)
  assert.equal(renderToStaticMarkup(createElement(MultiStrategySummary, { totals: oneStopped, selectedDirection: 'buy' })), '')

  // Both ON today -> shown with realized (300) + open (1500) - est. fees (20*2 + 10*1 = 50) = 1750
  const totals = computeMultiStrategyTotals({ buy: buySession, sell: sellSession }, marks, now)
  assert.equal(totals.bothActive, true)
  assert.equal(totals.activeCount, 2)
  assert.equal(totals.realized, 300)
  assert.equal(totals.openPnl, 1500)
  assert.equal(totals.estimatedFees, 50)
  assert.equal(totals.total, 1750)
  assert.equal(totals.incomplete, false)
  const html = renderToStaticMarkup(createElement(MultiStrategySummary, { totals, selectedDirection: 'buy' }))
  assert.match(html, /Combined P&amp;L \(BUY \+ SELL\)/)
  assert.match(html, /1,750\.00/)
  assert.match(html, /50\.00/)
  assert.match(html, /009 BUY/)
  assert.match(html, /009 SELL/)
  assert.doesNotMatch(html, /BOTH/)

  // New day (next IST morning) excludes yesterday's sessions completely; fresh starts begin at ₹0.00.
  const nextDayNow = now + 86_400_000
  const staleYesterday = computeMultiStrategyTotals({ buy: buySession, sell: sellSession }, marks, nextDayNow)
  assert.equal(staleYesterday.bothActive, false)
  assert.equal(staleYesterday.items.length, 0)
  assert.equal(renderToStaticMarkup(createElement(MultiStrategySummary, { totals: staleYesterday, selectedDirection: 'buy' })), '')

  const freshToday = computeMultiStrategyTotals({
    buy: { ...session('armed'), id: 'b2', date: '2026-11-14', pnlVerified: true, settings: DEFAULT_SETTINGS },
    sell: { ...session('armed'), id: 's2', date: '2026-11-14', pnlVerified: true, settings: SELL_DEFAULT_SETTINGS },
  }, {}, nextDayNow)
  assert.equal(freshToday.bothActive, true)
  assert.equal(freshToday.total, 0)
  assert.match(renderToStaticMarkup(createElement(MultiStrategySummary, { totals: freshToday, selectedDirection: 'buy' })), /0\.00/)

  // Missing fresh mark keeps combined total honestly unknown rather than omitting a leg.
  const stale = computeMultiStrategyTotals({ buy: buySession, sell: sellSession }, { '101': marks['101'] }, now)
  assert.equal(stale.total, null)
  assert.equal(stale.incomplete, true)
  const staleHtml = renderToStaticMarkup(createElement(MultiStrategySummary, { totals: stale, selectedDirection: 'buy' }))
  assert.match(staleHtml, /waits until both open strategies have a fresh market price/)

  // StrategyTopBar only renders BUY and SELL pills, never BOTH.
  const barHtml = renderToStaticMarkup(createElement(StrategyTopBar, { settings: DEFAULT_SETTINGS, locked: false, working: '' }))
  assert.match(barHtml, /009 BUY/)
  assert.match(barHtml, /009 SELL/)
  assert.doesNotMatch(barHtml, /009 BOTH/)
})
