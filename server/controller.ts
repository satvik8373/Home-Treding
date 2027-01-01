import { directionOf, signFor, isBeyondEntry, sessionTotalPnlDiagnostic } from '../shared/strategy.ts'
import type { StrategyDirection } from '../shared/strategy.ts'
import { randomUUID } from 'node:crypto'
import type { Activity, AppState, BrokerConnection, Candle, Mark, Mode, OrderAudit, OrderIntent, Reason, Side, TradingSession } from '../shared/model.ts'
import { RULES } from '../shared/model.ts'
import { freshMark } from '../shared/market.ts'
import { BrokerError, INDEX_TOKEN, type TradingBroker, type MStock } from './broker.ts'
import { applyFill, candleSignal, isEntryReason, levels, observeReentry, orderQuantity, priceExitSignal, targetSignal, validCandle } from './strategy.ts'
import { targetEnabled, targetRule } from '../shared/targets.ts'
import { aggregateReference, completedBoundary, isTradingDay, istDate, istTime } from './time.ts'
import type { Store } from './store.ts'
import type { MarketFeed } from './feed.ts'
import { DEFAULT_SETTINGS, SELL_DEFAULT_SETTINGS, effectiveCutoff, isSquareOffEnabled, sameSettings, settingsFor, validateSettings, productFor, pnlClaimLimits } from '../shared/settings.ts'
import type { StrategySettings } from '../shared/settings.ts'
import { rejectionSummary, matchesPositionRow, isNiftyDerivativePosition } from './orderIdentity.ts'

type Feed = Pick<MarketFeed, 'status' | 'lastTickAt' | 'connect' | 'close' | 'onMark' | 'onChange'> & Partial<Pick<MarketFeed, 'setAgent'>>
type Repository = Pick<Store, 'session' | 'loadSession' | 'saveSession' | 'broker' | 'saveBroker'> & Partial<Pick<Store, 'get' | 'put' | 'persist'>>
const SIDES: Side[] = ['CE', 'PE']
const active = (s: TradingSession | null) => !!s && ['armed', 'preparing', 'running', 'stopping'].includes(s.status)
export const hasExposure = (s: TradingSession | null) => !!s && (!!s.pending || SIDES.some(side => !!s.legs[side]?.position))
class PositionReadError extends Error {}

