import { BrandLogo } from './BrandLogo'

export function StartupSplash() {
  return (
    <main className="startup-screen" aria-label="Mavrix Trading">
      <div className="startup-shell">
        <section className="startup-panel" role="status" aria-live="polite" aria-label="Loading Mavrix Trading workspace">
          <div className="startup-brand">
            <BrandLogo width={204} />
          </div>
          <hr className="startup-divider" aria-hidden="true" />
          <div className="startup-meta">
            <span className="startup-badge">009 BREAKOUT</span>
            <p className="startup-subtitle">NIFTY Options Execution Workspace</p>
          </div>
          <div className="startup-progress-wrap">
            <div className="startup-progress-track" aria-hidden="true">
              <div className="startup-progress-bar" />
            </div>
            <div className="startup-status-row">
              <span className="startup-status-label">Verifying session</span>
              <span className="startup-status-exchange">mStock · NSE F&amp;O</span>
            </div>
          </div>
        </section>
        <p className="startup-footer">
          MAVRIX TRADING<span>·</span>009 ALGO
        </p>
      </div>
    </main>
  )
}
