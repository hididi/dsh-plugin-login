/**
 * Wire-response observation for the /api bridge wall (option A).
 *
 * Under DSH ≥ 0.1.5-alpha.1 the native `connection` row owns the /api carrier
 * and the old per-user `createUserProxy` decorator (f2383ca, against the removed
 * `@deepseek-ai/dsh-host-apiproxy` `ApiProxy`) is gone with that package. This
 * module restores its two data-plane behaviors at the bridge wall, where the
 * waterfall listener sees the whole unary JSON exchange:
 *
 * - ownership attribution: a `session.create` / `session.fork` /
 *   `workspace.create` response carries the created id — record it into the
 *   ownership sidecar so the composed Remote guard recognizes the resource as
 *   the caller's own;
 * - list filtering: `session.list` / `session.search` / `workspace.list`
 *   responses are narrowed to the caller's owned sessions, exactly like the
 *   old proxy did (direct index entries + lineage closure; workspaces keep
 *   only owned `sessionIds` and drop out when none remain).
 *
 * All shapes are structural and verified before use: an unrecognized payload
 * passes through untouched (filtering must never corrupt a response), and the
 * hard boundary remains the wall's method allow-list — filtering is
 * defense-in-depth on top of it.
 */
import type { OwnershipIndex } from '../state/ownership.ts'

/** The slice of the live `typertGateway` the probe needs. */
export interface SessionListSource {
  invoke(request: { namespace: string; method: string; args: Record<string, unknown> }): Promise<unknown>
}

/** The session-header subset the wire session.list/search values carry. */
export interface WireSessionHeader {
  sessionId: string
  parentSessionId?: string
}

/** One session.list probe: the raw items, their id/lineage view, and whether the probe answered. */
export interface SessionListSnapshot {
  /** Raw wire items, in upstream order. Empty when the probe failed. */
  readonly records: ReadonlyArray<Record<string, unknown>>
  /** The id/lineage subset the ownership closure consumes. */
  readonly headers: readonly WireSessionHeader[]
  /** False when no gateway answered or its payload was unrecognized. */
  readonly complete: boolean
}

/**
 * Extract the raw session items from a full session.list value. Accepts the
 * bare controller value (`{ items: [...] }`) or a full `{ result: { ok, value } }`
 * envelope (some gateway rows return the RPC envelope). Returns undefined when
 * the shape does not match — callers treat that as "cannot enumerate".
 */
export function extractSessionRecords(value: unknown): Record<string, unknown>[] | undefined {
  const items = envelopeValue(value)
  if (items === undefined) return undefined
  const record = items as { items?: unknown }
  if (!Array.isArray(record.items)) return undefined
  const records: Record<string, unknown>[] = []
  for (const item of record.items) {
    if (typeof item !== 'object' || item === null) return undefined
    const sessionId = (item as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    records.push(item as Record<string, unknown>)
  }
  return records
}

/**
 * Extract the session headers from a full session.list value. Accepts the
 * bare controller value (`{ items: [...] }`) or a full `{ result: { ok, value } }`
 * envelope (some gateway rows return the RPC envelope). Returns undefined when
 * the shape does not match — callers treat that as "cannot enumerate".
 */
export function extractSessionItems(value: unknown): WireSessionHeader[] | undefined {
  const records = extractSessionRecords(value)
  if (records === undefined) return undefined
  const headers: WireSessionHeader[] = []
  for (const item of records) {
    const sessionId = item.sessionId as string
    const parentSessionId = item.parentSessionId
    headers.push(
      typeof parentSessionId === 'string' && parentSessionId !== ''
        ? { sessionId, parentSessionId }
        : { sessionId },
    )
  }
  return headers
}

/**
 * Unwrap `{ result: { ok: true, value } }` (wire envelope) and return `value`;
 * anything else (including a bare value without a result wrapper) passes back.
 * A failed envelope result (`ok: false`) yields undefined.
 */
export function envelopeValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined
  const result = (value as { result?: unknown }).result
  if (typeof result !== 'object' || result === null) return value // bare controller value
  const record = result as { ok?: unknown; value?: unknown }
  return record.ok === true ? record.value : undefined
}

/**
 * Visible-session closure: the sidecar's direct entries for every visible
 * owner plus the lineage closure over a full session list snapshot (a child of
 * a visible session is visible — subagents/forks). Newly attributed children
 * are recorded back into the sidecar against their PARENT's owner, never
 * against a seed name: a subagent started by alice's session stays alice's,
 * even when the viewer is an admin looking at a wider visible set.
 */
