import { directionOf } from '../shared/strategy.ts'
import type { StrategyDirection } from '../shared/strategy.ts'
import type { AppState, Mark, Mode, TradingSession } from '../shared/model.ts'
import { INDEX_TOKEN, type TradingBroker, type MStock } from './broker.ts'
import type { MarketFeed } from './feed.ts'
import type { Store } from './store.ts'
import type { StrategySettings } from '../shared/settings.ts'
import { Controller, hasExposure } from './controller.ts'

export const DIRECTIONS: StrategyDirection[] = ['buy', 'sell']
export const FEED_STALE_MS = 30_000
const isRunningStatus = (s: TradingSession | null) => !!s && ['armed', 'preparing', 'running', 'stopping'].includes(s.status)

type FeedLike = Pick<MarketFeed, 'status' | 'lastTickAt' | 'connect' | 'close' | 'onMark' | 'onChange'> & Partial<Pick<MarketFeed, 'setAgent'>>
type StoreLike = Pick<Store, 'session' | 'loadSession' | 'saveSession' | 'broker' | 'saveBroker'> & Partial<Pick<Store, 'get' | 'put' | 'persist' | 'loadSessionSlot'>>

function parseDirection(value: unknown): StrategyDirection | null {
  return value === 'buy' || value === 'sell' ? value : null
}

/**
 * Multi-engine coordinator for a single workspace/broker account.
 * - Paper mode: BUY and SELL run simultaneously with isolated sessions, P&L, logs, trades & order audits.
 * - Live mode: max ONE Live strategy active/exposed at a time to prevent broker-side position netting conflicts.
 * - Shares ONE broker connection and ONE MarketFeed WebSocket across both slots.
 */
export class MultiEngine {
  readonly slots: Record<StrategyDirection, Controller>
  private primaryDir: StrategyDirection = 'buy'
  private realFeed: FeedLike
  private subscribedKey = ''
  private closingRealFeed = false
  private lastFeedTickAt: number | null = null
  private lastFeedStatus: FeedLike['status'] = 'disconnected'
  private _onChange: () => void = () => {}
  private _onSessionSnapshot: (session: TradingSession) => void = () => {}

