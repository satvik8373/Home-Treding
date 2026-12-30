export interface KeyValueRepository {
  get<T>(key: string): T | null
  put(key: string, value: unknown): void
  keys(prefix: string): string[]
  persist?: () => Promise<void>
}

export class MemoryRepository implements KeyValueRepository {
  private values = new Map<string, unknown>()
  get<T>(key: string): T | null { return structuredClone((this.values.get(key) as T | undefined) ?? null) }
  put(key: string, value: unknown) { this.values.set(key, structuredClone(value)) }
  keys(prefix: string) { return [...this.values.keys()].filter(key => key.startsWith(prefix)) }
}
