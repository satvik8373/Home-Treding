import { useEffect, useState } from 'react'
import type { InsightsReport } from '../../shared/insights'
import { money, price } from '../lib/format'
import type { useDashboard } from '../hooks/useDashboard'

const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)

export function InsightsPanel({
  mode,
  online,
  action,
}: {
  mode: 'paper' | 'live'
  online: boolean
  action: ReturnType<typeof useDashboard>['action']
}) {
  const [report, setReport] = useState<InsightsReport | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [noteDate, setNoteDate] = useState(todayIst)
  const [noteText, setNoteText] = useState('')
  const [noteStatus, setNoteStatus] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const cancel = new AbortController()
    setLoading(true)
    void fetch(`/api/insights?mode=${encodeURIComponent(mode)}`, {
      cache: 'no-store',
      signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(12_000)]),
    })
      .then(async res => {
        const body = await res.json()
        if (!res.ok) throw new Error(body.error || 'Could not load insights.')
        if (!cancel.signal.aborted) {
          setReport(body)
          setError('')
        }
      })
      .catch(err => {
        if (!cancel.signal.aborted) setError(err instanceof Error ? err.message : 'Insights unavailable.')
      })
      .finally(() => {
        if (!cancel.signal.aborted) setLoading(false)
      })
    return () => cancel.abort()
  }, [mode, revision])

  async function submitNote(event: React.FormEvent) {
    event.preventDefault()
    if (!noteText.trim()) return
    setNoteStatus('')
    const res = await action('/api/insights/memory', { date: noteDate, note: noteText.trim() }, 'save-memory')
    if (res) {
      setNoteText('')
      setNoteStatus('Saved to strategy memory file.')
      setRevision(v => v + 1)
    }
  }

  return (
    <section
      className="panel"
      aria-labelledby="insights-title"
      style={{
        marginTop: '1.25rem',
        padding: '1.25rem',
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '14px',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
        <div>
          <span className="history-eyebrow">IMPROVEMENT &amp; MEMORY</span>
          <h3 id="insights-title" style={{ margin: '2px 0 4px', color: '#0f172a', fontSize: '1.05rem' }}>
            Market condition, history suggestions &amp; memory
          </h3>
          <p style={{ margin: 0, color: '#64748b', fontSize: '12px' }}>
            Computed strictly from saved {mode.toUpperCase()} sessions and recorded intraday levels.
          </p>
        </div>
        <button type="button" className="text-button" disabled={!online || loading} onClick={() => setRevision(v => v + 1)}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && <p className="analytics-error" role="alert" style={{ marginTop: '10px' }}>{error}</p>}

      {report && (
        <div style={{ display: 'grid', gap: '1rem', marginTop: '1rem' }}>
          <div style={{ padding: '12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <strong style={{ color: '#0f172a', fontSize: '13px' }}>{report.regimeLabel}</strong>
              <span style={{ color: '#64748b', fontSize: '11px' }}>
                {report.stats.sessionsAnalyzed} session(s) · {report.stats.closedCycles} closed trade(s)
                {report.stats.grossPnl != null ? ` · Gross ${money(report.stats.grossPnl)}` : ''}
              </span>
            </div>
            <p style={{ margin: '4px 0 0', color: '#475569', fontSize: '12px' }}>{report.regimeDetail}</p>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.85rem' }}>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', background: '#ffffff' }}>
              <h4 style={{ margin: '0 0 8px', fontSize: '12px', textTransform: 'uppercase', letterSpacing: '0.06em', color: '#64748b' }}>
                Daily suggestions
              </h4>
              <ul style={{ margin: 0, paddingLeft: '16px', display: 'grid', gap: '8px', fontSize: '12px', color: '#1e293b' }}>
                {report.dailySuggestions.map(item => (
                  <li key={item.id}>
                    <strong>{item.title}:</strong> {item.detail}
                  </li>
                ))}
              </ul>
            </div>
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', background: '#ffffff' }}>
              <h4 style={{ margin: '0 0 8px', fontSize: '12px', textTransform: 'uppercase', letterSpacing: '0.06em', color: '#64748b' }}>
                Trade-history improvements
              </h4>
              <ul style={{ margin: 0, paddingLeft: '16px', display: 'grid', gap: '8px', fontSize: '12px', color: '#1e293b' }}>
                {report.historySuggestions.map(item => (
                  <li key={item.id}>
                    <strong>{item.title}:</strong> {item.detail}
                    {item.evidence ? <span style={{ color: '#64748b' }}> ({item.evidence})</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', background: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
              <strong style={{ fontSize: '12px', color: '#0f172a' }}>Strategy Memory File</strong>
              <code style={{ fontSize: '11px', color: '#475569' }}>{report.memoryPath}</code>
            </div>

            <form onSubmit={event => void submitNote(event)} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
              <input
                type="date"
                value={noteDate}
                onChange={e => setNoteDate(e.target.value)}
                aria-label="Memory note date"
                style={{ padding: '6px 8px', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
              />
              <input
                type="text"
                value={noteText}
                onChange={e => setNoteText(e.target.value)}
                placeholder="Save market structure note (e.g. Expiry day, choppy range)"
                maxLength={500}
                style={{ flex: '1 1 240px', padding: '6px 10px', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
              />
              <button type="submit" className="button secondary" disabled={!online || !noteText.trim()}>
                Save note
              </button>
            </form>
            {noteStatus && <p style={{ margin: '0 0 8px', fontSize: '12px', color: '#16a34a' }}>{noteStatus}</p>}

            {report.recentMemory.length > 0 ? (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ textAlign: 'left', color: '#64748b', borderBottom: '1px solid #e2e8f0' }}>
                      <th style={{ padding: '6px 8px' }}>Date</th>
                      <th style={{ padding: '6px 8px' }}>Regime</th>
                      <th style={{ padding: '6px 8px' }}>Selected</th>
                      <th style={{ padding: '6px 8px' }}>CE Ref / Low</th>
                      <th style={{ padding: '6px 8px' }}>PE Ref / Low</th>
                      <th style={{ padding: '6px 8px' }}>Realized</th>
                      <th style={{ padding: '6px 8px' }}>Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.recentMemory.map(day => (
                      <tr key={day.date} style={{ borderBottom: '1px solid #e2e8f0', color: '#0f172a' }}>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{day.date}</td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{day.regime.replaceAll('_', ' ')}</td>
                        <td style={{ padding: '6px 8px' }}>{day.selectedSide ?? '—'}</td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{price(day.ceRefClose)} / {price(day.ceDayLow)}</td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{price(day.peRefClose)} / {price(day.peDayLow)}</td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{money(day.realizedPnl ?? null)}</td>
                        <td style={{ padding: '6px 8px' }}>{day.notes || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: '12px', color: '#64748b' }}>No saved memory entries yet.</p>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
