import { directionOf, strategyName } from '../../shared/strategy'
import { ArrowUpRight, Crosshair, ShieldCheck, Wallet, LockKeyhole, Check, Save } from 'lucide-react'
import { targetLabel, targetRule } from '../../shared/targets'
import type { TargetRule } from '../../shared/targets'
import { useState } from 'react'
import type { StrategySettings } from '../../shared/settings'
import { DEFAULT_SETTINGS, isSquareOffEnabled, sameSettings, validateSettings, productFor, pnlClaimLimits } from '../../shared/settings'
import type { BrokerProduct } from '../../shared/settings'
import type { useDashboard } from '../hooks/useDashboard'

const numeric = [
  ['breakoutPercent', 'Breakout above reference · %', 0.01, 10, 0.01], ['exitPercent', 'Lower exit below reference · %', 0.01, 10, 0.01],
  ['entryLots', 'Entry lots', 1, 20, 1], ['target1Lots', 'Lots sold at target 1 · 0 skips T1', 0, 19, 1],
  ['stopLossPoints', 'Reference stop · points below opening close · 0 disables', 0, 2000, 0.05],
  ['maxEntriesPerLeg', 'Max entries per leg/session · 0 unlimited', 0, 100, 1], ['feePerOrderEstimate', 'Estimated charges · ₹ / filled order', 0, 1000, 0.01],
  ['profitClaimInr', 'Profit claim target · ₹ · 0 disables', 0, 10000000, 1], ['lossClaimInr', 'Loss claim stop · ₹ · 0 disables', 0, 10000000, 1],
] as const
const formOf = (s: StrategySettings) => Object.fromEntries(numeric.map(([key]) => [key, String(s[key] ?? 0)])) as Record<typeof numeric[number][0], string>
const formatInr = (value: number) => value.toLocaleString('en-IN')
function claimSummaryText(enabled: boolean, profit: number, loss: number) {
  if (!enabled) return 'Off (as-is rules)'
  const parts: string[] = []
  if (profit > 0) parts.push(`+₹${formatInr(profit)}`)
  if (loss > 0) parts.push(`−₹${formatInr(loss)}`)
  return parts.length ? parts.join(' / ') : 'On (set amount)'
}

