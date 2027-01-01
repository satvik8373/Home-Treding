import type { Mark, TradingSession } from '../../shared/model'
import { freshMark } from '../../shared/market'
import { positionPnl } from '../../shared/strategy'
import type { StrategyDirection } from '../../shared/strategy'
import { settingsFor } from '../../shared/settings'
import { money } from '../lib/format'

export type MultiStrategySlotTotal = {
  direction: StrategyDirection
  label: string
  session: TradingSession
  active: boolean
  mode: 'paper' | 'live'
  statusLabel: string
  openPnl: number | null
  realized: number | null
  estimatedFees: number
  total: number | null
}

export type MultiStrategyTotals = {
  date: string
  items: MultiStrategySlotTotal[]
  activeCount: number
  bothActive: boolean
  openPnl: number | null
  realized: number | null
  estimatedFees: number
  total: number | null
  incomplete: boolean
}

const LABELS: Record<StrategyDirection, string> = {
  buy: '009 BUY',
  sell: '009 SELL',
}

const STATUS_LABELS: Record<TradingSession['status'], string> = {
  idle: 'Idle',
  armed: 'Armed',
  preparing: 'Loading',
  running: 'Running',
  stopping: 'Closing',
  blocked: 'Attention',
  stopped: 'Stopped',
}

const isSlotActive = (s: TradingSession) =>
  ['armed', 'preparing', 'running', 'stopping'].includes(s.status) ||
  !!s.pending ||
  Object.values(s.legs).some((leg) => !!leg?.position)

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

const istDay = (now: number) => new Date(now + 330 * 60_000).toISOString().slice(0, 10)

export function computeMultiStrategyTotals(
  sessions: Partial<Record<StrategyDirection, TradingSession | null>> | undefined,
  marks: Record<string, Mark> | undefined,
  now: number,
): MultiStrategyTotals {
  const today = istDay(now)
  const items: MultiStrategySlotTotal[] = []
  let activeCount = 0
  let realizedSum = 0
  let openSum = 0
  let feeSum = 0
  let realizedOk = true
  let openOk = true

  for (const direction of ['buy', 'sell'] as StrategyDirection[]) {
    const session = sessions?.[direction]
    // Never carry yesterday's P&L into a new trading day.
    if (!session || session.date !== today) continue
    const active = isSlotActive(session)
    if (active) activeCount += 1

    const settings = settingsFor(session)
    const realized = session.pnlVerified
      ? round2(Object.values(session.legs).reduce((sum, leg) => sum + (leg?.realized ?? 0), 0))
      : null

    let openPnl: number | null = 0
    for (const leg of Object.values(session.legs)) {
      if (!leg?.position) continue
      const mark = marks?.[leg.contract.token]
      if (!freshMark(mark, now)) {
        openPnl = null
        break
      }
      openPnl = round2(openPnl + positionPnl(leg.position, mark.price, settings))
    }

    const fillsCount = session.trades.filter((t) => t.mode === session.mode).length
    const estimatedFees = round2((settings.feePerOrderEstimate ?? 0) * fillsCount)
    feeSum = round2(feeSum + estimatedFees)

    const total = realized != null && openPnl != null ? round2(realized + openPnl - estimatedFees) : null
    if (realized == null) realizedOk = false
    else realizedSum = round2(realizedSum + realized)
    if (openPnl == null) openOk = false
    else openSum = round2(openSum + openPnl)

    items.push({
      direction,
      label: LABELS[direction],
      session,
      active,
      mode: session.mode,
      statusLabel: STATUS_LABELS[session.status],
      openPnl,
      realized,
      estimatedFees,
      total,
    })
  }

  const bothActive = items.length === 2 && items.every((item) => item.active)
  const realized = items.length && realizedOk ? realizedSum : null
  const openPnl = items.length && openOk ? openSum : null
  const total = realized != null && openPnl != null ? round2(realized + openPnl - feeSum) : null

  return {
    date: today,
    items,
    activeCount,
    bothActive,
    openPnl,
    realized,
    estimatedFees: feeSum,
    total,
    incomplete: bothActive && total == null,
  }
}

export function MultiStrategySummary({
  totals,
  selectedDirection,
  onSelect,
}: {
  totals: MultiStrategyTotals
  selectedDirection: StrategyDirection
  onSelect?: (direction: StrategyDirection) => void
}) {
  // Show combined P&L ONLY when both BUY and SELL engines are ON for today.
  if (!totals.bothActive) return null

  const pnlClass = (value: number | null) =>
    value != null && value > 0 ? 'positive-text' : value != null && value < 0 ? 'negative-text' : ''

  return (
    <section className="multi-strategy-summary" aria-label="Combined BUY + SELL P&L">
      <div className="multi-summary-top">
        <div className="multi-summary-label-group">
          <span className="multi-summary-kicker">Combined P&amp;L (BUY + SELL)</span>
          <div className="multi-summary-total-row">
            <strong className={`multi-summary-total ${pnlClass(totals.total)}`}>
              {totals.total != null ? money(totals.total) : '—'}
            </strong>
            <span className="multi-summary-badge">
              Today · {totals.activeCount} active
            </span>
          </div>
        </div>
        <div className="multi-summary-metrics">
          <div className="multi-summary-metric">
            <span>Total Open</span>
            <strong className={pnlClass(totals.openPnl)}>
              {totals.openPnl != null ? money(totals.openPnl) : '—'}
            </strong>
          </div>
          <div className="multi-summary-metric">
            <span>Total Realized</span>
            <strong className={pnlClass(totals.realized)}>
              {totals.realized != null ? money(totals.realized) : '—'}
            </strong>
          </div>
          <div className="multi-summary-metric">
            <span>Est. Fees</span>
            <strong>
              {totals.estimatedFees > 0 ? `−${money(totals.estimatedFees)}` : money(0)}
            </strong>
          </div>
        </div>
      </div>

      {totals.incomplete && (
        <p className="multi-summary-note" role="status">
          Combined total waits until both open strategies have a fresh market price and verified quantities.
        </p>
      )}

      <div className="multi-summary-slots">
        {totals.items.map((item) => (
          <button
            key={item.direction}
            type="button"
            className={`multi-slot-chip ${selectedDirection === item.direction ? 'selected' : ''}`}
            onClick={() => onSelect?.(item.direction)}
            aria-label={`View ${item.label} strategy`}
          >
            <span className="multi-slot-head">
              <span className="multi-slot-name">{item.label}</span>
              <span className={`multi-slot-meta ${item.mode === 'live' ? 'live' : ''}`}>
                {item.mode.toUpperCase()} · {item.statusLabel}
              </span>
            </span>
            <span className={`multi-slot-pnl ${pnlClass(item.total)}`}>
              {item.total != null ? money(item.total) : '—'}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}
