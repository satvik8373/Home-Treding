import type { Side } from './model.ts'

export type MarketRegime =
  | 'trending_up'
  | 'trending_down'
  | 'range_bound'
  | 'high_volatility'
  | 'awaiting_data'

export interface MemoryDayEntry {
  date: string
  updatedAt: number
  spotRefClose?: number | null
  spotDecisionClose?: number | null
  ceSymbol?: string | null
  peSymbol?: string | null
  ceRefClose?: number | null
  peRefClose?: number | null
  ceDecisionClose?: number | null
  peDecisionClose?: number | null
  ceDayLow?: number | null
  peDayLow?: number | null
  ceDayHigh?: number | null
  peDayHigh?: number | null
  selectedSide?: Side | null
  entryMode?: string
  morningCloseRule?: string
  regime: MarketRegime
  realizedPnl?: number | null
  tradesCount: number
  wins: number
  losses: number
  exitReasons: Record<string, number>
  notes?: string
}

export interface StrategyMemory {
  version: 1
  updatedAt: number
  days: MemoryDayEntry[]
}

export interface SuggestionItem {
  id: string
  severity: 'info' | 'warn' | 'action'
  category: 'entry' | 'target' | 'stoploss' | 'protection' | 'market' | 'workflow'
  title: string
  detail: string
  evidence?: string
}

export interface StrategyBreakdownStats {
  sessions: number
  closedCycles: number
  winRate: number | null
  profitFactor: number | null
  grossPnl: number | null
  targetExits: number
  stopLossExits: number
}

export interface InsightsReport {
  generatedAt: number
  memoryPath: string
  regime: MarketRegime
  regimeLabel: string
  regimeDetail: string
  stats: {
    sessionsAnalyzed: number
    closedCycles: number
    winRate: number | null
    profitFactor: number | null
    grossPnl: number | null
    stopLossExits: number
    lowerCloseExits: number
    target1Exits: number
    target2Exits: number
    manualExits: number
    cePnl: number
    pePnl: number
  }
  byStrategy?: Record<'buy' | 'sell' | 'both', StrategyBreakdownStats>
  dailySuggestions: SuggestionItem[]
  historySuggestions: SuggestionItem[]
  recentMemory: MemoryDayEntry[]
}
