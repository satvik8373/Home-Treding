import { readFileSync } from 'node:fs'
import { JWT } from 'google-auth-library'

export type ServerId = 'aws' | 'oracle'
export type AssignmentStatus = 'active' | 'disabled'

export interface ServerAssignment {
  workspace_id: string
  server_id: ServerId
  assigned_at: string
  status: AssignmentStatus
}

export interface RegistryStore {
  get(workspaceId: string): Promise<ServerAssignment | null>
  list(): Promise<ServerAssignment[]>
  createIfAbsent(assignment: ServerAssignment): Promise<{ created: boolean; assignment: ServerAssignment }>
}

const COLLECTION = 'n009ServerRegistry'
const validWorkspace = (id: string) => id === 'owner' || /^[a-f0-9]{64}$/.test(id)
const validServer = (id: unknown): id is ServerId => id === 'aws' || id === 'oracle'
const validStatus = (s: unknown): s is AssignmentStatus => s === 'active' || s === 'disabled'

type FirestoreDoc = {
  name?: string
  fields?: Record<string, { stringValue?: string }>
}

function parseAssignment(doc: FirestoreDoc | null, fallbackId?: string): ServerAssignment | null {
  if (!doc?.fields) return null
  const workspace_id = doc.fields.workspace_id?.stringValue ?? fallbackId ?? ''
  const server_id = doc.fields.server_id?.stringValue
  const assigned_at = doc.fields.assigned_at?.stringValue ?? ''
  const status = doc.fields.status?.stringValue ?? 'active'
  if (!validWorkspace(workspace_id) || !validServer(server_id) || !validStatus(status)) return null
  return { workspace_id, server_id, assigned_at, status }
}

/**
 * Race-safe user-to-server assignment.
 * - Existing assignments are NEVER auto-switched.
 * - New users are assigned to the enabled server with fewer active users.
 * - Concurrent first-time requests use createIfAbsent (Firestore exists:false precondition);
 *   the loser re-reads and returns the winner's assignment.
 */
export async function resolveServerAssignment(
  store: RegistryStore,
  workspaceId: string,
  availableServers: ServerId[],
  options: { allowAssign?: boolean; now?: () => number } = {},
): Promise<ServerAssignment | null> {
  if (!validWorkspace(workspaceId)) throw new Error('Invalid workspace id.')
  const existing = await store.get(workspaceId)
  if (existing) return existing
  if (options.allowAssign === false) return null
  if (!availableServers.length) throw new Error('No engine servers configured.')

  const all = await store.list()
  const counts = new Map<ServerId, number>()
  for (const id of availableServers) counts.set(id, 0)
  for (const row of all) {
    if (row.status === 'active' && counts.has(row.server_id)) {
      counts.set(row.server_id, (counts.get(row.server_id) ?? 0) + 1)
    }
  }
  let chosen = availableServers[0]
  let bestCount = counts.get(chosen) ?? 0
  for (const id of availableServers.slice(1)) {
    const count = counts.get(id) ?? 0
    if (count < bestCount) {
      chosen = id
      bestCount = count
    }
  }
  const candidate: ServerAssignment = {
    workspace_id: workspaceId,
    server_id: chosen,
    assigned_at: new Date((options.now ?? Date.now)()).toISOString(),
    status: 'active',
  }
  const result = await store.createIfAbsent(candidate)
  return result.assignment
}

/** Firestore REST v1 registry client (server OAuth/IAM only; never exposed to browsers). */
export class FirestoreServerRegistry implements RegistryStore {
  private root: string
  constructor(
    private project: string,
    private accessToken: () => Promise<string>,
    private fetcher: typeof fetch = fetch,
  ) {
    if (!/^[a-z][a-z0-9-]{4,62}$/.test(project)) throw new Error('Invalid Firestore project id.')
    this.root = `projects/${project}/databases/(default)/documents`
  }

  private docPath(workspaceId: string) {
    if (!validWorkspace(workspaceId)) throw new Error('Invalid workspace id.')
    return `${this.root}/${COLLECTION}/${workspaceId}`
  }

  private async request(path: string, method = 'GET', body?: object): Promise<Response> {
    const token = await this.accessToken()
    return this.fetcher(`https://firestore.googleapis.com/v1/${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  }

  async get(workspaceId: string): Promise<ServerAssignment | null> {
    const res = await this.request(this.docPath(workspaceId), 'GET')
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Registry read failed (HTTP ${res.status}).`)
    return parseAssignment(await res.json() as FirestoreDoc, workspaceId)
  }

  async list(): Promise<ServerAssignment[]> {
    const items: ServerAssignment[] = []
    let pageToken = ''
    do {
      const qs = pageToken ? `?pageSize=300&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=300'
      const res = await this.request(`${this.root}/${COLLECTION}${qs}`, 'GET')
      if (res.status === 404) return items
      if (!res.ok) throw new Error(`Registry list failed (HTTP ${res.status}).`)
      const data = await res.json() as { documents?: FirestoreDoc[]; nextPageToken?: string }
      for (const doc of data.documents ?? []) {
        const parsed = parseAssignment(doc)
        if (parsed) items.push(parsed)
      }
      pageToken = data.nextPageToken ?? ''
    } while (pageToken)
    return items
  }

  async createIfAbsent(assignment: ServerAssignment): Promise<{ created: boolean; assignment: ServerAssignment }> {
    const name = this.docPath(assignment.workspace_id)
    const writes = [{
      update: {
        name,
        fields: {
          workspace_id: { stringValue: assignment.workspace_id },
          server_id: { stringValue: assignment.server_id },
          assigned_at: { stringValue: assignment.assigned_at },
          status: { stringValue: assignment.status },
        },
      },
      currentDocument: { exists: false },
    }]
    const res = await this.request(`${this.root}:commit`, 'POST', { writes })
    if (res.ok) return { created: true, assignment }
    // Concurrent assignment won the race: re-read and return the canonical winner.
    if (res.status === 409 || res.status === 412 || res.status === 400) {
      const existing = await this.get(assignment.workspace_id)
      if (existing) return { created: false, assignment: existing }
    }
    throw new Error(`Registry write failed (HTTP ${res.status}).`)
  }
}

let cachedRegistry: { key: string; store: FirestoreServerRegistry } | null = null

export function createFirestoreRegistryFromEnv(env: NodeJS.ProcessEnv = process.env): RegistryStore | null {
  const project = env.N009_FIREBASE_PROJECT_ID ?? ''
  const rawJson = env.GOOGLE_APPLICATION_CREDENTIALS_JSON ?? ''
  const credFile = env.GOOGLE_APPLICATION_CREDENTIALS ?? ''
  if (!project || (!rawJson && !credFile)) return null

  const cacheKey = `${project}:${rawJson ? rawJson.length : credFile}`
  if (cachedRegistry && cachedRegistry.key === cacheKey) return cachedRegistry.store

  const parsedText = rawJson || readFileSync(credFile, 'utf8')
  const credentials = JSON.parse(parsedText) as { type?: string; project_id?: string; client_email?: string; private_key?: string }
  if (credentials.type !== 'service_account' || credentials.project_id !== project || !credentials.client_email || !credentials.private_key) {
    throw new Error('Invalid Firestore registry service account configuration.')
  }
  const auth = new JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/datastore'],
  })
  const store = new FirestoreServerRegistry(project, async () => {
    const token = await auth.getAccessToken()
    if (!token.token) throw new Error('Firestore authentication unavailable.')
    return token.token
  })
  cachedRegistry = { key: cacheKey, store }
  return store
}
