import { targetLabel } from '../../shared/targets'
import { Dialog } from './Dialog'
import { DEFAULT_SETTINGS, morningCloseRuleOf, pnlClaimLimits, stopLossAnchorOf } from '../../shared/settings'
import type { StrategySettings } from '../../shared/settings'

const rules = (settings: StrategySettings) => {
  const claim = pnlClaimLimits(settings)
  return [
    ['09:20 Capture', 'Nearest ATM Call and Put strike to NIFTY 09:15–09:20 close are locked for the day.'],
    ['Same-Day Low', 'Tracked strictly from 09:15 IST onward for each strike. Previous day low is never used.'],
    ['Decision & Entry', `At ${settings.decisionTime ?? '09:40'} IST, selects the side using "${morningCloseRuleOf(settings).replaceAll('_', ' ')}" and enters ${settings.entryLots} lots (${settings.product ?? 'MIS'}).`],
    ['Targets', `T1: ${settings.target1Lots ? `${settings.target1Lots} lots at ${targetLabel(settings, 1)}` : 'Skipped'}. T2: remaining lots at ${targetLabel(settings, 2)}.`],
    ['Stop Loss', (settings.stopLossPoints ?? 0) > 0 ? `${settings.stopLossPoints} pts below ${stopLossAnchorOf(settings).replaceAll('_', ' ')}. Candle-close exit is ${settings.disableCandleExit !== false ? 'disabled (SL & Target only)' : 'enabled'}.` : 'Disabled.'],
    ['Manual Override', 'Exit single leg, switch side, force buy, or override T1/T2/SL from the Call/Put cards.'],
    ['Daily Exit', `Fixed square-off at ${settings.cutoff} IST. No carry-forward; next-day automatic cleanup runs on reconnect.`],
    ['P&L Claim', claim.enabled ? `Enabled (+₹${claim.profitClaimInr.toLocaleString('en-IN')} / −₹${claim.lossClaimInr.toLocaleString('en-IN')}): exits all open legs and stops for today.` : 'Disabled (toggle Off).'],
  ]
}

export function RulesDialog({ onClose, settings = DEFAULT_SETTINGS }: { onClose: () => void; settings?: StrategySettings }) {
  return (
    <Dialog titleId="rules-title" onClose={onClose}>
      <span className="eyebrow">NIFTY 009 · 09:40 DAY-LOW</span>
      <h2 id="rules-title">Trading rules</h2>
      <p className="dialog-description">
        Active strategy rules for Paper and Live execution.
      </p>
      <dl className="rules-detail">
        {rules(settings).map(([title, text]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  )
}
