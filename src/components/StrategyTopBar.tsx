import { BookOpen, Check, Clock, Target } from 'lucide-react'
import type { StrategyDirection } from '../../shared/strategy'
import { directionOf } from '../../shared/strategy'
import { targetLabel } from '../../shared/targets'
import { productFor, pnlClaimLimits } from '../../shared/settings'
import type { StrategySettings } from '../../shared/settings'
import type { TradingSession } from '../../shared/model'

interface StrategyTopBarProps {
  settings: StrategySettings
  session?: TradingSession | null
  sessions?: Partial<Record<StrategyDirection, TradingSession | null>>
  locked: boolean
  working: string
  direction?: StrategyDirection | null
  onDirectionChange?: (dir: StrategyDirection) => void
  onRules?: () => void
}

const DIRECTIONS: { key: StrategyDirection; label: string; desc: string }[] = [
  { key: 'buy', label: '009 BUY', desc: 'Breakout Buy' },
  { key: 'sell', label: '009 SELL', desc: 'Option Sell' },
  { key: 'both', label: '009 BOTH', desc: 'Dual Buy & Sell' },
]

function slotBadge(s?: TradingSession | null): { label: string; isLive: boolean; isErr: boolean } | null {
  if (!s) return null
  if (s.status === 'blocked') return { label: 'ERR', isLive: s.mode === 'live', isErr: true }
  if (s.mode === 'live' && ['armed', 'preparing', 'running', 'stopping'].includes(s.status)) {
    return { label: 'LIVE', isLive: true, isErr: false }
  }
  if (s.status === 'running') return { label: 'RUN', isLive: false, isErr: false }
  if (s.status === 'armed' || s.status === 'preparing') return { label: 'ARM', isLive: false, isErr: false }
  if (s.status === 'stopping') return { label: 'STOP', isLive: false, isErr: false }
  return null
}

export function StrategyTopBar({
  settings,
  session,
  sessions,
  working,
  direction,
  onDirectionChange,
  onRules,
}: StrategyTopBarProps) {
  const currentDir = direction ?? directionOf(settings)
  const claim = pnlClaimLimits(settings)
  const claimLabel = claim.enabled
    ? [
        claim.profitClaimInr > 0 ? `+₹${claim.profitClaimInr.toLocaleString('en-IN')}` : null,
        claim.lossClaimInr > 0 ? `−₹${claim.lossClaimInr.toLocaleString('en-IN')}` : null,
      ].filter(Boolean).join(' / ')
    : null

  return (
    <div className="strategy-top-hub" aria-label="Strategy selection and focus parameters">
      {/* 1. Top Strategy Direction Pill Buttons (always clickable for concurrent Paper engines) */}
      <div className="strategy-direction-pills" role="radiogroup" aria-label="Strategy Direction">
        {DIRECTIONS.map((item) => {
          const isActive = currentDir === item.key
          const badge = slotBadge(sessions?.[item.key])
          return (
            <button
              key={item.key}
              type="button"
              role="radio"
              aria-checked={isActive}
              disabled={!!working}
              className={`strategy-dir-btn ${isActive ? 'active' : ''}`}
              title={`Select ${item.label} (${item.desc})${badge ? ` · ${badge.label}` : ''}`}
              onClick={() => onDirectionChange?.(item.key)}
            >
              <span className="dir-btn-label">{item.label}</span>
              {badge && (
                <span
                  style={{
                    fontSize: badge.isLive ? '11px' : '10px',
                    fontWeight: 700,
                    padding: badge.isLive ? '2px 7px' : '1px 5px',
                    borderRadius: '4px',
                    marginLeft: '4px',
                    background: badge.isLive ? '#dc2626' : badge.isErr ? '#fee2e2' : '#f1f5f9',
                    color: badge.isLive ? '#ffffff' : badge.isErr ? '#dc2626' : badge.label === 'RUN' ? '#16a34a' : '#475569',
                    border: badge.isLive ? '1px solid #b91c1c' : '1px solid #e2e8f0',
                  }}
                >
                  {badge.label}
                </span>
              )}
              {isActive && <Check size={12} strokeWidth={3} className="dir-check-icon" />}
            </button>
          )
        })}
      </div>

      {/* 2. Key Strategy Parameters Chips Strip */}
      <div className="strategy-focus-chips">
        <span className="focus-chip" title="ATM strike locked at 09:20 IST">
          <strong>ATM</strong> {session?.atm?.toLocaleString('en-IN') ?? '09:20'}
        </span>
        <span className="focus-chip" title="Signal timeframe">
          <Clock size={11} />
          <strong>TF</strong> 1m
        </span>
        <span className="focus-chip" title="Order quantity and product type">
          <strong>Size</strong> {settings.entryLots} lots · {productFor(settings)}
        </span>
        <span className="focus-chip" title="Profit targets">
          <Target size={11} />
          <strong>Targets</strong> {settings.target1Lots ? targetLabel(settings, 1) : 'T1 Skip'} / {targetLabel(settings, 2)}
        </span>
        <span className="focus-chip" title="Fixed daily exit time">
          <strong>Exit</strong> {settings.squareOffEnabled === false ? 'Off' : settings.cutoff}
        </span>
        {claimLabel && (
          <span className="focus-chip" title="Session P&L Claim protection">
            <strong>Claim</strong> {claimLabel}
          </span>
        )}
        {onRules && (
          <button
            type="button"
            className="focus-rules-btn"
            onClick={onRules}
            title="View trading rules"
          >
            <BookOpen size={12} />
            <span>Rules</span>
          </button>
        )}
      </div>
    </div>
  )
}
