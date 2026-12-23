import { useState } from 'react'
import { BookOpen, Check, ChevronDown, Clock, Target } from 'lucide-react'
import type { StrategyDirection, StrategyVersion } from '../../shared/strategy'
import { directionOf, versionOf } from '../../shared/strategy'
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
  onVersionChange?: (version: StrategyVersion) => void
  onRules?: () => void
}

const DIRECTIONS: { key: StrategyDirection; label: string; desc: string }[] = [
  { key: 'buy', label: '009 BUY', desc: 'Breakout Buy' },
  { key: 'sell', label: '009 SELL', desc: 'Option Sell' },
  { key: 'both', label: '009 BOTH', desc: 'Dual Buy & Sell' },
]

export function StrategyTopBar({
  settings,
  session,
  locked,
  working,
  direction,
  onDirectionChange,
  onVersionChange,
  onRules,
}: StrategyTopBarProps) {
  const currentDir = direction ?? directionOf(settings)
  const [openDir, setOpenDir] = useState<StrategyDirection | null>(null)
  // Optimistic version: saved settings apply next trading day, and the top bar
  // may be showing today's locked session settings, so reflect the click now.
  const [picked, setPicked] = useState<{ dir: StrategyDirection; version: StrategyVersion } | null>(null)
  const shownVersion = picked && picked.dir === currentDir ? picked.version : versionOf(settings)

  return (
    <div className="strategy-top-hub" aria-label="Strategy selection and focus parameters">
      {/* 1. Top Strategy Direction Pill Buttons (High Focus) */}
      <div className="strategy-direction-pills" role="radiogroup" aria-label="Strategy Direction">
        {DIRECTIONS.map((item) => {
          const isActive = currentDir === item.key
          const isOpen = openDir === item.key
          return (
            <div key={item.key} className="strategy-dir-wrap">
              <button
                type="button"
                role="radio"
                aria-checked={isActive}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                disabled={!!working}
                className={`strategy-dir-btn ${isActive ? 'active' : ''}`}
                title={locked ? 'Stop and flatten session before switching strategy' : `Select ${item.label} (${item.desc})`}
                onClick={() => { onDirectionChange?.(item.key); setOpenDir(isOpen ? null : item.key) }}
              >
                <span className="dir-btn-label">{item.label}{isActive ? ` · V${shownVersion}` : ''}</span>
                {isActive && <Check size={12} strokeWidth={3} className="dir-check-icon" />}
                <ChevronDown size={12} strokeWidth={3} className="dir-check-icon" />
              </button>
              {isOpen && onVersionChange && (
                <div className="strategy-version-menu" role="menu" aria-label="Strategy Version">
                  {(['1.0', '1.1'] as StrategyVersion[]).map((v) => {
                    const vActive = shownVersion === v
                    return (
                      <button key={v} type="button" role="menuitemradio" aria-checked={vActive}
                        disabled={!!working}
                        className={`strategy-version-item ${vActive ? 'active' : ''}`}
                        title={v === '1.0' ? 'Original 009 rules, unchanged' : 'Improved buy guardrails: wider breakout, entry stop, one leg, max 2 entries'}
                        onClick={() => { setPicked({ dir: item.key, version: v }); onVersionChange(v); setOpenDir(null) }}>
                        <span>V{v}</span>
                        {vActive && <Check size={12} strokeWidth={3} />}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* 2. Key Strategy Parameters Chips Strip */}
      <div className="strategy-focus-chips">
        <span className="focus-chip" title="Atm strike automatically resolved at 09:20 IST">
          <strong>ATM</strong> {session?.atm?.toLocaleString('en-IN') ?? 'Auto (09:20)'}
        </span>
        <span className="focus-chip" title="Order quantity and product type">
          <strong>Size</strong> {settings.entryLots} lots · {productFor(settings)}
        </span>
        <span className="focus-chip" title="Trading window cutoff time">
          <Clock size={11} />
          <strong>Cutoff</strong> {settings.cutoff}
        </span>
        <span className="focus-chip" title="Profit target levels">
          <Target size={11} />
          <strong>Targets</strong> {settings.target1Lots ? targetLabel(settings, 1) : 'T1 Skip'} / {targetLabel(settings, 2)}
        </span>
        {(() => {
          const claim = pnlClaimLimits(settings)
          if (!claim.enabled) return null
          const label = [
            claim.profitClaimInr > 0 ? `+₹${claim.profitClaimInr.toLocaleString('en-IN')}` : null,
            claim.lossClaimInr > 0 ? `−₹${claim.lossClaimInr.toLocaleString('en-IN')}` : null,
          ].filter(Boolean).join(' / ')
          return (
            <span className="focus-chip" title="Session P&L Claim auto-stop protection">
              <strong>Claim</strong> {label}
            </span>
          )
        })()}
        {onRules && (
          <button
            type="button"
            className="focus-rules-btn"
            onClick={onRules}
            title="Inspect complete strategy rules"
          >
            <BookOpen size={12} />
            <span>Rules</span>
          </button>
        )}
      </div>
    </div>
  )
}