  constructor(
    public readonly broker: TradingBroker & Partial<Pick<MStock, 'login' | 'verify' | 'verifyAccount' | 'logout' | 'onAuthFailure' | 'setFetcher'>>,
    private readonly store: StoreLike,
    feed: FeedLike,
    private readonly now: () => number = Date.now,
  ) {
    this.realFeed = feed
    const slotFeeds = {} as Record<StrategyDirection, FeedLike>
    const slotListeners = new Map<StrategyDirection, (mark: Mark) => void>()

    const makeSlotRepo = (dir: StrategyDirection): StoreLike => ({
      session: () => {
        if (store.loadSessionSlot) return store.loadSessionSlot(dir)
        const s = store.get?.<TradingSession>(`session:slot:${dir}`)
        if (s) return s
        const legacy = store.session()
        if (!legacy || (legacy.settings as { direction?: string } | undefined)?.direction === 'both') return null
        return directionOf(legacy.settings) === dir ? legacy : null
      },
      loadSession: (account, date, mode, direction = dir) => store.loadSession(account, date, mode, direction),
      saveSession: value => {
        // Persist in slot + history + date key; only touch legacy `session` key via store.saveSession
        // when this slot is primary or nothing else is running.
        store.saveSession(value)
      },
      broker: () => store.broker(),
      saveBroker: value => store.saveBroker(value),
      get: store.get ? key => store.get!(key) : undefined,
      put: store.put ? (key, value) => store.put!(key, value) : undefined,
      persist: store.persist ? () => store.persist!() : undefined,
    })

    const syncSubscriptions = () => {
      const creds = this.broker.credentials
      if (!creds || this.closingRealFeed) return
      const tokens = new Set<string>([INDEX_TOKEN])
      for (const dir of DIRECTIONS) {
        const s = this.slots?.[dir]?.session
        if (!s) continue
        for (const side of ['CE', 'PE'] as const) {
          const token = s.legs[side]?.contract.token
          if (token) tokens.add(token)
        }
      }
      const key = `${creds.account}:${[...tokens].sort().join(',')}`
      if (key === this.subscribedKey && this.realFeed.status === 'connected') return
      this.subscribedKey = key
      this.realFeed.connect(creds, [...tokens])
    }

    const makeSlotFeed = (dir: StrategyDirection): FeedLike => {
      const proxy: FeedLike = {
        get status() { return feed.status },
        get lastTickAt() { return feed.lastTickAt },
        connect: () => { syncSubscriptions() },
        close: () => {
          // Individual slot stop never kills the shared WebSocket while other slots run.
          if (this.closingRealFeed) feed.close()
        },
        setAgent: agent => feed.setAgent?.(agent),
        set onMark(fn: (mark: Mark) => void) { slotListeners.set(dir, fn) },
        get onMark() { return slotListeners.get(dir) ?? (() => {}) },
        onChange: () => { this._onChange() },
      }
      slotFeeds[dir] = proxy
      return proxy
    }

    const originalOnAuthFailure = broker.onAuthFailure
    this.slots = {
      buy: new Controller(broker, makeSlotRepo('buy'), makeSlotFeed('buy'), now),
      sell: new Controller(broker, makeSlotRepo('sell'), makeSlotFeed('sell'), now),
    }

    // Fan-out auth failure to both controllers cleanly.
    broker.onAuthFailure = error => {
      this.closingRealFeed = true
      try { originalOnAuthFailure?.(error) } finally { this.closingRealFeed = false }
      const at = now()
      const rejected = { phase: 'rejected' as const, message: 'mStock rejected the saved session or API key. Sign in again.', checkedAt: at, nextRetryAt: null, disconnectedAt: at }
      for (const dir of DIRECTIONS) {
        this.slots[dir].syncConnectionState(false, rejected)
        const s = this.slots[dir].session
        if (s && (isRunningStatus(s) || hasExposure(s))) {
          s.brokerDisconnectedAt = at
          s.status = 'blocked'
        }
      }
      this._onChange()
    }

    // Fan-out incoming ticks & status changes to both controllers.
    feed.onMark = (mark: Mark) => {
      this.lastFeedTickAt = Math.max(this.lastFeedTickAt ?? 0, mark.receivedAt)
      for (const dir of DIRECTIONS) {
        try { slotListeners.get(dir)?.(mark) } catch { /* isolate slot errors */ }
      }
    }
    feed.onChange = () => {
      const currentStatus = feed.status
      // Automatically re-subscribe union of both slots' tokens whenever the shared feed reconnects.
      if (currentStatus === 'connected' && this.lastFeedStatus !== 'connected') {
        this.subscribedKey = ''
        syncSubscriptions()
      }
      this.lastFeedStatus = currentStatus
      this._onChange()
    }

    // Forward change, snapshot, and broker connection state across both slots so
    // TOTP/OTP verify, restore, reject, retry, expiry, and disconnect are always in sync.
    let syncingConnection = false
    for (const dir of DIRECTIONS) {
      this.slots[dir].onChange = () => this._onChange()
      this.slots[dir].onSessionSnapshot = session => this._onSessionSnapshot(session)
      this.slots[dir].isEntryFeedBlocked = () => this.isFeedStale()
      this.slots[dir].onConnectionChange = (verified, connection) => {
        if (syncingConnection) return
        syncingConnection = true
        try {
          for (const other of DIRECTIONS) {
            if (other !== dir) this.slots[other].syncConnectionState(verified, connection)
          }
        } finally {
          syncingConnection = false
        }
      }
    }

    // Default primaryDir to the most recently active/updated slot.
    const latest = DIRECTIONS
      .map(dir => ({ dir, session: this.slots[dir].session }))
      .filter(x => x.session != null)
      .sort((a, b) => Number(isRunningStatus(b.session)) - Number(isRunningStatus(a.session)) || (b.session!.date.localeCompare(a.session!.date)))[0]
    if (latest) this.primaryDir = latest.dir
  }

  get primary(): Controller {
    return this.slots[this.primaryDir]
  }

  set onChange(fn: () => void) {
    this._onChange = fn
  }
  get onChange() { return this._onChange }

  set onSessionSnapshot(fn: (session: TradingSession) => void) {
    this._onSessionSnapshot = fn
  }
  get onSessionSnapshot() { return this._onSessionSnapshot }

  set persistence(fn: AppState['persistence'] extends infer _ ? (() => AppState['persistence']) | undefined : never) {
    for (const dir of DIRECTIONS) this.slots[dir].persistence = fn
  }

  set authorizeBroker(fn: ((account: string, freshlyVerified?: boolean) => void) | undefined) {
    for (const dir of DIRECTIONS) this.slots[dir].authorizeBroker = fn
  }

  set execution(val: { kind: 'hosted-paper'; liveExecution: false; reason: string } | undefined) {
    for (const dir of DIRECTIONS) this.slots[dir].execution = val
  }

  sessionFor(direction?: StrategyDirection | null): TradingSession | null {
    return direction ? this.slots[direction].session : this.primary.session
  }

  allSessions(): TradingSession[] {
    return DIRECTIONS.map(dir => this.slots[dir].session).filter((s): s is TradingSession => s !== null)
  }

  activeSessions(): TradingSession[] {
    return this.allSessions().filter(s => isRunningStatus(s) || hasExposure(s))
  }

  anyLiveActive(except?: StrategyDirection): StrategyDirection | null {
    for (const dir of DIRECTIONS) {
      if (dir === except) continue
      const s = this.slots[dir].session
      if (s && s.mode === 'live' && (isRunningStatus(s) || hasExposure(s) || s.status === 'blocked')) return dir
    }
    return null
  }

