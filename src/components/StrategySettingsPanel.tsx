import { ArrowUpRight, Crosshair, ShieldCheck, Wallet, LockKeyhole, Check, Save } from 'lucide-react'
import { targetLabel } from '../../shared/targets'
import { useState } from 'react'
import type {
  AutoTarget1Mode,
  AutoTarget2Mode,
  BrokerProduct,
  MorningCloseRule,
  StopLossAnchor,
  StrategySettings,
} from '../../shared/settings'
import {
  morningCloseRuleOf,
  sameSettings,
  stopLossAnchorOf,
  validateSettings,
  productFor,
  pnlClaimLimits,
} from '../../shared/settings'
import type { useDashboard } from '../hooks/useDashboard'

const numeric = [
  ['entryLots', 'Entry size', 1, 20, 1],
  ['target1Lots', 'T1 exit lots', 0, 19, 1],
  ['autoTarget1Points', 'Target 1', 0.5, 1000, 0.5],
  ['autoTarget1Ratio', 'Target 1 ratio', 0.1, 5, 0.05],
  ['autoTarget2Points', 'Target 2', 0.5, 2000, 0.5],
  ['stopLossPoints', 'Stop loss', 0, 2000, 0.05],
  ['profitClaimInr', 'Profit claim', 0, 10000000, 1],
  ['lossClaimInr', 'Loss claim', 0, 10000000, 1],
] as const

const formOf = (s: StrategySettings) =>
  Object.fromEntries(
    numeric.map(([key]) => [
      key,
      String(
        s[key] ??
          (key === 'autoTarget1Points' ? 20 : key === 'autoTarget1Ratio' ? 0.5 : key === 'autoTarget2Points' ? 90 : 0),
      ),
    ]),
  ) as Record<typeof numeric[number][0], string>

const formatInr = (value: number) => value.toLocaleString('en-IN')
function claimSummaryText(enabled: boolean, profit: number, loss: number) {
  if (!enabled) return 'Off'
  const parts: string[] = []
  if (profit > 0) parts.push(`+₹${formatInr(profit)}`)
  if (loss > 0) parts.push(`−₹${formatInr(loss)}`)
  return parts.length ? parts.join(' / ') : 'On (set amount)'
}

