import { BookOpen, Clock, Target } from 'lucide-react'
import type { StrategyDirection } from '../../shared/strategy'
import { targetLabel } from '../../shared/targets'
import { productFor, pnlClaimLimits } from '../../shared/settings'
import type { StrategySettings } from '../../shared/settings'
import type { TradingSession } from '../../shared/model'

interface StrategyTopBarProps {
  settings: StrategySettings
  session?: TradingSession | null
  locked: boolean
  working: string
  direction?: StrategyDirection | null
  onDirectionChange?: (dir: StrategyDirection) => void
  onRules?: () => void
}

export function StrategyTopBar({
  settings,
  session,
  onRules,
}: StrategyTopBarProps) {
  const claim = pnlClaimLimits(settings)
  const claimLabel = claim.enabled
    ? [
        claim.profitClaimInr > 0 ? `+₹${claim.profitClaimInr.toLocaleString('en-IN')}` : null,
        claim.lossClaimInr > 0 ? `−₹${claim.lossClaimInr.toLocaleString('en-IN')}` : null,
      ].filter(Boolean).join(' / ')
    : null

  return (
    <div className="strategy-top-hub" aria-label="Strategy parameters">
      <div className="strategy-focus-chips">
        <span className="focus-chip" title="ATM strike locked at 09:20 IST">
          <strong>ATM</strong> {session?.atm?.toLocaleString('en-IN') ?? '09:20'}
        </span>
        <span className="focus-chip" title="Decision candle time">
          <Clock size={11} />
          <strong>Decision</strong> {settings.decisionTime ?? '09:40'}
        </span>
        <span className="focus-chip" title="Order quantity and product type">
          <strong>Size</strong> {settings.entryLots} lots · {productFor(settings)}
        </span>
        <span className="focus-chip" title="Profit targets">
          <Target size={11} />
          <strong>Targets</strong> {settings.target1Lots ? targetLabel(settings, 1) : 'T1 Skip'} / {targetLabel(settings, 2)}
        </span>
        <span className="focus-chip" title="Fixed daily exit time">
          <strong>Exit</strong> {settings.cutoff}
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