export function visibleSessionClosure(
  owners: ReadonlySet<string>,
  items: readonly WireSessionHeader[],
  ownership: OwnershipIndex,
): Set<string> {
  const visible = new Set<string>()
  const attributed = new Map<string, string>()
  for (const [sid, owner] of ownership.entries()) {
    if (!owners.has(owner)) continue
    visible.add(sid)
    attributed.set(sid, owner)
  }
  const byParent = new Map<string, string[]>()
  for (const item of items) {
    if (item.parentSessionId === undefined) continue
    const list = byParent.get(item.parentSessionId)
    if (list === undefined) byParent.set(item.parentSessionId, [item.sessionId])
    else list.push(item.sessionId)
  }
  let grew = true
  while (grew) {
    grew = false
    for (const sid of [...visible]) {
      const owner = attributed.get(sid)
      if (owner === undefined) continue
      for (const child of byParent.get(sid) ?? []) {
        if (visible.has(child)) continue
        visible.add(child)
        attributed.set(child, owner)
        ownership.record(child, owner)
        grew = true
      }
    }
  }
  return visible
}

/**
 * Single-owner convenience wrapper preserved for existing callers/tests.
 * @param username - the only visible owner.
 * @param items - the session list snapshot headers.
 * @param ownership - the ownership sidecar.
 * @returns that user's owned-session closure.
 */
export function ownedSessionClosure(
  username: string,
  items: readonly WireSessionHeader[],
  ownership: OwnershipIndex,
): Set<string> {
  return visibleSessionClosure(new Set([username]), items, ownership)
}

/**
 * Probe the live session list once, keeping both the raw items (the admin
 * user-sessions view reads `updatedAt`/`running`/`cwd`/`title` from them) and
 * the header subset the closure needs. `complete: false` is the fail-closed
 * signal: no gateway, a failed call, or an unrecognized shape.
 * @param gateway - the live session list source, when available.
 * @returns the probe snapshot.
 */
export async function probeSessionItems(gateway: SessionListSource | undefined): Promise<SessionListSnapshot> {
  if (gateway === undefined) return { records: [], headers: [], complete: false }
  try {
    const value = await gateway.invoke({ namespace: 'session', method: 'list', args: {} })
    const records = extractSessionRecords(value)
    if (records === undefined) return { records: [], headers: [], complete: false }
    const headers: WireSessionHeader[] = []
    for (const record of records) {
      const sessionId = record.sessionId as string
      const parentSessionId = record.parentSessionId
      headers.push(
        typeof parentSessionId === 'string' && parentSessionId !== ''
          ? { sessionId, parentSessionId }
          : { sessionId },
      )
    }
    return { records, headers, complete: true }
  } catch {
    return { records: [], headers: [], complete: false }
  }
}

/**
 * Probe the visible-session set of a set of owners through the live gateway's
 * full `session.list`. Best-effort: without a gateway, or when the probe fails
 * or returns an unrecognized shape, the sidecar's direct entries answer alone
 * (never `undefined` — filtering degrades, it does not open up).
 */
export async function probeVisibleSessionIds(
  owners: ReadonlySet<string>,
  ownership: OwnershipIndex,
  gateway: SessionListSource | undefined,
): Promise<Set<string>> {
  const snapshot = await probeSessionItems(gateway)
  return visibleSessionClosure(owners, snapshot.headers, ownership)
}

/**
 * Single-owner convenience wrapper preserved for existing callers/tests.
 * @param username - the only visible owner.
 * @param ownership - the ownership sidecar.
 * @param gateway - the live session list source, when available.
 * @returns that user's owned-session set.
 */
export async function probeOwnedSessionIds(
  username: string,
  ownership: OwnershipIndex,
  gateway: SessionListSource | undefined,
): Promise<Set<string>> {
  return probeVisibleSessionIds(new Set([username]), ownership, gateway)
}

/**
 * Filter a session.list / session.search wire response value down to the
 * owned sessions. Returns the rewritten value, or undefined when the shape is
 * unrecognized (the caller then passes the original body through untouched).
 */
export function filterSessionItemsValue(value: unknown, owned: ReadonlySet<string>): unknown | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const payload = envelopeValue(value)
  if (payload === undefined) return undefined
  const record = payload as { items?: unknown }
  if (!Array.isArray(record.items)) return undefined
  const items: unknown[] = []
  for (const item of record.items) {
    if (typeof item !== 'object' || item === null) return undefined
    const sessionId = (item as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (ownedHas(owned, sessionId)) items.push(item)
  }
  const filtered = { ...payload, items }
  if ((value as { result?: unknown }).result !== undefined) {
    return { ...value, result: { ok: true, value: filtered } }
  }
  return filtered
}

/**
 * Filter a workspace.list wire response value like the old per-user proxy:
 * each workspace keeps only its owned `sessionIds`, a workspace holding none
 * of the caller's sessions drops out entirely, and `archivedSessionIds` is
 * narrowed the same way. Returns undefined on an unrecognized shape.
 */
