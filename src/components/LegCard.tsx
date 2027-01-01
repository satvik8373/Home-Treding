import { useState } from 'react'
import { positionPnl, referenceStop, directionOf } from '../../shared/strategy'
import { targetPrice, targetLabel, targetRule, niftyTargetLevel } from '../../shared/targets'
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react'
import type { Leg, Mark, Side, TradingSession } from '../../shared/model'
import { freshMark } from '../../shared/market'
import { money, price } from '../lib/format'
import { DEFAULT_SETTINGS } from '../../shared/settings'
import type { StrategySettings } from '../../shared/settings'
import type { useDashboard } from '../hooks/useDashboard'

export function confirmManualAction(
  session: Pick<TradingSession, 'mode' | 'settings'> | null | undefined,
  actionLabel: string,
  confirmFn: (message: string) => boolean = msg => typeof window === 'undefined' ? true : window.confirm(msg),
): boolean {
  if (!session || session.mode !== 'live') return true
  const dir = directionOf(session.settings).toUpperCase()
  return confirmFn(`${actionLabel} LIVE ${dir}?`)
}

export function LegCard({
  side,
  leg,
  mark,
  now,
  settings = DEFAULT_SETTINGS,
  session,
  online = false,
  working = '',
  feedStale = false,
  spotRefClose = null,
  action,
}: {
  side: Side
  leg?: Leg
  mark?: Mark
  now: number
  settings?: StrategySettings
  session?: TradingSession | null
  online?: boolean
  working?: string
  feedStale?: boolean
  spotRefClose?: number | null
  action?: ReturnType<typeof useDashboard>['action']
}) {
  const fresh = freshMark(mark, now)
  const position = leg?.position
  const short = directionOf(settings) === 'sell'
  const posDir = position?.direction

  const [t1Draft, setT1Draft] = useState('')
  const [t2Draft, setT2Draft] = useState('')
  const [slDraft, setSlDraft] = useState('')

  const targetDisplay = (target: 1 | 2) => {
    if (!position || (target === 1 && !settings.target1Lots)) return '—'
    const manualOverride = target === 1 ? leg?.manualOverride?.target1 : leg?.manualOverride?.target2
    if (manualOverride != null && Number.isFinite(manualOverride) && manualOverride > 0) {
      return `${price(manualOverride)} (manual)`
    }
    if (targetRule(settings, target).kind === 'nifty_points') {
      const nt = niftyTargetLevel(settings, target, side, spotRefClose, posDir)
      return nt ? `NIFTY ${price(nt.level)}` : targetLabel(settings, target)
    }
    const level = targetPrice(settings, target, position.average, posDir)
    return level != null ? price(level) : targetLabel(settings, target)
  }

  const activeStop = position && leg
    ? leg.manualOverride?.stopLoss != null && Number.isFinite(leg.manualOverride.stopLoss) && leg.manualOverride.stopLoss > 0
      ? leg.manualOverride.stopLoss
      : (settings.stopLossPoints ?? 0) > 0
        ? referenceStop(leg.reference.close, settings, posDir)
        : null
    : null

  const pnl = position && fresh ? positionPnl(position, mark.price, settings) : null
  const canManual = !!action && !!session && !!leg && online && !working && !session.pending

  async function submitOverride(event: React.FormEvent) {
    event.preventDefault()
    if (!action) return
    if (!confirmManualAction(session, `Override T1 / T2 / SL on ${side}`)) return
    const parse = (raw: string) => raw.trim() === '' ? null : Number(raw)
    await action('/api/strategy/manual', {
      strategy: directionOf(session?.settings ?? settings),
      action: 'override_levels',
      side,
      target1: parse(t1Draft),
      target2: parse(t2Draft),
      stopLoss: parse(slDraft),
    }, `override-${side}`)
  }

  return (
    <section
      className="tile tile--wide leg-card"
      aria-label={`${side === 'CE' ? 'Call' : 'Put'} position`}
    >
      <div className="leg-heading">
        <div className="leg-heading-left">
          <span className={`leg-icon ${side === 'CE' ? 'call' : 'put'}`}>
            {side === 'CE' ? (
              <ArrowUpRight size={19} strokeWidth={2.4} />
            ) : (
              <ArrowDownLeft size={19} strokeWidth={2.4} />
            )}
          </span>
          <div>
            <h3>
              {side === 'CE' ? 'CALL' : 'PUT'}{' '}
              <small>
                {leg?.contract.strike.toLocaleString('en-IN') ?? 'ATM'}
              </small>
            </h3>
            <p>{leg?.contract.symbol ?? 'Waiting for 09:20 reference'}</p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {session && ['armed', 'preparing', 'running', 'stopping'].includes(session.status) && (
            <span
              className="tag"
              style={{
                background: feedStale ? '#fee2e2' : '#f1f5f9',
                color: feedStale ? '#dc2626' : '#16a34a',
                border: '1px solid #e2e8f0',
                fontSize: '10px',
              }}
            >
              {feedStale ? 'Feed stale' : 'Feed OK'}
            </span>
          )}
          <span className={`tag ${position ? 'positive' : ''}`}>
            {position ? (posDir === 'sell' || (!posDir && short) ? 'Short' : 'Long') : leg ? 'Watching' : 'Waiting'}
          </span>
        </div>
      </div>

      <div className="leg-price-row">
        <strong>{fresh ? `₹${price(mark.price)}` : '—'}</strong>
        <span>{position ? `${position.quantity} units` : 'No position'}</span>
      </div>

      <div className="leg-open-pnl">
        <span>
          Open P&L{' '}
          <b
            className={
              pnl != null && pnl < 0
                ? 'negative-text'
                : pnl != null && pnl > 0
                ? 'positive-text'
                : ''
            }
          >
            {money(pnl)}
          </b>
        </span>
      </div>

      <dl className="leg-values">
        <div>
          <dt>Reference</dt>
          <dd>{price(leg?.reference.close)}</dd>
        </div>
        <div>
          <dt>{short ? 'Upper exit' : 'Breakout'}</dt>
          <dd>{price(leg?.upper)}</dd>
        </div>
        <div>
          <dt>{short ? 'Breakout' : 'Lower exit'}</dt>
          <dd>{price(leg?.lower)}</dd>
        </div>
        <div>
          <dt>Avg fill</dt>
          <dd>{price(position?.average)}</dd>
        </div>
        <div>
          <dt>Stop loss</dt>
          <dd>{activeStop != null ? `${price(activeStop)}${leg?.manualOverride?.stopLoss != null ? ' (manual)' : ''}` : '—'}</dd>
        </div>
        <div>
          <dt>Target 1</dt>
          <dd>{targetDisplay(1)}</dd>
        </div>
        <div>
          <dt>Target 2</dt>
          <dd>{targetDisplay(2)}</dd>
        </div>
      </dl>

      {action && session && leg && (
        <div style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px solid #e2e8f0', display: 'grid', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {position ? (
              <>
                <button
                  type="button"
                  className="button secondary"
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  disabled={!canManual}
                  onClick={() => {
                    if (!confirmManualAction(session, `Exit ${side} position on`)) return
                    void action('/api/strategy/manual', { strategy: directionOf(session.settings), action: 'exit_leg', side, confirmLive: session.mode === 'live' }, `exit-${side}`)
                  }}
                >
                  Exit {side}
                </button>
                <button
                  type="button"
                  className="button secondary"
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  disabled={!canManual}
                  onClick={() => {
                    if (!confirmManualAction(session, `Switch ${side} to ${side === 'CE' ? 'PE' : 'CE'} on`)) return
                    void action('/api/strategy/manual', { strategy: directionOf(session.settings), action: 'switch_side', side, confirmLive: session.mode === 'live' }, `switch-${side}`)
                  }}
                >
                  Switch to {side === 'CE' ? 'PE' : 'CE'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button secondary"
                style={{ padding: '4px 10px', fontSize: '11px' }}
                disabled={!canManual || !!session.claimTriggered}
                onClick={() => {
                  if (!confirmManualAction(session, `Manual Buy ${side} on`)) return
                  void action('/api/strategy/manual', { strategy: directionOf(session.settings), action: 'force_entry', side, direction: 'buy', confirmLive: session.mode === 'live' }, `buy-${side}`)
                }}
              >
                Manual Buy {side}
              </button>
            )}
          </div>
          {position && (
            <details style={{ fontSize: '11px', color: '#475569' }}>
              <summary style={{ cursor: 'pointer' }}>Override T1 / T2 / SL</summary>
              <form onSubmit={e => void submitOverride(e)} style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                <input type="number" step="0.05" min="0.05" placeholder="T1 ₹" value={t1Draft} onChange={e => setT1Draft(e.target.value)} style={{ width: '74px', padding: '4px 6px', border: '1px solid #cbd5e1', borderRadius: '6px' }} />
                <input type="number" step="0.05" min="0.05" placeholder="T2 ₹" value={t2Draft} onChange={e => setT2Draft(e.target.value)} style={{ width: '74px', padding: '4px 6px', border: '1px solid #cbd5e1', borderRadius: '6px' }} />
                <input type="number" step="0.05" min="0.05" placeholder="SL ₹" value={slDraft} onChange={e => setSlDraft(e.target.value)} style={{ width: '74px', padding: '4px 6px', border: '1px solid #cbd5e1', borderRadius: '6px' }} />
                <button type="submit" className="button secondary" disabled={!canManual} style={{ padding: '4px 8px', fontSize: '11px' }}>Set</button>
              </form>
            </details>
          )}
        </div>
      )}

      <div className="leg-footer">
        <span>
          {leg?.entries ?? 0} entries
          {leg ? ` · lot ${leg.contract.lotSize} · entry ${settings.entryLots * leg.contract.lotSize} units` : ''}
        </span>
      </div>
    </section>
  )
}