export class Controller {
  persistence?: () => AppState['persistence']
  authorizeBroker?: (account: string, freshlyVerified?: boolean) => void
  execution?: { kind: 'hosted-paper'; liveExecution: false; reason: string }
  session: TradingSession | null
  marks: Record<string, Mark> = {}
  busy = false
  onChange: () => void = () => {}
  onSessionSnapshot: (session: TradingSession) => void = () => {}
  onConnectionChange?: (verified: boolean, connection: BrokerConnection) => void
  isEntryFeedBlocked?: () => boolean
  syncConnectionState(verified: boolean, connection: BrokerConnection): void {
    this.verified = verified
    this.connection = structuredClone(connection)
    if (verified) this.connectionAttempt = 0
  }
  connectionState(): { verified: boolean; connection: BrokerConnection } {
    return { verified: this.verified, connection: structuredClone(this.connection) }
  }
  private notifyConnectionChange(): void {
    this.onConnectionChange?.(this.verified, structuredClone(this.connection))
  }
  private connection: BrokerConnection = { phase: 'idle', message: 'Connect your mStock account.', checkedAt: null, nextRetryAt: null }
  private connectionAttempt = 0
  private connectionGeneration = 0
  private transientDisconnect = false
  private restoring = false
  private verified = false
  private stopRequested = false
  private queue: Promise<unknown> = Promise.resolve()
  private auth: { id: string; apiKey: string; username: string; expires: number; attempts: number; method?: 'totp'; expectedAccount?: string; verifiedCredentials?: import('./store.ts').SavedBroker } | null = null
  prepareRouteChange(): void {
    if (this.busy || this.restoring) throw new Error('Wait for the current broker request before changing execution IP.')
    if (active(this.session) || hasExposure(this.session) || this.session?.status === 'blocked') throw new Error('Stop and flatten the strategy before releasing or changing execution IP.')
    if (this.broker.credentials || this.store.broker()) throw new Error('Disconnect mStock before releasing or changing execution IP.')
    this.auth = null
    this.connectionGeneration++
  }
  private lastQuotes = 0
  private quotesInFlight = false
  private spotQuotesInFlight = false
  private quoteTasks = new Map<Side, Promise<void>>()
  private quoteIssues: Partial<Record<Side, string>> = {}
  private lastPositionCheck = 0
  private lastHistoryAttempt = 0
  private prepareEmptyAttempts = 0
  private historyInFlight = false
  private lastPendingAttempt = 0
  private backoff: Partial<Record<Side, number>> = {}
  private recentFills: Partial<Record<Side, { at: number; preQuantity: number; postQuantity: number }>> = {}
  private repumpPending = false
  private retryAt = 0
  private pumpTask: Promise<void> | null = null
  private savedSession = ''
  private suspended = false
  private sellPreferences: StrategySettings = structuredClone(SELL_DEFAULT_SETTINGS)
  private preferences: StrategySettings = structuredClone(DEFAULT_SETTINGS)
  constructor(public broker: TradingBroker & Partial<Pick<MStock, 'login' | 'verify' | 'verifyAccount' | 'logout' | 'onAuthFailure' | 'setFetcher'>>,
    private store: Repository, public feed: Feed, private now = Date.now) {
    broker.onAuthFailure = () => {
      const at = this.now()
      this.verified = false; this.transientDisconnect = false; this.feed.close()
      if (this.session && (active(this.session) || hasExposure(this.session))) {
        this.session.brokerDisconnectedAt = at
        this.session.status = 'blocked'
        this.note('Broker session rejected or expired. Reconnect mStock to resume monitoring or reconcile.', 'error')
      }
      this.connection = { phase: 'rejected', message: 'mStock rejected the saved session or API key. Sign in again.', checkedAt: at, nextRetryAt: null, disconnectedAt: at }
      this.notifyConnectionChange()
      this.onChange()
    }
    this.session = store.session()
    if (this.session?.settings) {
      const s = this.session.settings as StrategySettings & Record<string, unknown>
      if (s.squareOffEnabled === undefined || s.pnlGuardEnabled === undefined || s.profitClaimInr === undefined || s.lossClaimInr === undefined) {
        this.session.settings = {
          ...s,
          squareOffEnabled: typeof s.squareOffEnabled === 'boolean' ? s.squareOffEnabled : true,
          pnlGuardEnabled: typeof s.pnlGuardEnabled === 'boolean' ? s.pnlGuardEnabled : false,
          profitClaimInr: typeof s.profitClaimInr === 'number' && Number.isFinite(s.profitClaimInr) ? s.profitClaimInr : 0,
          lossClaimInr: typeof s.lossClaimInr === 'number' && Number.isFinite(s.lossClaimInr) ? s.lossClaimInr : 0,
        }
      }
    }
    const safeSettings = (raw: unknown, fallback: StrategySettings, key: string, persistBackfill = false): StrategySettings => {
      try {
        const normalized = validateSettings(raw)
        if (persistBackfill && raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const obj = raw as Record<string, unknown>
          if (obj.squareOffEnabled === undefined || obj.pnlGuardEnabled === undefined || obj.profitClaimInr === undefined || obj.lossClaimInr === undefined) {
            store.put?.(key, normalized)
          }
        }
        return normalized
      }
      catch (error) {
        console.warn(`[n009] Invalid saved ${key}; falling back to default settings.`, error instanceof Error ? error.message : '')
        return structuredClone(fallback)
      }
    }
    const savedSettings = store.get?.('strategy:settings')
    if (savedSettings) this.preferences = safeSettings(savedSettings, DEFAULT_SETTINGS, 'strategy:settings', true)
    else store.put?.('strategy:settings', this.preferences)
    const savedSell = store.get?.('strategy:settings:sell')
    if (savedSell) this.sellPreferences = safeSettings({ ...(savedSell as object), direction: 'sell' }, SELL_DEFAULT_SETTINGS, 'strategy:settings:sell', true)
    else { this.sellPreferences = { ...structuredClone(this.preferences), direction: 'sell' }; store.put?.('strategy:settings:sell', this.sellPreferences) }
    feed.onMark = mark => {
      if (this.suspended) return
      if (!freshMark(mark, this.now())) return
      const previous = this.marks[mark.token]
      if (previous && (mark.receivedAt < previous.receivedAt
        || mark.exchangeAt != null && previous.exchangeAt != null && mark.exchangeAt < previous.exchangeAt)) return
      this.marks[mark.token] = mark
      // Preserve a protective stop, P&L claim, or target touch even if the next price arrives while
      // another broker request is in flight. Entry decisions still require candles.
      if (this.session?.status === 'running' || this.session?.status === 'blocked' && hasExposure(this.session)) {
        if (this.checkPnlClaim(this.session)) {
          if (this.busy || this.pumpTask) this.repumpPending = true
        } else {
          const spotPrice = this.freshSpot()?.price ?? null
          const spotRefClose = this.session.spotReference?.close ?? null
          const sessionSettings = settingsFor(this.session)
          for (const side of SIDES) {
            const leg = this.session.legs[side]
            if (!leg?.position) continue
            const isOptionTick = leg.contract.token === mark.token
            const isSpotTick = mark.token === INDEX_TOKEN && this.usesNiftyTarget(this.session)
            if (!isOptionTick && !isSpotTick) continue
            const optPrice = isOptionTick ? mark.price : this.fresh(side)?.price ?? 0
            const exit = optPrice > 0
              ? priceExitSignal(leg, optPrice, sessionSettings, this.now(), spotPrice, spotRefClose)
              : isSpotTick
                ? targetSignal(leg, 0, sessionSettings, this.now(), spotPrice, spotRefClose)
                : null
            if (exit && (!leg.exitReason || exit === 'STOP_LOSS' && ['TARGET_1', 'TARGET_2'].includes(leg.exitReason))) {
              leg.exitReason = exit; this.save()
              if (this.busy || this.pumpTask) this.repumpPending = true
            }
          }
        }
      }
      this.onChange(); void this.pump()
    }
    feed.onChange = () => this.onChange()
  }
  connected(): boolean { return this.verified && !!this.broker.credentials && this.broker.credentials.expiresAt > this.now() }
  strategySettings(direction: StrategyDirection = 'buy'): StrategySettings { return structuredClone(direction === 'sell' ? this.sellPreferences : this.preferences) }
  reloadStrategySettings(): void {
    const safeSettings = (raw: unknown, fallback: StrategySettings): StrategySettings => {
      try { return validateSettings(raw) } catch { return structuredClone(fallback) }
    }
    const savedSettings = this.store.get?.('strategy:settings')
    if (savedSettings) this.preferences = safeSettings(savedSettings, DEFAULT_SETTINGS)
    const savedSell = this.store.get?.('strategy:settings:sell')
    if (savedSell) this.sellPreferences = safeSettings({ ...(savedSell as object), direction: 'sell' }, SELL_DEFAULT_SETTINGS)
  }
  saveStrategySettings(input: unknown): StrategySettings {
    const settings = validateSettings(input)
    if (!this.store.put) throw new Error('Persistent settings storage is unavailable.')
    const dir = directionOf(settings)
    const key = dir === 'sell' ? 'strategy:settings:sell' : 'strategy:settings'
    this.store.put(key, settings)
    if (dir === 'sell') this.sellPreferences = settings
    else this.preferences = settings
    let triggered = false
    if (this.session && directionOf(this.session.settings) === dir && input && typeof input === 'object') {
      const body = input as Record<string, unknown>
      const prev = settingsFor(this.session)
      const next: StrategySettings = {
        ...prev,
        ...(body.squareOffEnabled !== undefined ? { squareOffEnabled: isSquareOffEnabled(settings) } : {}),
        ...(body.pnlGuardEnabled !== undefined ? { pnlGuardEnabled: settings.pnlGuardEnabled === true } : {}),
        ...(body.profitClaimInr !== undefined ? { profitClaimInr: settings.profitClaimInr ?? 0 } : {}),
        ...(body.lossClaimInr !== undefined ? { lossClaimInr: settings.lossClaimInr ?? 0 } : {}),
      }
      const protectionChanged =
        prev.squareOffEnabled !== next.squareOffEnabled ||
        prev.pnlGuardEnabled !== next.pnlGuardEnabled ||
        (prev.profitClaimInr ?? 0) !== (next.profitClaimInr ?? 0) ||
        (prev.lossClaimInr ?? 0) !== (next.lossClaimInr ?? 0)
      if (protectionChanged) {
        this.session.settings = next
        this.session.claimWarning = null
        this.recordIntervention('update_protection', `Protection updated: P&L Claim ${next.pnlGuardEnabled ? 'ON' : 'OFF'} (+₹${next.profitClaimInr ?? 0} / −₹${next.lossClaimInr ?? 0}), Square-off ${isSquareOffEnabled(next) ? `ON (${next.cutoff})` : 'OFF'}.`)
        if (this.session.status === 'running' || (this.session.status === 'blocked' && hasExposure(this.session))) {
          if (this.checkPnlClaim(this.session)) triggered = true
        }
      }
    }
    this.onChange()
    if (triggered) queueMicrotask(() => void this.pump())
    return structuredClone(settings)
  }
  private connectionSnapshot(): BrokerConnection {
    if (this.broker.credentials && this.broker.credentials.expiresAt <= this.now()) return { phase: 'expired', message: 'Your mStock session has expired. Sign in again with a fresh OTP or authenticator code.', checkedAt: this.connection.checkedAt, nextRetryAt: null }
    return { ...this.connection }
  }
  private retryBrokerCheck() {
    this.verified = false
    this.transientDisconnect = true
    const at = this.now()
    const attempt = ++this.connectionAttempt
    const delay = Math.min(60_000, 5000 * 2 ** Math.min(attempt - 1, 4))
    const disconnectedAt = this.connection.disconnectedAt ?? at
    if (this.session && (active(this.session) || hasExposure(this.session))) {
      this.session.brokerDisconnectedAt = disconnectedAt
    }
    this.connection = { phase: 'retrying', message: `Broker connection interrupted. Saved token retained; retrying automatically (attempt ${attempt}).`, checkedAt: at, nextRetryAt: at + delay, retryCount: attempt, disconnectedAt }
    this.notifyConnectionChange()
    this.onChange()
  }
  snapshot(csrf = ''): AppState {
    const credentials = this.broker.credentials
    const feedDiagnostics = (this.feed as { diagnostics?: { lastError?: string } }).diagnostics
    return { csrf, persistence: this.persistence?.(), runtime: this.execution, strategyProfiles: { buy: this.strategySettings('buy'), sell: this.strategySettings('sell') }, savedSettings: this.strategySettings(), serverTime: this.now(), busy: this.busy, broker: { linked: credentials ? { account: credentials.account, name: credentials.name, totpRenewal: credentials.authMethod === 'totp' } : null, verificationMethod: credentials?.authMethod ?? null, connection: this.connectionSnapshot(), connected: this.connected(),
      account: this.connected() ? credentials!.account : null, name: this.connected() ? credentials!.name : null,
      expiresAt: credentials?.expiresAt ?? null, feed: this.feed.status, feedError: feedDiagnostics?.lastError || undefined, lastTickAt: this.feed.lastTickAt },
      session: this.session, marks: this.marks }
  }
  private save(): void {
    if (this.session) {
      const serialized = JSON.stringify(this.session)
      // Quotes are transient. Avoid a synchronous FULL SQLite transaction for
      // every tick when no durable trading state has changed.
      if (serialized !== this.savedSession) {
        this.store.saveSession(this.session)
        this.savedSession = serialized // only suppress writes after a successful commit
        try { this.onSessionSnapshot(this.session) } catch { /* memory sync never interrupts execution */ }
      }
    }
    this.onChange()
  }
  private note(message: string, level: Activity['level'] = 'info'): void {
    if (!this.session) return
    this.session.message = message
    if (this.session.activity.at(-1)?.message !== message) this.session.activity.push({ at: this.now(), level, message })
    this.session.activity = this.session.activity.slice(-300)
    this.save()
  }
  private audit(intent: OrderIntent, change: Partial<OrderAudit>): void {
    if (!this.session) return
    this.session.orderAudit ??= []
    let entry = this.session.orderAudit.find(item => item.id === intent.id)
    if (!entry) {
      entry = { id: intent.id, tag: intent.tag, orderId: intent.orderId, side: intent.side, symbol: intent.symbol, transaction: intent.transaction, quantity: intent.quantity,
        reason: intent.reason, submittedAt: intent.submittedAt, updatedAt: this.now(), mode: this.session.mode, status: 'unknown', filled: null, average: null, detail: '' }
      this.session.orderAudit.push(entry)
    }
    Object.assign(entry, change, { updatedAt: this.now(), orderId: intent.orderId ?? change.orderId ?? entry.orderId })
    entry.events ??= []
    if (entry.events.at(-1)?.status !== entry.status || entry.events.at(-1)?.detail !== entry.detail) entry.events.push({ at: this.now(), status: entry.status, detail: entry.detail })
    this.save()
  }
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.catch(() => {}).then(async () => {
      this.busy = true; this.onChange()
      try { return await work() } finally {
        try { await this.store.persist?.() } finally {
          this.busy = false; this.onChange()
          if (this.repumpPending) {
            this.repumpPending = false
            queueMicrotask(() => void this.pump())
          }
        }
      }
    })
    this.queue = result
    return result
  }
  async restore(): Promise<void> {
    if (this.restoring) return
    const saved = this.broker.credentials ?? this.store.broker(), generation = this.connectionGeneration
    if (saved) this.broker.credentials = saved
    if (!saved || saved.expiresAt <= this.now()) {
      this.verified = false
      this.connection = saved ? { phase: 'expired', message: 'Your mStock session has expired. Sign in again.', checkedAt: null, nextRetryAt: null } : { phase: 'idle', message: 'Connect your mStock account.', checkedAt: null, nextRetryAt: null }
      if (hasExposure(this.session)) { this.session!.status = 'blocked'; this.note('Reconnect the same mStock account to reconcile the saved position or order.', 'error') }
      this.onChange(); return
    }
    this.restoring = true
    this.connection = { phase: 'checking', message: 'Checking the saved mStock session.', checkedAt: this.connection.checkedAt, nextRetryAt: null }; this.onChange()
    try {
      this.authorizeBroker?.(saved.account)
      try { await this.broker.verifyAccount?.() }
      catch (error) {
        if (generation !== this.connectionGeneration || this.broker.credentials !== saved) return
        if (error instanceof BrokerError && error.definitive) {
          this.verified = false; this.feed.close()
          this.connection = { phase: 'rejected', message: `mStock account check failed: ${error.message}`, checkedAt: this.now(), nextRetryAt: null }
          this.notifyConnectionChange()
          this.onChange()
        } else this.retryBrokerCheck()
        return
      }
      if (generation !== this.connectionGeneration || this.broker.credentials !== saved) return
      this.verified = true; this.connectionAttempt = 0
      const wasTransient = this.transientDisconnect
      this.transientDisconnect = false
      this.connection = { phase: 'connected', message: 'Broker session verified. Market stream status is separate.', checkedAt: this.now(), nextRetryAt: null, retryCount: 0, disconnectedAt: null }
      this.notifyConnectionChange()
      this.subscribe()
      const today = istDate(this.now())
      if (this.session && this.session.date !== today) {
        if (hasExposure(this.session)) {
          this.stopRequested = true
          this.note('Previous trading day position detected — running automatic next-day square-off cleanup (no carry-forward).', 'error')
          await this.reconcile()
          return
        }
        if (active(this.session)) {
          this.session.status = 'stopped'
          this.session.brokerDisconnectedAt = null
          this.note('Previous day session auto-closed (no carry-forward).')
          return
        }
      }
      if (this.session && (['armed', 'preparing', 'running'].includes(this.session.status) || wasTransient && this.session.status === 'blocked' && !this.session.pending) && this.session.date === today
        && this.now() < istTime(this.session.date, effectiveCutoff(settingsFor(this.session)))) {
        if (this.session.mode === 'live' && !this.session.pending) {
          await this.checkPositions(false)
          if (!this.session.pnlVerified) { this.session.status = 'blocked'; this.note('Saved broker quantities do not match. Reconcile this same day-session before resuming.', 'error'); return }
        }
        this.session.brokerDisconnectedAt = null
        this.session.status = this.session.legs.CE && this.session.legs.PE ? 'running' : 'armed'
        this.note(wasTransient
          ? 'Broker connection recovered. Resuming today’s session safely with original references and trades.'
          : 'Same day-session restored: original references, rules, trades, positions, entry counts and reset state retained. Unresolved orders reconcile before new actions.')
        return
      }
      if (hasExposure(this.session)) await this.reconcile()
      else if (active(this.session)) { this.session!.status = 'stopped'; this.note('Previous flat session restored. Start when ready.') }
    } catch (error) {
      // A position-read/ownership failure is not a broker logout.
      if (this.verified && this.session) {
        if (!(error instanceof PositionReadError)) this.session.status = 'blocked'
        this.note(error instanceof Error ? error.message : 'Session recovery needs reconciliation.', 'error')
      } else {
        this.connection = { phase: 'rejected', message: 'This broker account cannot be restored in this workspace. Use the workspace where it was connected.', checkedAt: this.now(), nextRetryAt: null }
        this.onChange()
      }
    } finally { this.restoring = false; this.onChange() }
  }
  async recheckConnection(): Promise<void> {
    if (this.connected()) return
    if (!this.broker.credentials || this.broker.credentials.expiresAt <= this.now()) throw new Error('Sign in with a fresh verification code to reconnect mStock.')
    if (this.busy || this.auth) throw new Error('Complete the current login or wait for the broker request to finish.')
    await this.restore()
  }
  private subscribe(): void {
    if (!this.broker.credentials) return
    this.marks = {}
    this.quoteTasks.clear(); this.quoteIssues = {}
    this.feed.connect(this.broker.credentials, [INDEX_TOKEN, ...SIDES.flatMap(side => this.session?.legs[side]?.contract.token ? [this.session.legs[side]!.contract.token] : [])])
  }
  async beginLogin(username: string, password: string, apiKey: string): Promise<string> {
    return this.exclusive(async () => {
      if (active(this.session) && this.connected()) throw new Error('Stop the strategy before changing the broker connection.')
      if (!this.broker.login) throw new Error('Broker login is unavailable.')
      this.connectionGeneration++
      this.auth = null
      await this.broker.login(username, password)
      const id = randomUUID()
      this.auth = { id, username, apiKey, expires: this.now() + 600_000, attempts: 0 }
      return id
    })
  }
  async beginTotp(apiKey?: string): Promise<string> {
    return this.exclusive(async () => {
      if (active(this.session) && this.connected()) throw new Error('Stop the strategy before changing the broker connection.')
      const saved = this.broker.credentials ?? this.store.broker(), reuse = apiKey === undefined
      if (reuse && (!saved || saved.authMethod !== 'totp')) throw new Error('No saved Authenticator connection is available. Connect mStock first.')
      if (reuse && this.connected()) throw new Error('Your saved mStock connection is already active.')
      const key = reuse ? saved!.apiKey : apiKey.trim()
      if (!key || key.length > 1024) throw new Error('Enter a valid mStock Type A API key.')
      if (!this.broker.verify) throw new Error('Broker verification is unavailable.')
      this.connectionGeneration++
      const id = randomUUID()
      this.auth = { id, apiKey: key, username: reuse ? saved!.account : '', expires: this.now() + 600_000, attempts: 0, method: 'totp', ...(reuse ? { expectedAccount: saved!.account } : {}) }
      return id
    })
  }
  async verifyLogin(id: string, code: string, method: 'otp' | 'totp'): Promise<void> {
    return this.exclusive(async () => {
      const auth = this.auth
      if (!auth || auth.id !== id || auth.expires < this.now()) throw new Error('Login expired. Start the connection again.')
      if (auth.attempts++ >= 5) { this.auth = null; throw new Error('Too many verification attempts. Start login again.') }
      if (auth.method && method !== auth.method) throw new Error('Use the Authenticator code for this connection.')
      if (!this.broker.verify) throw new Error('Broker verification is unavailable.')
      const credentials = auth.verifiedCredentials ?? { ...await this.broker.verify(auth.apiKey, code, method, auth.username), authMethod: method }
      auth.verifiedCredentials = credentials
      if (auth.expectedAccount && credentials.account !== auth.expectedAccount) { this.auth = null; throw new Error('The verified broker account does not match your saved connection. Use connection setup to change accounts.') }
      if (hasExposure(this.session) && this.session!.account !== credentials.account) throw new Error('Reconnect the same account that owns the saved strategy position.')
      const previous = this.broker.credentials
      this.authorizeBroker?.(credentials.account, true)
      // The code has already created a token. Retain it securely if the read-only
      // funds check encounters a transient outage instead of consuming the code again.
      try { this.store.saveBroker(credentials) } catch (error) { this.broker.credentials = previous; throw error }
      this.connectionGeneration++; this.feed.close(); this.marks = {}; this.broker.credentials = credentials; this.verified = false; this.auth = null
      this.notifyConnectionChange()
      try { await this.broker.verifyAccount?.() }
      catch (error) {
        if (error instanceof BrokerError && error.definitive) {
          this.connection = { phase: 'rejected', message: `mStock account check failed: ${error.message}`, checkedAt: this.now(), nextRetryAt: null }; this.notifyConnectionChange(); this.onChange(); throw error
        }
        this.retryBrokerCheck(); return
      }
      this.verified = true; this.connectionAttempt = 0
      this.connection = { phase: 'connected', message: 'Broker session verified. Market stream status is separate.', checkedAt: this.now(), nextRetryAt: null }
      this.notifyConnectionChange()
      this.subscribe(); this.onChange()
    })
  }
  releaseBrokerForTransfer(account: string): void {
    if (active(this.session) || hasExposure(this.session) || this.busy) throw new Error('The original workspace is running or has a position/pending order. Stop and flatten it before moving the broker connection.')
    if (this.broker.credentials && this.broker.credentials.account !== account) return
    this.connectionGeneration++; this.auth = null; this.verified = false
    this.feed.close(); this.marks = {}; this.broker.credentials = null; this.store.saveBroker(null)
    this.connection = { phase: 'idle', message: 'Broker connection moved after verification in another workspace. Trading history remains here.', checkedAt: this.now(), nextRetryAt: null }
    this.notifyConnectionChange()
    this.onChange()
  }
  async disconnect(): Promise<void> {
    return this.exclusive(async () => {
      if (active(this.session) || hasExposure(this.session)) throw new Error('Stop and flatten the strategy before disconnecting.')
      this.connectionGeneration++
      if (this.connected()) await this.broker.logout?.()
      this.feed.close(); this.verified = false; this.broker.credentials = null; this.store.saveBroker(null); this.marks = {}; this.connection = { phase: 'idle', message: 'Connect your mStock account.', checkedAt: null, nextRetryAt: null }; this.notifyConnectionChange(); this.onChange()
    })
  }
  async start(mode: Mode, direction: StrategyDirection = 'buy'): Promise<void> {
    if (direction !== 'buy' && direction !== 'sell') throw new Error('Choose the Buy or Sell strategy.')
    await this.exclusive(async () => {
      if (mode === 'live' && this.execution?.liveExecution === false) throw new Error(this.execution.reason)
      const now = this.now(), date = istDate(now)
      if (!this.connected()) throw new Error('Connect and verify your mStock account first.')
      const preferences = this.strategySettings(direction)
      const permissions = this.broker.credentials?.permissions
      const savedDay = this.store.loadSession(this.broker.credentials!.account, date, mode, direction)
      const locked = this.session?.date === date && this.session.account === this.broker.credentials!.account && this.session.mode === mode && directionOf(this.session.settings) === direction ? this.session : savedDay
      const sessionProduct = productFor(locked ? settingsFor(locked) : preferences)
      if (mode === 'live' && permissions && (!permissions.exchanges.includes('NFO') || !permissions.products.includes(sessionProduct) || !permissions.orderTypes.includes('MARKET'))) {
        if (!permissions.exchanges.includes('NFO')) throw new Error(`This broker login does not advertise NSE F&O (NFO). Check the activated segments in mStock, then use Refresh login metadata. Required: NFO, ${sessionProduct} and MARKET.`)
        throw new Error(`This broker login does not advertise NFO, ${sessionProduct} and MARKET access required by the strategy. Verify account trading permissions with mStock before using Live mode.`)
      }
      if (active(this.session)) throw new Error('The strategy is already running.')
      if (hasExposure(this.session)) throw new Error('Reconcile the saved position or order before starting.')
      const startLimit = effectiveCutoff(preferences)
      if (!isTradingDay(now) || now < istTime(date, '09:00') || now >= istTime(date, startLimit)) throw new Error(`Start on a trading weekday between 09:00 and ${startLimit} IST.`)
      const previous = this.session
      if (!previous || previous.date !== date || previous.account !== this.broker.credentials!.account || previous.mode !== mode || directionOf(previous.settings) !== direction) {
        this.session = this.store.loadSession(this.broker.credentials!.account, date, mode, direction) ?? { id: randomUUID(), date, mode, account: this.broker.credentials!.account, status: 'armed',
          message: '', atm: null, expiry: null, legs: {}, pending: null, pnlVerified: true, trades: [], activity: [], settings: structuredClone(preferences) }
      }
      if (directionOf(this.session?.settings) !== direction) throw new Error('Saved strategy direction mismatch. Reconcile before starting.')
      if (this.session?.claimTriggered) {
        throw new Error(
          this.session.claimTriggered === 'PROFIT_CLAIM'
            ? 'Profit Claim already closed today’s session. Strategy stays stopped until the next trading day.'
            : 'Loss Claim already closed today’s session. Strategy stays stopped until the next trading day.',
        )
      }
      if (hasExposure(this.session)) throw new Error('This mode has saved exposure that needs reconciliation before starting.')
      if (mode === 'live' && !this.session!.pnlVerified) throw new Error('This day-session has unverified quantity accounting. Automatic entries remain blocked; review the broker ledger before resuming. Position reconciliation alone does not verify historical P&L.')
      this.session!.settings ??= structuredClone(settingsFor(this.session))
      this.stopRequested = false
      this.recentFills = {}
      this.repumpPending = false
      this.prepareEmptyAttempts = 0
      this.session!.status = 'armed'
      // A restart never backfills entry signals from earlier candles.
      for (const side of SIDES) if (this.session!.legs[side]) this.session!.legs[side]!.lastCandleEnd = completedBoundary(now)
      this.note(now < istTime(date, RULES.referenceEnd) ? 'Armed. Waiting for the 09:15–09:20 reference candle to complete.' : 'Loading official NIFTY opening candle and ATM contracts.')
      if (!sameSettings(settingsFor(this.session), preferences)) this.note('Resuming today\'s existing day-session and locked rules. Saved setting changes apply on the next trading day.')
    })
    void this.pump()
  }
  async checkpointForRestart(): Promise<void> {
    this.suspended = true
    try { await this.exclusive(async () => { this.save() }) }
    catch (error) { this.suspended = false; throw error }
  }
  resumeAfterAbortedRestart(): void { this.suspended = false }
  async stop(): Promise<void> {
    // Set outside the serial queue so a slow order request cannot allow a second BUY.
    this.stopRequested = true
    await this.exclusive(async () => {
      if (!this.session) throw new Error('There is no strategy session to stop.')
      this.session.status = 'stopping'; this.note('Stop requested. Closing confirmed strategy positions.')
    })
    void this.pump()
  }
  async reconcile(): Promise<void> {
    await this.exclusive(async () => {
      if (!this.connected()) throw new Error('Reconnect your broker to reconcile saved orders and positions.')
      if (!this.session) return
      if (hasExposure(this.session)) this.stopRequested = true
      if (this.session.account !== this.broker.credentials!.account) throw new Error('The saved strategy belongs to a different broker account.')
      await this.resolvePending()
      if (this.session.pending) return
      await this.checkPositions(false)
      this.recentFills = {}
      this.session.status = hasExposure(this.session) ? 'stopping' : 'stopped'
      this.stopRequested = hasExposure(this.session)
      this.note(hasExposure(this.session) ? 'Positions reconciled. Closing the recovered exposure.' : !this.session.pnlVerified ? 'Broker positions are flat, but historical quantity accounting remains unverified. Automatic entries remain blocked; review the broker ledger.' : 'Broker and saved state reconciled. Start when ready.')
    })
    void this.pump()
  }
  private async prepare(): Promise<void> {
    const session = this.session!, now = this.now()
    session.status = 'preparing'; this.note('Checking the completed 09:15–09:20 NIFTY spot candles.')
    const spotBars = await this.broker.history(INDEX_TOKEN, 'NSE', session.date, now, false, true)
    const opening = aggregateReference(spotBars, session.date)
    if (!opening) throw new Error('The official NIFTY opening candle is unavailable. Retry when broker history is ready.')
    const contracts = await this.broker.contracts(session.date, opening.close, true)
    const legs: TradingSession['legs'] = {}
    const sessionSettings = settingsFor(session)
    for (const contract of contracts) {
      const preHistoryBoundary = completedBoundary(this.now())
      const bars = await this.broker.history(contract.token, 'NFO', session.date, this.now(), false, true)
      const reference = aggregateReference(bars, session.date)
      if (!reference) throw new Error(`The 09:15–09:20 ${contract.side} reference candles are unavailable. No levels were guessed.`)
      const seenEnd = Math.max(reference.end, bars.filter(bar => bar.end <= preHistoryBoundary).at(-1)?.end ?? reference.end)
      legs[contract.side] = { contract, reference, ...levels(reference.close, sessionSettings), position: null, realized: 0,
        entries: 0, lastCandleEnd: seenEnd, exitReason: null }
      const leg = legs[contract.side]!
      const past = bars.filter(bar => validCandle(bar) && bar.start >= istTime(session.date, RULES.referenceEnd) && bar.end <= leg.lastCandleEnd).sort((a, b) => a.end - b.end)
      leg.firstSignalConsumed = past.some(bar => isBeyondEntry(bar.close, leg, sessionSettings, true))
      leg.reentryReady = leg.firstSignalConsumed && !!past.length && signFor(sessionSettings) * (past.at(-1)!.close - (directionOf(sessionSettings) === 'sell' ? leg.lower : leg.upper)) < 0
    }
    if (session.mode === 'live') await this.requireNoExistingNifty()
    session.legs = legs; session.atm = contracts[0].strike; session.expiry = contracts[0].expiry; session.spotReference = opening
    session.status = this.stopRequested ? 'stopping' : 'running'; this.save(); this.subscribe()
    this.note('Reference closes locked. Waiting for the next completed one-minute candle.')
  }
  private async requireNoExistingNifty(): Promise<void> {
    const positions = await this.broker.positions()
    if (positions.some(p => isNiftyDerivativePosition(p) && p.quantity !== 0)) throw new Error('Existing NIFTY broker exposure must be closed or reconciled before a new session.')
  }
  private fresh(side: Side, maxAge = 5000): Mark | null {
    const leg = this.session?.legs[side], mark = leg ? this.marks[leg.contract.token] : null
    return freshMark(mark, this.now(), maxAge) ? mark : null
  }
  private freshSpot(maxAge = 5000): Mark | null {
    const mark = this.marks[INDEX_TOKEN]
    return freshMark(mark, this.now(), maxAge) ? mark : null
  }
  private usesNiftyTarget(session: TradingSession | null): boolean {
    if (!session) return false
    const settings = settingsFor(session)
    return (targetEnabled(settings, 1) && targetRule(settings, 1).kind === 'nifty_points')
      || (targetEnabled(settings, 2) && targetRule(settings, 2).kind === 'nifty_points')
  }
  private async checkPositions(allowLagGrace = true): Promise<void> {
    if (!this.session || this.session.mode === 'paper') return
    // An unavailable read pauses this cycle, without turning a transient outage
    // into a permanent stop. Verified quantity mismatches remain hard errors.
    let positions
    try { positions = await this.broker.positions() }
    catch { throw new PositionReadError('Broker position verification is delayed. Orders are paused; retrying automatically.') }
    for (const side of SIDES) {
      const leg = this.session.legs[side]
      if (!leg) continue
      const relevant = positions.filter(p => matchesPositionRow(p, leg.contract, productFor(settingsFor(this.session))))
      const actual = signFor(settingsFor(this.session), leg.position?.direction) * relevant.reduce((total, p) => total + p.quantity, 0), expected = leg.position?.quantity ?? 0
      if (actual === expected) {
        delete this.recentFills[side]
        continue
      }
      const recent = allowLagGrace ? this.recentFills[side] : undefined
      if (recent && this.now() - recent.at < 12_000) {
        const low = Math.min(recent.preQuantity, recent.postQuantity)
        const high = Math.max(recent.preQuantity, recent.postQuantity)
        if (actual >= low && actual <= high) continue
      }
      if (actual < 0 || actual > expected) throw new Error(`Unexpected ${side} broker exposure. Automatic orders are blocked until reconciled.`)
      this.session.pnlVerified = false
      if (leg.position && actual) leg.position.quantity = actual
      else leg.position = null
      delete this.recentFills[side]
      this.note(`${side} quantity changed outside this engine. New entries are paused; realized P&L needs broker verification.`, 'error')
    }
    this.lastPositionCheck = this.now(); this.save()
  }
  private async submit(side: Side, reason: Reason, directionOverride?: 'buy' | 'sell'): Promise<void> {
    if (reason === 'BREAKOUT' && this.isEntryFeedBlocked?.()) {
      this.note(`${side} new entry skipped: Feed stale (>30s without tick). Monitoring existing positions only.`, 'error')
      return
    }
    const session = this.session!, leg = session.legs[side]!
    if (session.pending || this.now() < (this.backoff[side] ?? 0)) return
    const buy = isEntryReason(reason)
    const manual = reason === 'MANUAL_ENTRY'
    if (buy && (this.stopRequested || session.claimTriggered || !manual && session.status !== 'running' || !session.pnlVerified
      || !manual && !settingsFor(session).enabledSides.includes(side) || this.now() >= istTime(session.date, effectiveCutoff(settingsFor(session))))) return
    const quantity = orderQuantity(leg, reason, settingsFor(session))
    if (quantity <= 0) return
    let mark = this.fresh(side)
    const hadMarkBeforePositions = !!mark
    if (session.mode === 'live') {
      if (buy && !mark) await Promise.all([this.loadQuotes([side]), this.checkPositions()])
      else await this.checkPositions()
      if (buy && !session.pnlVerified) return
      mark = this.fresh(side)
    } else if (buy && !mark) {
      await this.loadQuotes([side])
      mark = this.fresh(side)
    }
    // Stop can arrive while broker position verification is in flight.
    if (buy && (this.stopRequested || session.claimTriggered || this.now() >= istTime(session.date, effectiveCutoff(settingsFor(session))))) return
    if (buy && !mark && hadMarkBeforePositions) {
      await this.loadQuotes([side])
      mark = this.fresh(side)
      if (!mark) {
        this.note(`${side} entry waiting: ${this.quoteIssues[side] ?? 'price became stale during broker verification'}. Retrying for up to 90 seconds after the signal candle.`, this.quoteIssues[side] ? 'error' : 'info'); return
      }
    }
    if (buy && !mark) {
      this.note(`${side} entry waiting: ${this.quoteIssues[side] ?? 'no fresh official market price'}. Retrying for up to 90 seconds after the signal candle.`, this.quoteIssues[side] ? 'error' : 'info'); return
    }
    // Quote/position reads may finish after Stop, cutoff, logout or signal expiry.
    if (buy && (!this.connected() || this.stopRequested || session.claimTriggered || session !== this.session || !manual && session.status !== 'running'
      || this.now() >= istTime(session.date, effectiveCutoff(settingsFor(session)))
      || !manual && leg.pendingBreakout && this.now() - leg.pendingBreakout.candle.end > 90_000)) return
    mark = this.fresh(side)
    const dir = directionOf(settingsFor(session))
    const intentDirection: 'buy' | 'sell' = buy
      ? (directionOverride ?? (dir === 'sell' ? 'sell' : 'buy'))
      : (leg.position?.direction ?? (dir === 'sell' ? 'sell' : 'buy'))
    const transaction = buy
      ? (intentDirection === 'sell' ? 'SELL' : 'BUY')
      : (intentDirection === 'sell' ? 'BUY' : 'SELL')
    const intent: OrderIntent = { id: randomUUID(), tag: `n009${randomUUID().replaceAll('-', '').slice(0, 14)}`,
      side, symbol: leg.contract.symbol, instrumentToken: leg.contract.token, expiry: leg.contract.expiry, product: productFor(settingsFor(session)), transaction, quantity, reason, submittedAt: this.now() }
    if (session.mode === 'paper') {
      if (!mark) { this.note(`${side} paper exit is waiting for a verified market price.`); return }
      applyFill(session, intent, { orderId: `PAPER-${intent.id}`, quantity, average: mark.price, status: 'COMPLETE' }, this.now())
      if (buy) leg.pendingBreakout = null
      if (buy || !leg.position || reason === 'TARGET_1' && leg.position.target1Remaining === 0 && leg.exitReason === 'TARGET_1') leg.exitReason = session.claimTriggered ?? null
      this.audit(intent, { orderId: `PAPER-${intent.id}`, status: 'simulated', filled: quantity, average: mark.price, detail: 'Simulated fill from a fresh market price. No broker order or cash debit.' })
      this.note(`${side} ${intent.transaction}: ${quantity} units at ₹${mark.price.toFixed(2)} · ${reason}`); return
    }
    if (buy) leg.pendingBreakout = null
    session.pending = intent; this.audit(intent, { status: 'submitting', detail: 'Intent saved before submission. Waiting for a broker acknowledgement.' })
    try {
      intent.orderId = await this.broker.place(intent); this.audit(intent, { status: 'acknowledged', detail: 'Broker order ID received. Acknowledgement is not a fill.' })
    } catch (error) {
      if (error instanceof BrokerError && error.definitive) {
        session.pending = null; this.backoff[side] = this.now() + 3000
        this.audit(intent, { status: 'rejected', filled: 0, average: 0, detail: rejectionSummary(error.message) })
        this.note(`${side} order rejected: ${error.message}`, 'error'); return
      }
      this.audit(intent, { status: 'unknown', detail: 'Submission outcome unknown. Do not assume rejected or filled. No automatic resend.' })
      session.status = 'blocked'; this.note('Order submission outcome is unknown. Reconciling by its saved tag; it will never be resent automatically.', 'error')
      await this.resolvePending()
      return
    }
    await this.resolvePending()
  }
  private async resolvePending(): Promise<void> {
    const session = this.session!, intent = session.pending
    if (!intent) return
    const contract = session.legs[intent.side]?.contract
    const expected = { ...intent, instrumentToken: intent.instrumentToken ?? contract?.token, expiry: intent.expiry ?? contract?.expiry }
    this.lastPendingAttempt = this.now()
    if (!intent.orderId) {
      intent.orderId = (await this.broker.findOrder(expected)) ?? undefined; this.save()
      if (!intent.orderId) { session.status = 'blocked'; this.note('The broker has not identified the submitted order. Verify its status in mStock before trading again.', 'error'); return }
      this.audit(intent, { status: 'acknowledged', detail: 'Order ID recovered by its exact saved tag and contract identity.' })
    }
    const fill = await this.broker.order({ ...expected, orderId: intent.orderId })
    if (fill) {
      const targetLeg = session.legs[intent.side]
      const preQuantity = targetLeg?.position?.quantity ?? 0
      applyFill(session, intent, fill, this.now())
      if (targetLeg) {
        const postQuantity = targetLeg.position?.quantity ?? 0
        if (fill.quantity > 0) this.recentFills[intent.side] = { at: this.now(), preQuantity, postQuantity }
        if (intent.reason === 'BREAKOUT' || !targetLeg.position || intent.reason === 'TARGET_1' && targetLeg.position.target1Remaining === 0 && targetLeg.exitReason === 'TARGET_1') {
          targetLeg.exitReason = session.claimTriggered && targetLeg.position ? session.claimTriggered : null
        }
      }
      this.audit(intent, { status: fill.quantity === intent.quantity ? 'filled' : fill.quantity > 0 ? 'partial-terminal' : String(fill.status).toUpperCase() === 'REJECTED' ? 'rejected' : 'cancelled',
        filled: fill.quantity, average: fill.average, detail: fill.rejectionReason ?? `Broker confirmed terminal status ${fill.status}.` })
      this.backoff[intent.side] = this.now() + (fill.quantity ? 0 : 3000)
      if (session.status === 'blocked') session.status = this.stopRequested ? 'stopping' : 'running'
      this.note(fill.quantity ? `${intent.side} ${intent.transaction} confirmed: ${fill.quantity} units at ₹${fill.average.toFixed(2)} · ${intent.reason}`
        : `${intent.side} order ended ${fill.status}; no fill recorded.${fill.rejectionReason ? ` ${fill.rejectionReason}` : ''}`, fill.quantity ? 'info' : 'error')
    } else if (this.now() - intent.submittedAt >= 12_000 && !intent.cancelRequested) {
      // Save BEFORE cancellation as well; reconcile completion after a timeout.
      intent.cancelRequested = true; this.save()
      this.audit(intent, { status: 'cancel-requested', detail: 'Cancellation requested; terminal broker status is still required.' })
      await this.broker.cancel(intent.orderId)
      this.note('Pending order cancellation requested. Waiting for a terminal broker status.')
    }
  }
  private recordIntervention(action: NonNullable<TradingSession['manualInterventions']>[number]['action'], detail: string, side?: Side) {
    if (!this.session) return
    this.session.manualInterventions ??= []
    this.session.manualInterventions.push({ id: randomUUID(), at: this.now(), action, side, detail })
    this.session.manualInterventions = this.session.manualInterventions.slice(-100)
    this.save()
  }
  async manualAction(input: {
    action: 'exit_leg' | 'switch_side' | 'force_entry' | 'override_levels'
    side?: Side
    direction?: 'buy' | 'sell'
    target1?: number | null
    target2?: number | null
    stopLoss?: number | null
    confirmLive?: boolean
  }): Promise<{ ok: true; detail: string }> {
    return this.exclusive(async () => {
      const session = this.session
      if (!session) throw new Error('Start or restore a session before using manual controls.')
      if (session.mode === 'live' && input.action !== 'override_levels') {
        if (input.confirmLive !== true) throw new Error('Confirm live order before running a manual broker action.')
      }
      const side = input.side
      if (side !== 'CE' && side !== 'PE') throw new Error('Choose CALL (CE) or PUT (PE).')
      const leg = session.legs[side]
      if (!leg) throw new Error(`${side} leg is not initialized yet. Wait for the 09:20 reference lock.`)
      if (input.action === 'override_levels') {
        const clean = (v: number | null | undefined, label: string) => {
          if (v === undefined || v === null) return null
          if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 100000) throw new Error(`${label} must be a positive price or empty to clear.`)
          return Math.round((v + Number.EPSILON) * 100) / 100
        }
        const target1 = clean(input.target1, 'Target 1')
        const target2 = clean(input.target2, 'Target 2')
        const stopLoss = clean(input.stopLoss, 'Stop loss')
        leg.manualOverride = target1 == null && target2 == null && stopLoss == null ? null : { target1, target2, stopLoss, updatedAt: this.now() }
        const detail = leg.manualOverride
          ? `Manual levels set on ${side}: T1 ${target1 ?? 'default'}, T2 ${target2 ?? 'default'}, SL ${stopLoss ?? 'default'}.`
          : `Manual overrides cleared on ${side}; returned to configured rules.`
        this.recordIntervention('override_levels', detail, side)
        this.note(detail)
        return { ok: true, detail }
      }
      if (session.pending) throw new Error('Wait for the pending order to finish before manual intervention.')
      if (input.action === 'exit_leg') {
        if (!leg.position) throw new Error(`No open ${side} position to exit.`)
        leg.exitReason = 'MANUAL_EXIT'
        await this.submit(side, 'MANUAL_EXIT')
        const detail = leg.position ? `Manual exit requested for ${side} (awaiting confirmation/price).` : `Manually exited ${side}.`
        this.recordIntervention('exit_leg', detail, side)
        return { ok: true, detail }
      }
      if (input.action === 'force_entry') {
        if (leg.position) throw new Error(`${side} already has an open position.`)
        if (this.now() >= istTime(session.date, effectiveCutoff(settingsFor(session)))) throw new Error('Cannot enter after daily cutoff time.')
        if (session.claimTriggered) throw new Error('P&L Claim closed today’s session.')
        const dir: 'buy' | 'sell' = input.direction === 'sell' ? 'sell' : 'buy'
        if (session.status !== 'running' && session.status !== 'stopped') throw new Error('Session must be running or stopped flat before manual entry.')
        const prevStatus = session.status
        const prevStop = this.stopRequested
        this.stopRequested = false
        session.status = 'running'
        await this.submit(side, 'MANUAL_ENTRY', dir)
        if (!leg.position && !session.pending) {
          this.stopRequested = prevStop
          session.status = prevStatus
          throw new Error(`${side} manual entry is waiting for a fresh market price. Retry once quotes arrive.`)
        }
        const detail = `Manual ${dir.toUpperCase()} entry submitted on ${side}.`
        this.recordIntervention('force_entry', detail, side)
        return { ok: true, detail }
      }
      // switch_side: close `side`, then open opposite side.
      const opposite: Side = side === 'CE' ? 'PE' : 'CE'
      const oppositeLeg = session.legs[opposite]
      if (!oppositeLeg) throw new Error(`${opposite} leg is unavailable to switch into.`)
      if (leg.position) {
        leg.exitReason = 'MANUAL_SWITCH'
        await this.submit(side, 'MANUAL_SWITCH')
        if (session.pending || leg.position) {
          const detail = `Manual switch paused after requesting exit on ${side}; confirm flat before entering ${opposite}.`
          this.recordIntervention('switch_side', detail, side)
          return { ok: true, detail }
        }
      }
      if (oppositeLeg.position) throw new Error(`${opposite} already has an open position.`)
      if (session.claimTriggered) throw new Error('P&L Claim closed today’s session.')
      if (this.now() >= istTime(session.date, effectiveCutoff(settingsFor(session)))) throw new Error(`Closed ${side}, but cannot enter ${opposite} after cutoff.`)
      await this.submit(opposite, 'MANUAL_ENTRY', input.direction === 'sell' ? 'sell' : 'buy')
      const detail = oppositeLeg.position
        ? `Manually switched from ${side} to ${opposite}.`
        : `Closed ${side}; ${opposite} entry waiting for fresh market price.`
      this.recordIntervention('switch_side', detail, opposite)
      return { ok: true, detail }
    })
  }
  async updateCurrentProtection(input: {
    pnlGuardEnabled?: boolean
    profitClaimInr?: number
    lossClaimInr?: number
    stopLossPoints?: number
    squareOffEnabled?: boolean
    strategy?: StrategyDirection
  }): Promise<StrategySettings> {
    let triggered = false
    const saved = await this.exclusive(async () => {
      const targetDir: StrategyDirection = this.session
        ? directionOf(this.session.settings)
        : (input.strategy === 'sell' ? 'sell' : 'buy')
      const savedBase = this.strategySettings(targetDir)
      const sessionBase = this.session ? settingsFor(this.session) : savedBase
      const patch = {
        ...(input.pnlGuardEnabled !== undefined ? { pnlGuardEnabled: input.pnlGuardEnabled } : {}),
        ...(input.profitClaimInr !== undefined ? { profitClaimInr: input.profitClaimInr } : {}),
        ...(input.lossClaimInr !== undefined ? { lossClaimInr: input.lossClaimInr } : {}),
        ...(input.stopLossPoints !== undefined ? { stopLossPoints: input.stopLossPoints } : {}),
        ...(input.squareOffEnabled !== undefined ? { squareOffEnabled: input.squareOffEnabled } : {}),
      }
      const mergedProfile = validateSettings({ ...savedBase, ...patch })
      if (this.session) {
        const mergedSession = validateSettings({ ...sessionBase, ...patch })
        this.session.settings = {
          ...sessionBase,
          pnlGuardEnabled: mergedSession.pnlGuardEnabled ?? false,
          profitClaimInr: mergedSession.profitClaimInr ?? 0,
          lossClaimInr: mergedSession.lossClaimInr ?? 0,
          stopLossPoints: mergedSession.stopLossPoints ?? 0,
          squareOffEnabled: isSquareOffEnabled(mergedSession),
        }
        this.session.claimWarning = null
        this.recordIntervention('update_protection', `Protection updated for active session: P&L Claim ${mergedSession.pnlGuardEnabled ? 'ON' : 'OFF'} (+₹${mergedSession.profitClaimInr ?? 0} / −₹${mergedSession.lossClaimInr ?? 0}), SL ${mergedSession.stopLossPoints ?? 0} pts, Square-off ${isSquareOffEnabled(mergedSession) ? `ON (${mergedSession.cutoff})` : 'OFF'}.`)
        this.note('Today’s protection & P&L Claim settings updated without altering references or trade history.')
        if (this.session.status === 'running' || (this.session.status === 'blocked' && hasExposure(this.session))) {
          if (this.checkPnlClaim(this.session)) triggered = true
        }
      }
      const key = directionOf(mergedProfile) === 'sell' ? 'strategy:settings:sell' : 'strategy:settings'
      this.store.put?.(key, mergedProfile)
      if (directionOf(mergedProfile) === 'sell') this.sellPreferences = mergedProfile
      else this.preferences = mergedProfile
      this.onChange()
      return structuredClone(mergedProfile)
    })
    if (triggered) {
      if (this.session?.mode === 'paper') await this.pump()
      else queueMicrotask(() => void this.pump())
    }
    return saved
  }
  private checkPnlClaim(session: TradingSession | null): 'PROFIT_CLAIM' | 'LOSS_CLAIM' | null {
    if (!session) return null
    if (session.claimTriggered) return session.claimTriggered
    const settings = settingsFor(session)
    const limits = pnlClaimLimits(settings)
    if (!limits.enabled) {
      if (session.claimWarning) { session.claimWarning = null; this.save() }
      return null
    }
    const diag = sessionTotalPnlDiagnostic(session, this.marks, this.now(), 5000)
    if (diag.total == null) {
      const warning = diag.reason === 'unverified'
        ? 'P&L Claim paused: broker position quantities need verification.'
        : `P&L Claim waiting for fresh ${diag.staleSides.join(' + ')} market price.`
      if (session.claimWarning !== warning) { session.claimWarning = warning; this.save() }
      return null
    }
    if (session.claimWarning) session.claimWarning = null
    const fees = Math.round(((settings.feePerOrderEstimate ?? 0) * session.trades.filter(t => t.mode === session.mode).length + Number.EPSILON) * 100) / 100
    const total = Math.round((diag.total - fees + Number.EPSILON) * 100) / 100
    const hit: 'PROFIT_CLAIM' | 'LOSS_CLAIM' | null =
      limits.profitClaimInr > 0 && total >= limits.profitClaimInr
        ? 'PROFIT_CLAIM'
        : limits.lossClaimInr > 0 && total <= -limits.lossClaimInr
          ? 'LOSS_CLAIM'
          : null
    if (!hit) return null
    session.claimTriggered = hit
    session.claimPnl = total
    session.claimAt = this.now()
    for (const side of SIDES) {
      const leg = session.legs[side]
      if (!leg) continue
      leg.pendingBreakout = null
      leg.pendingDirection = null
      if (leg.position) leg.exitReason = hit
    }
    this.save()
    return hit
  }
  private finishStopped(session: TradingSession): void {
    session.status = 'stopped'
    if (session.claimTriggered) {
      const label = session.claimTriggered === 'PROFIT_CLAIM' ? 'Profit Claim' : 'Loss Claim'
      const amount = session.claimPnl != null ? ` (₹${session.claimPnl.toFixed(2)})` : ''
      this.note(`${label} reached${amount}. All positions closed and strategy stopped.`)
    } else {
      this.note('Session stopped. Both strategy legs are flat.')
    }
  }
  async pump(): Promise<void> {
    if (this.suspended) return
    if (this.auth && this.auth.expires <= this.now()) this.auth = null
    if (!this.verified && this.connection.phase === 'retrying' && !this.auth && !this.busy && this.now() >= (this.connection.nextRetryAt ?? Infinity)) { await this.restore(); return }
    if (this.broker.credentials && this.broker.credentials.expiresAt <= this.now() && this.verified) { this.verified = false; this.feed.close(); this.notifyConnectionChange(); this.onChange() }
    if (this.pumpTask) {
      if (this.stopRequested) this.repumpPending = true
      return this.pumpTask
    }
    if (this.busy || !this.session || !active(this.session) && !hasExposure(this.session) || this.now() < this.retryAt) {
      if (this.busy && this.stopRequested) this.repumpPending = true
      return
    }
    this.pumpTask = this.exclusive(async () => {
      const session = this.session
      if (!session) return
      try {
        if (!this.connected()) throw new Error('Broker session unavailable. Reconnect the same account to continue monitoring.')
        const now = this.now()
        const isPreviousDay = istDate(now) !== session.date
        if (isPreviousDay && hasExposure(session)) {
          this.note('Previous trading day position detected — executing automatic next-day square-off cleanup (no carry-forward).', 'error')
        }
        const sessionSettings = settingsFor(session)
        if (isPreviousDay || (isSquareOffEnabled(sessionSettings) && now >= istTime(session.date, sessionSettings.cutoff)) || this.stopRequested || session.claimTriggered) session.status = 'stopping'
        if (session.pending) {
          if (now - this.lastPendingAttempt >= 250) await this.resolvePending()
          return
        }
        if (session.status === 'running' && this.checkPnlClaim(session)) {
          session.status = 'stopping'
          this.stopRequested = true
        }
        if (session.status === 'stopping') {
          this.refreshQuotes()
          for (const side of SIDES) if (session.legs[side]?.position) {
            await this.submit(side, session.claimTriggered ?? (isPreviousDay ? 'SESSION_END' : this.stopRequested ? 'MANUAL_STOP' : 'SESSION_END'))
            if (session.pending) return
          }
          if (!hasExposure(session)) this.finishStopped(session)
          return
        }
        if (session.status === 'armed' && now >= istTime(session.date, RULES.referenceEnd)) {
          if (!session.legs.CE || !session.legs.PE) {
            try { await this.prepare(); this.prepareEmptyAttempts = 0 }
            catch (error) {
              const message = error instanceof Error ? error.message : 'Reference candles are delayed. Retrying.'
              if (/no candle array|opening candle is unavailable/i.test(message)) {
                this.prepareEmptyAttempts++
                if (this.prepareEmptyAttempts >= 6) {
                  this.prepareEmptyAttempts = 0
                  session.status = 'stopped'
                  this.note('No official 09:15–09:20 candle available after 6 attempts (possible NSE market holiday). Session stopped; restart if market is open.')
                  return
                }
              }
              session.status = 'armed'; this.retryAt = this.now() + 5000
              this.note(message, 'error')
            }
          }
          else { session.status = 'running'; this.subscribe(); this.note('Monitoring resumed with the locked reference candles.') }
          return
        }
        if (session.status === 'blocked' && hasExposure(session)) {
          session.status = 'stopping'; this.stopRequested = true; return
        }
        if (session.status !== 'running') return
        this.refreshQuotes()
        if (now - this.lastPositionCheck >= 15_000) await this.checkPositions()
        if (this.checkPnlClaim(session)) {
          session.status = 'stopping'; this.stopRequested = true
          for (const side of SIDES) if (session.legs[side]?.position) {
            await this.submit(side, session.claimTriggered!)
            if (session.pending) return
          }
          if (!hasExposure(session)) this.finishStopped(session)
          return
        }
        // Targets act on fresh prices (option premium or NIFTY spot for nifty_points rules). Never infer an executable fill from a past candle high.
        const spotPrice = this.freshSpot()?.price ?? null
        const spotRefClose = session.spotReference?.close ?? null
        for (const side of SIDES) {
          const leg = session.legs[side]!, mark = this.fresh(side)
          const priceReason = mark
            ? priceExitSignal(leg, mark.price, sessionSettings, this.now(), spotPrice, spotRefClose)
            : (this.usesNiftyTarget(session) && spotPrice != null ? targetSignal(leg, 0, sessionSettings, this.now(), spotPrice, spotRefClose) : null)
          const reason = session.claimTriggered && leg.position ? session.claimTriggered : priceReason === 'STOP_LOSS' && (!leg.exitReason || ['TARGET_1', 'TARGET_2'].includes(leg.exitReason)) ? priceReason : leg.exitReason || priceReason
          if (reason) {
            leg.exitReason = reason; this.save(); await this.submit(side, reason)
            if (session.pending) return
            if (leg.position && reason === 'TARGET_1' && leg.position.target1Remaining === 0 && leg.exitReason === reason) leg.exitReason = null
            if (this.checkPnlClaim(session)) {
              session.status = 'stopping'; this.stopRequested = true
              for (const s of SIDES) if (session.legs[s]?.position) {
                await this.submit(s, session.claimTriggered!)
                if (session.pending) return
              }
              if (!hasExposure(session)) this.finishStopped(session)
              return
            }
          }
          if (!leg.position && leg.pendingBreakout) {
            if (this.now() - leg.pendingBreakout.candle.end > 90_000) {
              leg.pendingBreakout = null
              leg.pendingDirection = null
              this.note(`${side} entry skipped: the signal expired before a fresh-price entry could be submitted. Waiting for a new candle reset.`)
            } else if (this.fresh(side) && !session.pending && this.now() >= (this.backoff[side] ?? 0)) {
              await this.submit(side, 'BREAKOUT')
              if (session.pending) return
            }
          }
        }
        this.evaluateCandles()
      } catch (error) {
        const isTransient = error instanceof PositionReadError
          || error instanceof BrokerError && !error.definitive && !error.authentication
          || error instanceof Error && /timeout|timed out|ECONNRESET|ENOTFOUND|fetch failed|network/i.test(error.message)
        if (isTransient) {
          if (!(error instanceof PositionReadError)) this.retryBrokerCheck()
          this.retryAt = this.now() + 5000
          this.note(error instanceof Error ? `${error.message} Retrying automatically.` : 'Temporary broker disconnect. Retrying automatically.', 'error')
        } else {
          session.status = 'blocked'
          this.retryAt = this.now() + 5000
          this.note(error instanceof Error ? error.message : 'The broker operation failed. Reconcile before continuing.', 'error')
        }
      } finally { this.save(); this.pumpTask = null }
    })
    return this.pumpTask
  }
  private refreshQuotes(): void {
    const session = this.session
    if (this.usesNiftyTarget(session) && !this.freshSpot() && !this.spotQuotesInFlight && this.broker.spotQuote) {
      this.spotQuotesInFlight = true
      void Promise.resolve().then(() => this.broker.spotQuote!()).then(mark => {
        if (mark && this.session === session) this.feed.onMark(mark)
      }).catch(() => { /* keep retrying cleanly on next cycle */ }).finally(() => {
        this.spotQuotesInFlight = false
      })
    }
    if (this.quotesInFlight || this.now() - this.lastQuotes < 1000) return
    const sides = SIDES.filter(side => session?.legs[side] && !this.fresh(side))
    if (!sides.length) return
    this.lastQuotes = this.now(); this.quotesInFlight = true
    // Official REST snapshots also cover flat legs during a WebSocket outage.
    // Keep this read outside the order queue so Stop remains responsive.
    void this.loadQuotes(sides).finally(() => { this.quotesInFlight = false })
  }
  private async loadQuotes(sides: Side[]): Promise<void> {
    const session = this.session
    if (!session) return
    const missing = sides.filter(side => session.legs[side] && !this.quoteTasks.has(side))
    if (missing.length) {
      const contracts = missing.map(side => session.legs[side]!.contract)
      const task = Promise.resolve().then(() => this.broker.quotes(contracts)).then(marks => {
        if (this.session !== session) return
        for (const mark of marks) if (contracts.some(contract => contract.token === mark.token)) this.feed.onMark(mark)
        for (const side of missing) {
          if (this.fresh(side)) delete this.quoteIssues[side]
          else this.quoteIssues[side] = 'mStock returned no fresh valid price for this contract'
        }
      }).catch(error => {
        if (this.session !== session) return
        // Describe the cause without exposing raw broker text or account details.
        const issue = error instanceof BrokerError
          ? error.authentication ? 'mStock market-data authentication failed; reconnect the broker'
            : error.httpStatus === 429 ? 'mStock market-data rate limit reached'
            : error.httpStatus === 400 ? 'mStock rejected the option quote parameters'
            : 'mStock market-data request failed'
          : 'mStock market-data request timed out or could not connect'
        for (const side of missing) this.quoteIssues[side] = issue
      }).finally(() => {
        for (const side of missing) if (this.quoteTasks.get(side) === task) this.quoteTasks.delete(side)
      })
      for (const side of missing) this.quoteTasks.set(side, task)
    }
    await Promise.all(sides.map(side => this.quoteTasks.get(side)))
  }
  private evaluateCandles(): void {
    const session = this.session!, now = this.now(), boundary = completedBoundary(now)
    if (this.historyInFlight || now - boundary < 2000 || now - this.lastHistoryAttempt < 1000) return
    if (SIDES.every(side => session.legs[side]!.lastCandleEnd >= boundary)) return
    this.lastHistoryAttempt = now; this.historyInFlight = true
    // Historical downloads run outside the order queue. A slow chart endpoint
    // must never delay targets, Stop, or the exchange-time square-off.
    const read = async () => {
      const fetched: Array<{ side: Side; bars: Candle[] }> = []
      for (const side of SIDES) {
        const leg = session.legs[side]!
        if (leg.lastCandleEnd >= boundary) continue
        let bars: Candle[]
        try { bars = await this.broker.history(leg.contract.token, 'NFO', session.date, this.now(), false, true) }
        catch {
          if (this.session === session && session.status === 'running') this.note(`${side} candle history is delayed. Retrying; protective exits remain monitored.`, 'error')
          continue
        }
        const refBar = aggregateReference(bars, session.date)
        if (refBar && (Math.abs(refBar.open - leg.reference.open) > 0.05 || Math.abs(refBar.high - leg.reference.high) > 0.05 || Math.abs(refBar.low - leg.reference.low) > 0.05 || Math.abs(refBar.close - leg.reference.close) > 0.05)) {
          if (this.session === session && session.status === 'running') this.note(`${side} candle history timestamp alignment mismatch detected. Retrying; protective exits remain monitored.`, 'error')
          continue
        }
        fetched.push({ side, bars })
      }
      if (!fetched.length) return
      await this.exclusive(async () => {
        if (this.session !== session || session.status !== 'running' || session.pending || this.stopRequested || session.claimTriggered
          || this.now() >= istTime(session.date, effectiveCutoff(settingsFor(session)))) return
        const sessionSettings = settingsFor(session)
        const actions: Array<{ side: Side; signal: 'BREAKOUT' | 'LOWER_CLOSE' | 'UPPER_CLOSE' }> = []
        for (const { side, bars } of fetched) {
          const leg = session.legs[side]!
          if (leg.lastCandleEnd >= boundary) continue
          const unseen = bars.filter(c => c.end <= boundary && c.end > leg.lastCandleEnd).sort((a, b) => a.end - b.end)
          if (!leg.position && (leg.entries > 0 || leg.firstSignalConsumed)) {
            if (leg.entries > 0) leg.lastExitAt ??= session.trades.findLast(trade => trade.side === side && (trade.transaction === 'SELL' || trade.transaction === 'BUY') && trade.reason !== 'BREAKOUT' && trade.reason !== 'MANUAL_ENTRY')?.at ?? this.now()
            for (const bar of unseen) {
              observeReentry(leg, bar, this.now(), sessionSettings)
              if (bar !== unseen.at(-1) && validCandle(bar) && isBeyondEntry(bar.close, leg, sessionSettings)) leg.reentryReady = false
            }
          }
          // A delayed history response may contain several closes. Preserve the
          // first protective exit even if a later candle recovered above lower.
          // Flat legs still consider only the latest close, never replay entries.
          const candle = (leg.position ? unseen.find(c => ['LOWER_CLOSE', 'UPPER_CLOSE'].includes(candleSignal(leg, c, this.now(), session.date, sessionSettings) ?? '')) : null) ?? unseen.at(-1)
          if (!candle) continue
          const signal = candleSignal(leg, candle, this.now(), session.date, sessionSettings)
          if (!leg.position && validCandle(candle) && isBeyondEntry(candle.close, leg, sessionSettings, true)) {
            leg.firstSignalConsumed = true; leg.reentryReady = false
            if (signal === 'BREAKOUT' && this.now() - candle.end <= 90_000) {
              leg.pendingBreakout = { candle, evaluatedAt: this.now() }
            }
          }
          leg.lastDecision = {
            candle, evaluatedAt: this.now(), signal,
            explanation: signal === 'BREAKOUT'
              ? leg.entries > 0
                ? directionOf(sessionSettings) === 'sell'
                  ? 'A post-exit close above the fixed lower breakout was followed by a later close below it.'
                  : 'A post-exit close below the fixed breakout level was followed by a later close above it.'
                : 'Completed close reached the breakout level while flat.'
              : signal === 'UPPER_CLOSE'
                ? 'Completed close rose above the upper exit while short.'
                : signal === 'LOWER_CLOSE'
                  ? 'Completed close fell below the lower exit while holding units.'
                  : leg.position
                    ? 'No completed-candle protective exit. Fresh-price targets remain monitored.'
                    : !sessionSettings.enabledSides.includes(side)
                      ? 'Leg disabled in this session settings.'
                      : sessionSettings.maxEntriesPerLeg && leg.entries >= sessionSettings.maxEntriesPerLeg
                        ? 'Configured entry limit reached.'
                        : (leg.entries > 0 || leg.firstSignalConsumed) && !leg.reentryReady
                          ? directionOf(sessionSettings) === 'sell'
                            ? 'Fresh-cross gate locked: waiting for a completed close above the original lower breakout, then a later close below it.'
                            : 'Fresh-cross gate locked: waiting for a completed close below the original breakout level, then a later close above it.'
                          : this.now() - candle.end > 90_000
                            ? 'Candle too old for a new entry.'
                            : 'Completed close did not meet the entry rule.',
          }
          session.decisionAudit ??= []
          session.decisionAudit.push({ side, ...leg.lastDecision })
          leg.lastCandleEnd = candle.end
          if (signal === 'LOWER_CLOSE' || signal === 'UPPER_CLOSE') leg.exitReason = signal
          if (signal) actions.push({ side, signal })
        }
        this.save()
        // Process exits first, then entries; each leg's decision is already saved
        // so one live pending acknowledgement never starves the other leg's signal.
        actions.sort((a, b) => Number(a.signal === 'BREAKOUT') - Number(b.signal === 'BREAKOUT'))
        for (const { side, signal } of actions) {
          if (session.pending || this.stopRequested || session.claimTriggered || session !== this.session || session.status !== 'running'
            || this.now() >= istTime(session.date, effectiveCutoff(sessionSettings))) break
          await this.submit(side, signal)
        }
      })
    }
    void read().catch(error => {
      if (this.session === session) {
        if (!(error instanceof PositionReadError)) session.status = 'blocked'
        this.retryAt = this.now() + 5000
        this.note(error instanceof Error ? error.message : 'Candle execution needs reconciliation.', 'error')
      }
    }).finally(() => { this.historyInFlight = false })
  }
}