export function StrategySettingsPanel({ saved, effective, active, hasSession = active, online, working, action }: {
  saved: StrategySettings; effective: StrategySettings; active: boolean; hasSession?: boolean; online: boolean; working: string; action: ReturnType<typeof useDashboard>['action'];
}) {
  const [form, setForm] = useState(() => formOf(saved))
  const [cutoff, setCutoff] = useState(saved.cutoff)
  const [sides, setSides] = useState(saved.enabledSides)
  const [product, setProduct] = useState<BrokerProduct>(productFor(saved))
  const [decisionTime, setDecisionTime] = useState(saved.decisionTime ?? '09:40')
  const [morningCloseRule, setMorningCloseRule] = useState<MorningCloseRule>(morningCloseRuleOf(saved))
  const [autoTargetEnabled, setAutoTargetEnabled] = useState<boolean>(saved.autoTargetEnabled !== false)
  const [autoTarget1Mode, setAutoTarget1Mode] = useState<AutoTarget1Mode>(saved.autoTarget1Mode ?? 'entry_plus_points')
  const [autoTarget2Mode, setAutoTarget2Mode] = useState<AutoTarget2Mode>(saved.autoTarget2Mode ?? 'low_plus_points')
  const [stopLossAnchor, setStopLossAnchor] = useState<StopLossAnchor>(stopLossAnchorOf(saved))
  const [disableCandleExit, setDisableCandleExit] = useState<boolean>(saved.disableCandleExit !== false)
  const [enabled, setEnabled] = useState<[boolean, boolean]>([saved.target1Enabled !== false, saved.target2Enabled !== false])
  const [pnlGuard, setPnlGuard] = useState<boolean>(saved.pnlGuardEnabled === true)
  const [dirty, setDirty] = useState(false), [error, setError] = useState(''), [note, setNote] = useState('')
  const [target2Draft, setTarget2Draft] = useState<string | null>(null)

  const shownEnabled: [boolean, boolean] = dirty ? enabled : [saved.target1Enabled !== false, saved.target2Enabled !== false]
  const shownPnlGuard = dirty ? pnlGuard : saved.pnlGuardEnabled === true
  const shownForm = dirty ? form : formOf(saved)
  const shownCutoff = dirty ? cutoff : saved.cutoff
  const shownSides = dirty ? sides : saved.enabledSides
  const shownProduct = dirty ? product : productFor(saved)
  const shownDecisionTime = dirty ? decisionTime : (saved.decisionTime ?? '09:40')
  const shownMorningRule = dirty ? morningCloseRule : morningCloseRuleOf(saved)
  const shownAutoTarget = dirty ? autoTargetEnabled : saved.autoTargetEnabled !== false
  const shownAutoT1Mode = dirty ? autoTarget1Mode : (saved.autoTarget1Mode ?? 'entry_plus_points')
  const shownAutoT2Mode = dirty ? autoTarget2Mode : (saved.autoTarget2Mode ?? 'low_plus_points')
  const shownSlAnchor = dirty ? stopLossAnchor : stopLossAnchorOf(saved)
  const shownDisableCandleExit = dirty ? disableCandleExit : saved.disableCandleExit !== false

  const cutoffMinutes = Number(shownCutoff.slice(0, 2)) * 60 + Number(shownCutoff.slice(3)) - 1
  const lastTargetTime = `${String(Math.floor(cutoffMinutes / 60)).padStart(2, '0')}:${String(cutoffMinutes % 60).padStart(2, '0')}`

  const modified = dirty && (
    shownEnabled[0] !== (saved.target1Enabled !== false) ||
    shownEnabled[1] !== (saved.target2Enabled !== false) ||
    shownPnlGuard !== (saved.pnlGuardEnabled === true) ||
    shownProduct !== productFor(saved) ||
    shownDecisionTime !== (saved.decisionTime ?? '09:40') ||
    shownMorningRule !== morningCloseRuleOf(saved) ||
    shownAutoTarget !== (saved.autoTargetEnabled !== false) ||
    shownAutoT1Mode !== (saved.autoTarget1Mode ?? 'entry_plus_points') ||
    shownAutoT2Mode !== (saved.autoTarget2Mode ?? 'low_plus_points') ||
    shownSlAnchor !== stopLossAnchorOf(saved) ||
    shownDisableCandleExit !== (saved.disableCandleExit !== false) ||
    numeric.some(([key]) => Number(shownForm[key] || 0) !== (saved[key] ?? (key === 'autoTarget1Points' ? 20 : key === 'autoTarget1Ratio' ? 0.5 : key === 'autoTarget2Points' ? 90 : 0))) ||
    shownCutoff !== saved.cutoff ||
    [...shownSides].sort().join() !== [...saved.enabledSides].sort().join()
  )

  function edit(change: Partial<{
    enabled: [boolean, boolean]; pnlGuard: boolean; product: BrokerProduct;
    decisionTime: string; morningCloseRule: MorningCloseRule;
    autoTargetEnabled: boolean; autoTarget1Mode: AutoTarget1Mode; autoTarget2Mode: AutoTarget2Mode;
    stopLossAnchor: StopLossAnchor; disableCandleExit: boolean;
    form: typeof form; cutoff: string; sides: StrategySettings['enabledSides'];
  }>) {
    setEnabled(change.enabled ?? shownEnabled)
    setPnlGuard(change.pnlGuard ?? shownPnlGuard)
    setProduct(change.product ?? shownProduct)
    setDecisionTime(change.decisionTime ?? shownDecisionTime)
    setMorningCloseRule(change.morningCloseRule ?? shownMorningRule)
    setAutoTargetEnabled(change.autoTargetEnabled ?? shownAutoTarget)
    setAutoTarget1Mode(change.autoTarget1Mode ?? shownAutoT1Mode)
    setAutoTarget2Mode(change.autoTarget2Mode ?? shownAutoT2Mode)
    setStopLossAnchor(change.stopLossAnchor ?? shownSlAnchor)
    setDisableCandleExit(change.disableCandleExit ?? shownDisableCandleExit)
    setTarget2Draft(null)
    setDirty(true)
    setForm(change.form ?? shownForm)
    setCutoff(change.cutoff ?? shownCutoff)
    setSides(change.sides ?? shownSides)
    setError('')
    setNote('')
  }

  const target2Lots = target2Draft ?? (shownForm.entryLots.trim() && shownForm.target1Lots.trim() ? String(Number(shownForm.entryLots) - Number(shownForm.target1Lots)) : '')
  const changed = !sameSettings(saved, effective)

  async function save() {
    setError(''); setNote('')
    try {
      const claimKeys = new Set<typeof numeric[number][0]>(['profitClaimInr', 'lossClaimInr'])
      if (numeric.some(([key]) => (!claimKeys.has(key) || shownPnlGuard) && !shownForm[key].trim())) throw new Error('Complete every numeric field.')
      if (shownEnabled[0] && shownEnabled[1] && (!target2Lots.trim() || !Number.isInteger(Number(target2Lots)) || Number(target2Lots) < 1 || Number(shownForm.target1Lots) + Number(target2Lots) !== Number(shownForm.entryLots))) throw new Error('T1 lots + T2 lots must equal entry lots.')
      const numericValues = Object.fromEntries(numeric.map(([key]) => [key, Number(shownForm[key].trim() || 0)]))
      const settings = validateSettings({
        ...saved,
        target1Enabled: shownEnabled[0],
        target2Enabled: shownEnabled[1],
        pnlGuardEnabled: shownPnlGuard,
        product: shownProduct,
        entryMode: 'morning_940',
        decisionTime: shownDecisionTime,
        morningCloseRule: shownMorningRule,
        autoTargetEnabled: shownAutoTarget,
        autoTarget1Mode: shownAutoT1Mode,
        autoTarget2Mode: shownAutoT2Mode,
        target1Points: Number(shownForm.autoTarget1Points || 20),
        target2Points: Number(shownForm.autoTarget2Points || 90),
        target1Rule: undefined,
        target2Rule: undefined,
        stopLossAnchor: shownSlAnchor,
        disableCandleExit: shownDisableCandleExit,
        ...numericValues,
        cutoff: shownCutoff,
        enabledSides: shownSides,
      })
      const result = await action('/api/strategy/settings', settings, 'save-settings')
      if (result) setNote('Saved for next trading day and new backtests.')
    } catch (error) { setError(error instanceof Error ? error.message : 'Could not save settings.') }
  }

  async function applyProtectionToday() {
    setError(''); setNote('')
    try {
      const result = await action('/api/strategy/protection', {
        pnlGuardEnabled: shownPnlGuard,
        profitClaimInr: Number(shownForm.profitClaimInr || 0),
        lossClaimInr: Number(shownForm.lossClaimInr || 0),
        stopLossPoints: Number(shownForm.stopLossPoints || 0),
        disableCandleExit: shownDisableCandleExit,
      }, 'update-protection')
      if (result) setNote('Updated today’s protection & P&L Claim.')
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not update protection.') }
  }

  const disabled = !!working || !online
  function numberField(key: typeof numeric[number][0], label: string, hint: string, unit?: string, fieldDisabled = false) {
    const [, , min, max, step] = numeric.find(item => item[0] === key)!
    return <label className="setting-field"><span>{label}</span><div className="setting-input"><input type="number" min={min} max={max} step={step} value={shownForm[key]} disabled={disabled || fieldDisabled} onChange={event => edit({ form: { ...shownForm, [key]: event.target.value } })} required={!fieldDisabled} />{unit && <span>{unit}</span>}</div><small>{hint}</small></label>
  }

  const previewSettings: StrategySettings = {
    ...saved,
    entryMode: 'morning_940',
    decisionTime: shownDecisionTime,
    morningCloseRule: shownMorningRule,
    autoTargetEnabled: shownAutoTarget,
    autoTarget1Mode: shownAutoT1Mode,
    autoTarget1Points: Number(shownForm.autoTarget1Points || 20),
    autoTarget1Ratio: Number(shownForm.autoTarget1Ratio || 0.5),
    autoTarget2Mode: shownAutoT2Mode,
    autoTarget2Points: Number(shownForm.autoTarget2Points || 90),
    stopLossAnchor: shownSlAnchor,
    disableCandleExit: shownDisableCandleExit,
    target1Enabled: shownEnabled[0],
    target2Enabled: shownEnabled[1],
  }
  const effectiveClaim = pnlClaimLimits(effective)

  return <section className="strategy-settings" aria-labelledby="strategy-settings-title">
    <header className="settings-heading">
      <div>
        <span className="settings-kicker">NIFTY 009 · 09:40 DAY-LOW</span>
        <h2 id="strategy-settings-title">Strategy settings</h2>
        <p>09:20 levels · 09:40 decision · Same-day low targets · Fixed daily exit.</p>
      </div>
      <span className="settings-status"><LockKeyhole size={13} />Applies next trading day</span>
    </header>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="settings-layout"><div className="settings-main">

        {/* 01 Entry */}
        <section className="settings-section" aria-labelledby="entry-settings-title">
          <div className="settings-section-heading"><span className="settings-section-icon"><ArrowUpRight size={18} /></span><div><h3 id="entry-settings-title">Entry</h3><p>09:20 ATM capture, trade at decision candle close.</p></div><span className="settings-section-number">01</span></div>
          <div className="settings-field-grid">
            {numberField('entryLots', 'Entry lots', 'Lots per trade.', 'lots')}
            <label className="setting-field">
              <span>Order product</span>
              <select value={shownProduct} disabled={disabled} onChange={event => edit({ product: event.target.value as BrokerProduct })}>
                <option value="MIS">MIS (Intraday)</option>
                <option value="NRML">NRML (Daily square-off)</option>
              </select>
              <small>No carry-forward to next day.</small>
            </label>
            <label className="setting-field">
              <span>Decision time</span>
              <div className="setting-input">
                <input type="time" min="09:25" max={lastTargetTime} step="300" value={shownDecisionTime} disabled={disabled} onChange={event => edit({ decisionTime: event.target.value })} required />
                <span>IST</span>
              </div>
              <small>Picks side closing above 09:20 level.</small>
            </label>
            <fieldset className="setting-legs"><legend>Trade legs</legend><div>{(['CE', 'PE'] as const).map(side => <label key={side}><input type="checkbox" checked={shownSides.includes(side)} disabled={disabled} onChange={event => edit({ sides: event.target.checked ? [...shownSides, side] : shownSides.filter(value => value !== side) })} /><span>{side === 'CE' ? 'Call' : 'Put'}<small>{side}</small></span></label>)}</div></fieldset>
          </div>
        </section>

        {/* 02 Auto Targets (same-day low & entry) */}
        <section className="settings-section" aria-labelledby="target-settings-title">
          <div className="settings-section-heading">
            <span className="settings-section-icon"><Crosshair size={18} /></span>
            <div><h3 id="target-settings-title">Targets</h3><p>{shownAutoTarget ? 'Auto targets from same-day low & entry (never previous day).' : 'Fixed point targets above entry.'}</p></div>
            <label className="settings-switch">
              <input
                type="checkbox"
                role="switch"
                aria-label="Enable Auto target"
                checked={shownAutoTarget}
                disabled={disabled}
                onChange={event => edit({ autoTargetEnabled: event.target.checked })}
              />
              <span className="settings-switch-track" aria-hidden="true" />
              <span className="settings-switch-text">{shownAutoTarget ? 'Auto' : 'Manual'}</span>
            </label>
          </div>
          <div className="settings-field-grid">
            <div className="setting-field">
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', fontSize: '12px', fontWeight: 600 }}>
                <input type="checkbox" checked={shownEnabled[0]} disabled={disabled} onChange={event => edit({ enabled: [event.target.checked, shownEnabled[1]] })} />
                <span>Enable Target 1</span>
              </label>
              {shownAutoTarget && shownAutoT1Mode === 'low_plus_ratio'
                ? numberField('autoTarget1Ratio', 'Target 1 ratio', 'Entry + ratio × (Entry − Low).', '×', !shownEnabled[0])
                : numberField('autoTarget1Points', 'Target 1', shownAutoTarget && shownAutoT1Mode === 'low_plus_points' ? 'Same-day Low + points.' : 'Entry + points (default 20).', 'pts', !shownEnabled[0])}
            </div>
            <div className="setting-field">
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', fontSize: '12px', fontWeight: 600 }}>
                <input type="checkbox" checked={shownEnabled[1]} disabled={disabled} onChange={event => edit({ enabled: [shownEnabled[0], event.target.checked] })} />
                <span>Enable Target 2</span>
              </label>
              {shownAutoTarget && shownAutoT2Mode === 'entry_plus_diff'
                ? <p className="settings-footnote" style={{ marginTop: '12px' }}>Entry + (Entry − Same-day Low)</p>
                : numberField('autoTarget2Points', 'Target 2', shownAutoTarget && shownAutoT2Mode === 'low_plus_points' ? 'Same-day Low + points (80 / 90 / 100).' : 'Entry + points.', 'pts', !shownEnabled[1])}
            </div>
            {numberField('target1Lots', 'T1 exit lots', '0 skips T1.', 'lots', !shownEnabled[0])}
            <label className="setting-field">
              <span>T2 exit lots</span>
              <div className="setting-input"><input type="number" min="1" max="20" step="1" value={shownEnabled[0] ? target2Lots : shownForm.entryLots} disabled={disabled || !shownEnabled[0]} onChange={event => {
                const value = event.target.value, remaining = Number(value), entry = Number(shownForm.entryLots)
                edit({ form: value.trim() && Number.isInteger(remaining) ? { ...shownForm, target1Lots: String(entry - remaining) } : shownForm }); setTarget2Draft(value)
              }} required /><span>lots</span></div>
              <small>Remaining quantity exits at T2.</small>
            </label>
          </div>
        </section>

        {/* 03 Stop loss & exit */}
        <section className="settings-section" aria-labelledby="protection-settings-title">
          <div className="settings-section-heading"><span className="settings-section-icon"><ShieldCheck size={18} /></span><div><h3 id="protection-settings-title">Stop loss &amp; exit</h3><p>Only SL &amp; Targets run after entry. Fixed daily exit.</p></div><span className="settings-section-number">03</span></div>
          <div className="settings-field-grid">
            {numberField('stopLossPoints', 'Stop loss', 'Points below anchor (20–30 typical; 0 disables).', 'pts')}
            <label className="setting-field"><span>Square-off time</span><div className="setting-input"><input type="time" min="09:30" max="15:25" step="300" value={shownCutoff} disabled={disabled} onChange={event => edit({ cutoff: event.target.value })} required /><span>IST</span></div><small>Auto exit daily. Next-day cleanup enabled.</small></label>
          </div>
        </section>

        {/* 04 Profit & Loss Claim */}
        <section className="settings-section" aria-labelledby="pnl-claim-settings-title">
          <div className="settings-section-heading">
            <span className="settings-section-icon"><Wallet size={18} /></span>
            <div>
              <h3 id="pnl-claim-settings-title">Profit &amp; Loss Claim</h3>
              <p>Close all positions and stop for today when P&amp;L hits limit.</p>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                role="switch"
                aria-label="Enable Profit and Loss Claim protection"
                checked={shownPnlGuard}
                disabled={disabled}
                onChange={event => edit({ pnlGuard: event.target.checked })}
              />
              <span className="settings-switch-track" aria-hidden="true" />
              <span className="settings-switch-text">{shownPnlGuard ? 'On' : 'Off'}</span>
            </label>
          </div>
          <div className={`settings-field-grid${shownPnlGuard ? '' : ' is-disabled'}`}>
            {numberField('profitClaimInr', 'Profit claim', '0 disables.', '₹', !shownPnlGuard)}
            {numberField('lossClaimInr', 'Loss claim', '0 disables.', '₹', !shownPnlGuard)}
          </div>
          {hasSession && (
            <div style={{ padding: '0 1.25rem 1rem', display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="button secondary" disabled={disabled} onClick={() => void applyProtectionToday()}>
                Apply protection to today’s session
              </button>
            </div>
          )}
        </section>

        {/* Collapsed Advanced rules */}
        <details className="settings-section" style={{ padding: '0.85rem 1.25rem' }}>
          <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>
            Advanced rules
          </summary>
          <div className="settings-field-grid" style={{ padding: '1rem 0 0.25rem' }}>
            <label className="setting-field">
              <span>09:40 close rule</span>
              <select value={shownMorningRule} disabled={disabled} onChange={event => edit({ morningCloseRule: event.target.value as MorningCloseRule })}>
                <option value="option_above_920">Option close above 09:20 level</option>
                <option value="spot_above_920">NIFTY spot above 09:20 close</option>
                <option value="option_higher_close">Higher option close (CE vs PE)</option>
              </select>
            </label>
            <label className="setting-field">
              <span>Target 1 formula</span>
              <select value={shownAutoT1Mode} disabled={disabled} onChange={event => edit({ autoTarget1Mode: event.target.value as AutoTarget1Mode })}>
                <option value="entry_plus_points">Entry + points</option>
                <option value="low_plus_points">Same-day Low + points</option>
                <option value="low_plus_ratio">Entry + ratio × (Entry − Low)</option>
              </select>
            </label>
            <label className="setting-field">
              <span>Target 2 formula</span>
              <select value={shownAutoT2Mode} disabled={disabled} onChange={event => edit({ autoTarget2Mode: event.target.value as AutoTarget2Mode })}>
                <option value="low_plus_points">Same-day Low + points</option>
                <option value="entry_plus_diff">Entry + (Entry − Low)</option>
                <option value="entry_plus_points">Entry + points</option>
              </select>
            </label>
            <label className="setting-field">
              <span>Stop loss anchor</span>
              <select value={shownSlAnchor} disabled={disabled} onChange={event => edit({ stopLossAnchor: event.target.value as StopLossAnchor })}>
                <option value="decision_close">09:40 decision close</option>
                <option value="entry">Actual entry price</option>
                <option value="reference">09:20 reference close</option>
              </select>
            </label>
            <label className="setting-field">
              <span>Candle-close exit</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', fontSize: '13px' }}>
                <input type="checkbox" checked={shownDisableCandleExit} disabled={disabled} onChange={event => edit({ disableCandleExit: event.target.checked })} />
                <span>SL &amp; Target only (recommended)</span>
              </label>
            </label>
          </div>
        </details>
      </div>

      <aside className="settings-overview" aria-label="Configuration preview">
        <div className="settings-summary"><span className="settings-kicker">SUMMARY</span><div className="settings-total">{shownForm.entryLots || '—'}<span>lots per trade</span></div><div className="settings-allocation"><div><span>Target 1</span><strong>{shownForm.target1Lots || '—'} <small>lots</small></strong></div><div><span>Target 2</span><strong>{target2Lots || '—'} <small>lots</small></strong></div></div>
          <dl className="settings-preview">
            <div><dt>Decision</dt><dd>{shownDecisionTime} IST</dd></div>
            <div><dt>Product</dt><dd>{shownProduct}</dd></div>
            <div><dt>T1</dt><dd>{Number(shownForm.target1Lots) === 0 ? 'Skipped' : targetLabel(previewSettings, 1)}</dd></div>
            <div><dt>T2</dt><dd>{targetLabel(previewSettings, 2)}</dd></div>
            <div><dt>Stop loss</dt><dd>{Number(shownForm.stopLossPoints || 0) > 0 ? `${shownForm.stopLossPoints} pts` : 'Off'}</dd></div>
            <div><dt>P&amp;L Claim</dt><dd>{claimSummaryText(shownPnlGuard, Number(shownForm.profitClaimInr || 0), Number(shownForm.lossClaimInr || 0))}</dd></div>
            <div><dt>Exit</dt><dd>{shownCutoff || '—'} IST</dd></div>
          </dl>
        </div>
        {hasSession && <details className="settings-snapshot"><summary>Current session rules{changed && <span>Different</span>}</summary><dl><div><dt>Entry</dt><dd>{effective.entryLots} lots · {productFor(effective)}</dd></div><div><dt>T1</dt><dd>{effective.target1Lots ? targetLabel(effective, 1) : 'Skipped'}</dd></div><div><dt>T2</dt><dd>{targetLabel(effective, 2)}</dd></div><div><dt>P&amp;L Claim</dt><dd>{claimSummaryText(effectiveClaim.enabled, effectiveClaim.profitClaimInr, effectiveClaim.lossClaimInr)}</dd></div><div><dt>Exit</dt><dd>{effective.cutoff} IST</dd></div></dl></details>}
      </aside></div>

      <div className="settings-savebar"><div className="settings-save-status">{!online ? <><span>Engine offline</span><small>Reconnect to save settings.</small></> : <><span>{modified ? 'Unsaved changes' : <><Check size={14} />Settings saved</>}</span><small>Applies next trading day · available in backtest</small></>}</div><div className="settings-save-actions"><button type="button" className="button secondary" disabled={!modified || !!working} onClick={() => { setDirty(false); setTarget2Draft(null); setError(''); setNote('') }}>Discard</button><button className="button primary" disabled={disabled || !modified}><Save size={14} />{working === 'save-settings' ? 'Saving…' : 'Save settings'}</button></div>{(error || note) && <p className={error ? 'settings-feedback settings-feedback-error' : 'settings-feedback'} role={error ? 'alert' : 'status'}>{error || note}</p>}</div>
    </form>
  </section>
}