export function StrategySettingsPanel({ saved, effective, active, hasSession = active, online, working, action }: {
  saved: StrategySettings; effective: StrategySettings; active: boolean; hasSession?: boolean; online: boolean; working: string; action: ReturnType<typeof useDashboard>['action'];
}) {
  const [form, setForm] = useState(() => formOf(saved)), [cutoff, setCutoff] = useState(saved.cutoff), [sides, setSides] = useState(saved.enabledSides)
  const [product, setProduct] = useState<BrokerProduct>(productFor(saved))
  const [rules, setRules] = useState<[TargetRule, TargetRule]>(() => [targetRule(saved, 1), targetRule(saved, 2)])
  const [enabled, setEnabled] = useState<[boolean, boolean]>([saved.target1Enabled !== false, saved.target2Enabled !== false])
  const [squareOffEnabled, setSquareOffEnabled] = useState<boolean>(isSquareOffEnabled(saved))
  const [pnlGuard, setPnlGuard] = useState<boolean>(saved.pnlGuardEnabled === true)
  const [normalCutoff, setNormalCutoff] = useState(saved.target1Enabled === false && saved.target2Enabled === false ? DEFAULT_SETTINGS.cutoff : saved.cutoff)
  const [dirty, setDirty] = useState(false), [error, setError] = useState(''), [note, setNote] = useState('')
  const shownEnabled: [boolean, boolean] = dirty ? enabled : [saved.target1Enabled !== false, saved.target2Enabled !== false]
  const shownSquareOff = dirty ? squareOffEnabled : isSquareOffEnabled(saved)
  const shownPnlGuard = dirty ? pnlGuard : saved.pnlGuardEnabled === true
  const shownRules: [TargetRule, TargetRule] = dirty ? rules : [targetRule(saved, 1), targetRule(saved, 2)]
  const [target2Draft, setTarget2Draft] = useState<string | null>(null)
  const shownForm = dirty ? form : formOf(saved), shownCutoff = dirty ? cutoff : saved.cutoff, shownSides = dirty ? sides : saved.enabledSides
  const shownProduct = dirty ? product : productFor(saved)
  const cutoffMinutes = Number(shownCutoff.slice(0, 2)) * 60 + Number(shownCutoff.slice(3)) - 1
  const lastTargetTime = `${String(Math.floor(cutoffMinutes / 60)).padStart(2, '0')}:${String(cutoffMinutes % 60).padStart(2, '0')}`
  const modified = dirty && (shownSquareOff !== isSquareOffEnabled(saved) || shownEnabled[0] !== (saved.target1Enabled !== false) || shownEnabled[1] !== (saved.target2Enabled !== false) || shownPnlGuard !== (saved.pnlGuardEnabled === true) || shownProduct !== productFor(saved) || JSON.stringify(shownRules) !== JSON.stringify([targetRule(saved, 1), targetRule(saved, 2)]) || numeric.some(([key]) => Number(shownForm[key] || 0) !== (saved[key] ?? 0)) || shownCutoff !== saved.cutoff || [...shownSides].sort().join() !== [...saved.enabledSides].sort().join())
  function edit(change: { squareOff?: boolean; enabled?: [boolean, boolean]; pnlGuard?: boolean; product?: BrokerProduct; form?: typeof form; cutoff?: string; sides?: StrategySettings['enabledSides']; rules?: [TargetRule, TargetRule] }) { setSquareOffEnabled(change.squareOff ?? shownSquareOff); setEnabled(change.enabled ?? shownEnabled); setPnlGuard(change.pnlGuard ?? shownPnlGuard); setProduct(change.product ?? shownProduct); setTarget2Draft(null); setRules(change.rules ?? shownRules); setDirty(true); setForm(change.form ?? shownForm); setCutoff(change.cutoff ?? shownCutoff); setSides(change.sides ?? shownSides); setError(''); setNote('') }
  const target2Lots = target2Draft ?? (shownForm.entryLots.trim() && shownForm.target1Lots.trim() ? String(Number(shownForm.entryLots) - Number(shownForm.target1Lots)) : '')
  const changed = !sameSettings(saved, effective)
  function applyServerSettings(fresh: StrategySettings) {
    setForm(formOf(fresh))
    setCutoff(fresh.cutoff)
    setSides(fresh.enabledSides)
    setProduct(productFor(fresh))
    setRules([targetRule(fresh, 1), targetRule(fresh, 2)])
    setEnabled([fresh.target1Enabled !== false, fresh.target2Enabled !== false])
    setSquareOffEnabled(isSquareOffEnabled(fresh))
    setPnlGuard(fresh.pnlGuardEnabled === true)
    setTarget2Draft(null)
    setDirty(false)
  }
  async function reloadFromServer(): Promise<StrategySettings | null> {
    try {
      const response = await fetch(`/api/strategy/settings?strategy=${directionOf(saved)}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) return null
      const body = await response.json() as { saved?: StrategySettings }
      if (!body.saved) return null
      const fresh = validateSettings(body.saved)
      applyServerSettings(fresh)
      return fresh
    } catch {
      return null
    }
  }
  async function save() {
    setError(''); setNote('')
    try {
      const claimKeys = new Set<typeof numeric[number][0]>(['profitClaimInr', 'lossClaimInr'])
      if (numeric.some(([key]) => (!claimKeys.has(key) || shownPnlGuard) && !shownForm[key].trim())) throw new Error('Complete every numeric field. Use 0 only where explicitly allowed.')
      if (shownEnabled[0] && shownEnabled[1] && (!target2Lots.trim() || !Number.isInteger(Number(target2Lots)) || Number(target2Lots) < 1 || Number(shownForm.target1Lots) + Number(target2Lots) !== Number(shownForm.entryLots))) throw new Error('Target 1 lots + target 2 lots must equal entry lots, with at least 1 lot remaining for target 2.')
      const numericValues = Object.fromEntries(numeric.map(([key]) => [key, Number(shownForm[key].trim() || 0)]))
      const settings = validateSettings({ target1Enabled: shownEnabled[0], target2Enabled: shownEnabled[1], squareOffEnabled: shownSquareOff, pnlGuardEnabled: shownPnlGuard, product: shownProduct, direction: saved.direction, target1Points: saved.target1Points, target2Points: saved.target2Points, target1Rule: shownRules[0], target2Rule: shownRules[1], ...numericValues, cutoff: shownCutoff, enabledSides: shownSides })
      const result = await action('/api/strategy/settings', settings, 'save-settings')
      if (result) {
        const reloaded = await reloadFromServer()
        if (!reloaded) setError('Saved, but could not reload settings from server to confirm. Refresh to check.')
        else if (!sameSettings(reloaded, settings)) setError('Server returned different settings after save. Check engine storage.')
        else setNote('Saved to server and reloaded. Protection settings apply immediately to the running session; entry/target rules apply next trading day.')
      }
    } catch (error) { setError(error instanceof Error ? error.message : 'Could not save settings.') }
  }
  const disabled = !!working || !online
  function numberField(key: typeof numeric[number][0], label: string, hint: string, unit?: string, fieldDisabled = false) {
    const [, , min, max, step] = numeric.find(item => item[0] === key)!
    return <label className="setting-field"><span>{label}</span><div className="setting-input"><input type="number" min={min} max={max} step={step} value={shownForm[key]} disabled={disabled || fieldDisabled} onChange={event => edit({ form: { ...shownForm, [key]: event.target.value } })} required={!fieldDisabled} />{unit && <span>{unit}</span>}</div><small>{hint}</small></label>
  }
  function changeRule(index: number, rule: TargetRule) {
    edit({ rules: shownRules.map((r, i) => i === index ? rule : r) as [TargetRule, TargetRule] })
  }
  function toggleTarget(index: number, checked: boolean) {
    const next = shownEnabled.map((value, i) => i === index ? checked : value) as [boolean, boolean]
    const wasDisabled = !shownEnabled[0] && !shownEnabled[1]
    const allDisabled = !next[0] && !next[1]
    if (allDisabled && !wasDisabled) setNormalCutoff(shownCutoff)
    edit({ enabled: next, cutoff: allDisabled && !wasDisabled ? '15:15' : wasDisabled && !allDisabled ? normalCutoff : shownCutoff })
  }
  const allocationValid = !shownEnabled[0] || !shownEnabled[1] || Number(shownForm.target1Lots) >= 0 && Number(target2Lots) >= 1 && Number(shownForm.target1Lots) + Number(target2Lots) === Number(shownForm.entryLots)
  const previewSettings = { ...saved, target1Enabled: shownEnabled[0], target2Enabled: shownEnabled[1], target1Rule: shownRules[0], target2Rule: shownRules[1] }
  const effectiveClaim = pnlClaimLimits(effective)
  const effectiveSquareOff = isSquareOffEnabled(effective)
  async function toggleSquareOff(checked: boolean) {
    setError(''); setNote('')
    setSquareOffEnabled(checked)
    const result = await action('/api/strategy/protection', {
      strategy: directionOf(saved),
      squareOffEnabled: checked,
    }, 'toggle-square-off')
    if (result) {
      const reloaded = await reloadFromServer()
      if (!reloaded) setError('Updated, but could not reload settings from server to confirm. Refresh to check.')
      else setNote(isSquareOffEnabled(reloaded) ? `Auto square-off ON (${reloaded.cutoff} IST). Saved on server.` : 'Auto square-off OFF. Saved on server; manual Stop, SL, targets, candle exits and broker MIS auto square-off still apply.')
    }
  }
  async function togglePnlClaim(checked: boolean) {
    setError(''); setNote('')
    const profit = Number(shownForm.profitClaimInr.trim() || 0)
    const loss = Number(shownForm.lossClaimInr.trim() || 0)
    if (checked && !(profit > 0) && !(loss > 0)) {
      edit({ pnlGuard: true })
      setNote('Enter a Profit Claim or Loss Claim amount above 0, then click Save settings.')
      return
    }
    setPnlGuard(checked)
    const result = await action('/api/strategy/protection', {
      strategy: directionOf(saved),
      pnlGuardEnabled: checked,
      profitClaimInr: Number.isFinite(profit) && profit >= 0 ? profit : 0,
      lossClaimInr: Number.isFinite(loss) && loss >= 0 ? loss : 0,
    }, 'toggle-pnl-claim')
    if (result) {
      const reloaded = await reloadFromServer()
      if (!reloaded) setError('Updated, but could not reload protection from server to confirm. Refresh to check.')
      else setNote(reloaded.pnlGuardEnabled ? `P&L Claim ON (${claimSummaryText(true, reloaded.profitClaimInr ?? 0, reloaded.lossClaimInr ?? 0)}). Saved on server and active immediately.` : 'P&L Claim OFF. Saved on server and active immediately.')
    }
  }
  return <section className="strategy-settings" aria-labelledby="strategy-settings-title">
    <header className="settings-heading"><div><span className="settings-kicker">{strategyName(saved).toUpperCase()} / CONFIGURATION</span><h2 id="strategy-settings-title">Strategy settings</h2><p>Set your entries, target exits and protection in one place.</p></div><span className="settings-status"><LockKeyhole size={13} />Applies next trading day</span></header>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="settings-layout"><div className="settings-main">
        <section className="settings-section" aria-labelledby="entry-settings-title">
          <div className="settings-section-heading"><span className="settings-section-icon"><ArrowUpRight size={18} /></span><div><h3 id="entry-settings-title">Entry setup</h3><p>Size and conditions for each new position.</p></div><span className="settings-section-number">01</span></div>
          <div className="settings-field-grid">
            {numberField('entryLots', 'Entry size', directionOf(saved) === 'sell' ? 'Lots sold short per enabled leg.' : 'Lots bought per enabled leg.', 'lots')}
            <label className="setting-field"><span>Broker product</span><select value={shownProduct} disabled={disabled} onChange={event => edit({ product: event.target.value as BrokerProduct })}><option value="MIS">Day Trade (MIS)</option><option value="NRML">Carry Forward (NRML)</option></select><small>Both products follow this strategy’s square-off time. Overnight holding is not enabled.</small></label>
            {numberField('breakoutPercent', directionOf(saved) === 'sell' ? 'Breakout below reference' : 'Breakout above reference', 'Uses the fixed opening option close.', '%')}
            <fieldset className="setting-legs"><legend>Trade legs</legend><div>{(['CE', 'PE'] as const).map(side => <label key={side}><input type="checkbox" checked={shownSides.includes(side)} disabled={disabled} onChange={event => edit({ sides: event.target.checked ? [...shownSides, side] : shownSides.filter(value => value !== side) })} /><span>{side === 'CE' ? 'Call' : 'Put'}<small>{side}</small></span></label>)}</div><small>Both legs use their own reference and position.</small></fieldset>
          </div>
        </section>
        <section className="settings-section" aria-labelledby="target-settings-title">
          <div className="settings-section-heading"><span className="settings-section-icon"><Crosshair size={18} /></span><div><h3 id="target-settings-title">Target exits</h3><p>Untick either target to disable it. Regular exits and square-off remain active.</p></div><span className="settings-section-number">02</span></div>
          <div className="settings-target-grid">{shownRules.map((rule, index) => <fieldset className="settings-target" key={index}><legend><span>T{index + 1}</span><label><input type="checkbox" checked={shownEnabled[index]} disabled={disabled} onChange={event => toggleTarget(index, event.target.checked)} />Enable Target {index + 1}</label></legend><fieldset disabled={disabled || !shownEnabled[index]} className="settings-target-fields">
            <label className="setting-field"><span>Exit by</span><select value={rule.kind === 'minutes' || rule.kind === 'clock' ? 'time' : rule.kind === 'nifty_points' ? 'nifty_points' : 'price'} disabled={disabled} onChange={event => {
              const mode = event.target.value
              changeRule(index, mode === 'time' ? { kind: 'clock', time: '' } : mode === 'nifty_points' ? { kind: 'nifty_points', value: 99 } : { kind: 'points', value: index ? 40 : 20 })
            }}><option value="price">Price</option><option value="time">Time</option><option value="nifty_points">NIFTY points</option></select></label>
            <label className="setting-field"><span>{rule.kind === 'clock' || rule.kind === 'minutes' ? 'Exit time · IST' : rule.kind === 'nifty_points' ? `NIFTY points beyond ${shownForm.breakoutPercent || '0.09'}% level` : rule.kind === 'percent' ? directionOf(saved) === 'sell' ? 'Fall from entry · %' : 'Gain from entry · %' : rule.kind === 'price' ? 'Option premium · ₹' : directionOf(saved) === 'sell' ? 'Premium points below entry' : 'Premium points above entry'}</span><div className="setting-input">{rule.kind === 'clock' || rule.kind === 'minutes' ? <input type="time" min="09:20" max={lastTargetTime} step="60" value={rule.kind === 'clock' ? rule.time : ''} disabled={disabled} onChange={event => changeRule(index, { kind: 'clock', time: event.target.value })} required /> : <input type="number" min={rule.kind === 'nifty_points' ? '0.05' : '0.01'} max={rule.kind === 'percent' ? 1000 : rule.kind === 'nifty_points' ? 5000 : 100000} step="0.01" value={Number.isFinite(rule.value) ? rule.value : ''} disabled={disabled} onChange={event => changeRule(index, { ...rule, value: event.target.value === '' ? NaN : Number(event.target.value) })} required />}<span>{rule.kind === 'clock' || rule.kind === 'minutes' ? 'IST' : rule.kind === 'percent' ? '%' : rule.kind === 'price' ? '₹' : 'pts'}</span></div>{rule.kind === 'minutes' && <small>Saved duration: {rule.value} min after entry. Select an IST time to replace it; current session stays unchanged.</small>}{rule.kind === 'nifty_points' && <small>Market UP (BUY CE / SELL PE): NIFTY upper + {Number.isFinite(rule.value) ? rule.value : '—'} pts. Market DOWN (BUY PE / SELL CE): NIFTY lower − {Number.isFinite(rule.value) ? rule.value : '—'} pts.</small>}</label>
            {index === 0 ? numberField('target1Lots', directionOf(saved) === 'sell' ? 'Buy back quantity' : 'Sell quantity', 'Use 0 to skip the first target.', 'lots') : <label className="setting-field"><span>{directionOf(saved) === 'sell' ? 'Buy back quantity' : 'Sell quantity'}</span><div className="setting-input"><input type="number" min="1" max="20" step="1" value={shownEnabled[0] ? target2Lots : shownForm.entryLots} disabled={disabled || !shownEnabled[0]} onChange={event => {
              const value = event.target.value, remaining = Number(value), entry = Number(shownForm.entryLots)
              edit({ form: value.trim() && Number.isInteger(remaining) ? { ...shownForm, target1Lots: String(entry - remaining) } : shownForm }); setTarget2Draft(value)
            }} required /><span>lots</span></div><small>Adjusts T1 to keep your total allocation.</small></label>}
          </fieldset></fieldset>)}</div>
          <p className="settings-footnote">With targets enabled, exits trigger normally when reached. Disabling both sets square-off to 15:15 IST; re-enabling a target restores the previous square-off. Regular candle-close exits and the configured stop remain active. With only T2 enabled, it closes the full remaining position. With only T1 enabled, the balance follows regular exits. Time targets use IST regardless of profit or loss.</p>
        </section>
        <section className="settings-section" aria-labelledby="protection-settings-title">
          <div className="settings-section-heading"><span className="settings-section-icon"><ShieldCheck size={18} /></span><div><h3 id="protection-settings-title">Protection & session</h3><p>Keep exits and the trading window under control.</p></div><span className="settings-section-number">03</span></div>
          <div className="settings-field-grid">
            {numberField('stopLossPoints', 'Reference stop', directionOf(saved) === 'sell' ? 'Points above opening close. 0 disables this stop.' : 'Points below opening close. 0 disables this stop.', 'pts')}
            {numberField('exitPercent', directionOf(saved) === 'sell' ? 'Upper candle-close exit' : 'Lower candle-close exit', directionOf(saved) === 'sell' ? 'Cover above reference after a completed 1-minute candle.' : 'Exit below reference after a completed 1-minute candle.', '%')}
            <div className="setting-field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <span>Square-off time</span>
                <label className="settings-switch" style={{ marginLeft: 0 }}>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="Enable automatic Square-off time"
                    checked={shownSquareOff}
                    disabled={disabled}
                    onChange={event => void toggleSquareOff(event.target.checked)}
                  />
                  <span className="settings-switch-track" aria-hidden="true" />
                  <span className="settings-switch-text">{shownSquareOff ? 'On' : 'Off'}</span>
                </label>
              </div>
              <div className="setting-input"><input type="time" min="09:30" max="15:25" step="60" value={shownCutoff} disabled={disabled || !shownSquareOff} onChange={event => edit({ cutoff: event.target.value })} required={shownSquareOff} /><span>IST</span></div>
              <small>{shownSquareOff ? 'Close remaining positions and stop new entries at this time.' : 'Auto square-off is Off. Positions stay open until manual Stop, SL, targets, candle exits or broker MIS auto square-off.'}</small>
            </div>
          </div>
        </section>
        <section className="settings-section" aria-labelledby="pnl-claim-settings-title">
          <div className="settings-section-heading">
            <span className="settings-section-icon"><Wallet size={18} /></span>
            <div>
              <h3 id="pnl-claim-settings-title">Profit &amp; Loss Claim</h3>
              <p>Close all positions immediately and stop trading once daily P&amp;L reaches your limit.</p>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                role="switch"
                aria-label="Enable Profit and Loss Claim protection"
                checked={shownPnlGuard}
                disabled={disabled}
                onChange={event => void togglePnlClaim(event.target.checked)}
              />
              <span className="settings-switch-track" aria-hidden="true" />
              <span className="settings-switch-text">{shownPnlGuard ? 'On' : 'Off'}</span>
            </label>
          </div>
          <div className={`settings-field-grid${shownPnlGuard ? '' : ' is-disabled'}`}>
            {numberField('profitClaimInr', 'Profit claim', 'At or above +₹ session P&L: exit all open trades now, skip targets, and stop strategy (0 disables).', '₹', !shownPnlGuard)}
            {numberField('lossClaimInr', 'Loss claim', 'At or below −₹ session P&L: exit all open trades now, skip targets, and stop strategy (0 disables).', '₹', !shownPnlGuard)}
          </div>
          <p className="settings-footnote">When toggle is Off, existing entry, target, stop and candle-close rules run untouched. When On, reaching either combined realized + open P&amp;L threshold exits all positions at once and stops the strategy for the day.</p>
        </section>
      </div>
      <aside className="settings-overview" aria-label="Configuration preview">
        <div className="settings-summary"><span className="settings-kicker">ORDER ALLOCATION</span><div className="settings-total">{shownForm.entryLots || '—'}<span>lots per leg</span></div><div className="settings-allocation"><div><span>Target 1</span><strong>{shownForm.target1Lots || '—'} <small>lots</small></strong></div><div><span>Target 2</span><strong>{target2Lots || '—'} <small>lots</small></strong></div></div>
          {!allocationValid && <p className="settings-allocation-error" role="status">Target lots must equal entry lots, with at least 1 lot for T2.</p>}
          <dl className="settings-preview"><div><dt>Broker product</dt><dd>{shownProduct === 'MIS' ? 'Day Trade (MIS)' : 'Carry Forward (NRML)'}</dd></div><div><dt>Enabled legs</dt><dd>{shownSides.length ? shownSides.join(' + ') : 'None selected'}</dd></div><div><dt>T1 trigger</dt><dd>{Number(shownForm.target1Lots) === 0 ? 'Skipped' : targetLabel(previewSettings, 1)}</dd></div><div><dt>T2 trigger</dt><dd>{targetLabel(previewSettings, 2)}</dd></div><div><dt>P&amp;L Claim</dt><dd>{claimSummaryText(shownPnlGuard, Number(shownForm.profitClaimInr || 0), Number(shownForm.lossClaimInr || 0))}</dd></div><div><dt>Square-off</dt><dd>{shownSquareOff ? `${shownCutoff || '—'} IST` : 'Off'}</dd></div></dl>
        </div>
        <div className="settings-session-note"><LockKeyhole size={15} /><div><strong>{hasSession ? 'Your session keeps its rules' : 'Save now, start when ready'}</strong><p>{hasSession ? 'Saving prepares the next trading day. Today’s reference, positions and targets stay locked.' : 'Saving settings does not start trading.'}</p></div></div>
        {hasSession && <details className="settings-snapshot"><summary>View current session rules{changed && <span>Different from saved</span>}</summary><dl><div><dt>Broker product</dt><dd>{productFor(effective)}</dd></div><div><dt>Entry</dt><dd>{effective.entryLots} lots</dd></div><div><dt>T1</dt><dd>{effective.target1Lots ? targetLabel(effective, 1) : 'Skipped'}</dd></div><div><dt>T2</dt><dd>{targetLabel(effective, 2)}</dd></div><div><dt>P&amp;L Claim</dt><dd>{claimSummaryText(effectiveClaim.enabled, effectiveClaim.profitClaimInr, effectiveClaim.lossClaimInr)}</dd></div><div><dt>Square-off</dt><dd>{effectiveSquareOff ? `${effective.cutoff} IST` : 'Off'}</dd></div></dl></details>}
      </aside></div>
      <div className="settings-savebar"><div className="settings-save-status">{!online ? <><span>Engine offline</span><small>Reconnect to save settings.</small></> : <><span>{modified ? 'Unsaved changes' : <><Check size={14} />Settings saved</>}</span><small>Applies next trading day</small></>}</div><div className="settings-save-actions"><button type="button" className="button secondary" disabled={!modified || !!working} onClick={() => { setDirty(false); setTarget2Draft(null); setError(''); setNote('') }}>Discard changes</button><button className="button primary" disabled={disabled || !modified}><Save size={14} />{working === 'save-settings' ? 'Saving…' : 'Save settings'}</button></div>{(error || note) && <p className={error ? 'settings-feedback settings-feedback-error' : 'settings-feedback'} role={error ? 'alert' : 'status'}>{error || note}</p>}</div>
    </form>
  </section>
}