  isFeedStale(at = this.now()): boolean {
    if (this.activeSessions().length === 0) return false
    const last = this.lastFeedTickAt ?? this.realFeed.lastTickAt
    if (this.realFeed.status !== 'connected' && last == null) return true
    if (last == null) return true
    return at - last > FEED_STALE_MS
  }

  async restore(): Promise<void> {
    await Promise.all(DIRECTIONS.map(dir => this.slots[dir].restore()))
    const summary: { strategy: StrategyDirection; status: string; hasExposure: boolean; date: string | null }[] = []
    for (const dir of DIRECTIONS) {
      const s = this.slots[dir].session
      if (!s) continue
      const exposed = hasExposure(s)
      summary.push({ strategy: dir, status: s.status, hasExposure: exposed, date: s.date })
      if (exposed && this.slots[dir].connected()) {
        try { await this.slots[dir].reconcile() } catch { /* logged inside controller */ }
      }
    }
    if (summary.length) {
      console.log(JSON.stringify({ event: 'multi_engine_restore', slots: summary }))
    }
  }

  async pump(): Promise<void> {
    await Promise.allSettled(DIRECTIONS.map(dir => this.slots[dir].pump()))
  }

  async start(mode: Mode, direction: StrategyDirection = 'buy'): Promise<void> {
    if (direction !== 'buy' && direction !== 'sell') throw new Error('Choose the Buy or Sell strategy.')
    if (mode === 'live') {
      const conflict = this.anyLiveActive(direction)
      if (conflict) {
        throw new Error(`Live ${conflict.toUpperCase()} is already active. Stop it before starting another Live strategy, or run additional strategies in Paper mode.`)
      }
    }
    this.primaryDir = direction
    await this.slots[direction].start(mode, direction)
  }

  async stop(direction?: StrategyDirection | 'all'): Promise<void> {
    if (direction === 'all') {
      const targets = DIRECTIONS.filter(dir => {
        const s = this.slots[dir].session
        return s && (isRunningStatus(s) || hasExposure(s))
      })
      if (!targets.length) throw new Error('There is no active strategy session to stop.')
      await Promise.all(targets.map(dir => this.slots[dir].stop()))
      return
    }
    const dir = parseDirection(direction) ?? this.primaryDir
    await this.slots[dir].stop()
  }

  async reconcile(direction?: StrategyDirection): Promise<void> {
    const dir = parseDirection(direction) ?? this.primaryDir
    await this.slots[dir].reconcile()
  }

  async manualAction(input: Parameters<Controller['manualAction']>[0] & { strategy?: unknown }, direction?: StrategyDirection) {
    const dir = parseDirection(direction ?? input.strategy) ?? this.primaryDir
    return this.slots[dir].manualAction(input)
  }

  syncSettingsFromStore(): void {
    for (const dir of DIRECTIONS) this.slots[dir].reloadStrategySettings()
  }

  strategySettings(direction: StrategyDirection = 'buy'): StrategySettings {
    this.syncSettingsFromStore()
    return this.slots[direction].strategySettings(direction)
  }

  saveStrategySettings(input: unknown): StrategySettings {
    const rawDir = input && typeof input === 'object' ? (input as Record<string, unknown>).direction : undefined
    const dir = parseDirection(rawDir) ?? 'buy'
    const saved = this.slots[dir].saveStrategySettings(input)
    this.syncSettingsFromStore()
    this._onChange()
    return saved
  }

  async updateCurrentProtection(input: Parameters<Controller['updateCurrentProtection']>[0] & { strategy?: unknown }, direction?: StrategyDirection) {
    const dir = parseDirection(direction ?? input.strategy) ?? this.primaryDir
    const saved = await this.slots[dir].updateCurrentProtection(input)
    this.syncSettingsFromStore()
    this._onChange()
    return saved
  }

  async checkpointForRestart(): Promise<void> {
    for (const dir of DIRECTIONS) await this.slots[dir].checkpointForRestart()
  }

  resumeAfterAbortedRestart(): void {
    for (const dir of DIRECTIONS) this.slots[dir].resumeAfterAbortedRestart()
  }

  snapshot(csrf: string): AppState {
    const base = this.primary.snapshot(csrf)
    const mergedMarks: Record<string, Mark> = { ...base.marks }
    for (const dir of DIRECTIONS) {
      const snap = this.slots[dir].snapshot(csrf)
      for (const [token, mark] of Object.entries(snap.marks)) {
        if (!mergedMarks[token] || mark.receivedAt >= mergedMarks[token].receivedAt) mergedMarks[token] = mark
      }
    }
    return {
      ...base,
      marks: mergedMarks,
      busy: DIRECTIONS.some(dir => this.slots[dir].busy),
      feedStale: this.isFeedStale(),
      sessions: {
        buy: this.slots.buy.session,
        sell: this.slots.sell.session,
      },
    }
  }
}