export function filterWorkspaceListValue(value: unknown, owned: ReadonlySet<string>): unknown | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const payload = envelopeValue(value)
  if (payload === undefined) return undefined
  const record = payload as { items?: unknown; archivedSessionIds?: unknown }
  if (!Array.isArray(record.items) || !Array.isArray(record.archivedSessionIds)) return undefined
  const items: unknown[] = []
  for (const workspace of record.items) {
    if (typeof workspace !== 'object' || workspace === null) return undefined
    const sessionIds = (workspace as { sessionIds?: unknown }).sessionIds
    if (!Array.isArray(sessionIds)) return undefined
    const kept = sessionIds.filter((id): id is string => typeof id === 'string' && ownedHas(owned, id))
    if (kept.length > 0) items.push({ ...(workspace as Record<string, unknown>), sessionIds: kept })
  }
  const archivedSessionIds = record.archivedSessionIds.filter(
    (id): id is string => typeof id === 'string' && ownedHas(owned, id),
  )
  const filtered = { ...payload, items, archivedSessionIds }
  if ((value as { result?: unknown }).result !== undefined) {
    return { ...value, result: { ok: true, value: filtered } }
  }
  return filtered
}

/**
 * Membership test that tolerates the id-spelling drift between ownership
 * records (`<uuid>`) and the wire (`session-<uuid>`): either form matches.
 * @param owned - ids attributed to the visible accounts.
 * @param id - the session id from the wire.
 * @returns whether the session belongs to a visible account.
 */
export function ownedHas(owned: ReadonlySet<string>, id: string): boolean {
  if (owned.has(id)) return true
  const bare = id.startsWith('session-') ? id.slice('session-'.length) : id
  return owned.has(bare) || owned.has(`session-${bare}`)
}

/** Wire method returning the directory chooser's one-level listing. */
export const DIRECTORY_LIST_METHOD = 'directoryPicker.list'

/**
 * Filter a directory listing response: drop the entries whose absolute path is
 * one of `hidden` — the provisioned workspace directories of accounts the
 * caller cannot see. Presentational: it keeps the chooser honest about whose
 * directories exist and stops a user from picking someone else's workspace by
 * accident. It is NOT a filesystem boundary — every account shares one OS user
 * and one filesystem namespace, so the shell can still reach these paths.
 * Returns undefined on an unrecognized shape so the caller flushes the original
 * body untouched.
 * @param value - the wire response value (bare or enveloped).
 * @param hidden - absolute paths to omit.
 * @returns the rewritten value, or undefined when the shape does not match.
 */
export function filterDirectoryListingValue(value: unknown, hidden: ReadonlySet<string>): unknown | undefined {
  if (hidden.size === 0) return value
  if (typeof value !== 'object' || value === null) return undefined
  const payload = envelopeValue(value)
  if (payload === undefined) return undefined
  const record = payload as { entries?: unknown }
  if (!Array.isArray(record.entries)) return undefined
  const entries = record.entries.filter((entry) => {
    if (typeof entry !== 'object' || entry === null) return true
    const path = (entry as { path?: unknown }).path
    return typeof path !== 'string' || !hidden.has(path)
  })
  const filtered = { ...payload, entries }
  if ((value as { result?: unknown }).result !== undefined) {
    return { ...value, result: { ok: true, value: filtered } }
  }
  return filtered
}

/** Wire methods whose successful responses create a resource worth attributing. */
export const RECORD_METHODS: ReadonlySet<string> = new Set(['session.create', 'session.fork', 'workspace.create'])

/** Wire methods whose responses are narrowed to the caller's owned sessions. */
// `workspace.list` only exists on the pre-0.2 wire lines this package still
// supports (peer range starts at 0.1.5); on 0.2.x the session list arrives via
// `session.list`/`session.search`. Keeping the entry is inert, not load-bearing.
export const FILTER_METHODS: ReadonlySet<string> = new Set(['session.list', 'session.search', 'workspace.list'])

/**
 * Attribute a created resource: pull the `sessionId` (session.create/fork),
 * `id` (workspace.create), or `workspace.workspaceId` (workspace.create's
 * nested WorkspaceView shape) out of a wire response envelope and record it.
 * No-op (never throws) on anything else.
 */
export function recordOwnershipFromResponse(
  envelope: unknown,
  username: string,
  ownership: OwnershipIndex,
): void {
  const payload = envelopeValue(envelope)
  if (typeof payload !== 'object' || payload === null) return
  const sessionId = (payload as { sessionId?: unknown }).sessionId
  const id = (payload as { id?: unknown }).id
  if (typeof sessionId === 'string' && sessionId !== '') {
    ownership.record(sessionId, username)
    return
  }
  if (typeof id === 'string' && id !== '') ownership.record(id, username)
  const workspace = (payload as { workspace?: unknown }).workspace
  if (typeof workspace === 'object' && workspace !== null) {
    const workspaceId = (workspace as { workspaceId?: unknown }).workspaceId
    if (typeof workspaceId === 'string' && workspaceId !== '') ownership.record(workspaceId, username)
  }
}
