/**
 * Dispatch-seam isolation for streaming Remote methods (issue #11).
 *
 * Why this exists
 * ---------------
 * The bridge wall (`api-bridge-auth.ts`) only gates HTTP POST requests on the
 * shared `/api` channel. Streaming methods (`workspace.follow`,
 * `session.follow`, `terminal.attach`, …) travel over the Remote stream mux
 * WebSocket (`/api/remote.mux`), which the upstream webserver upgrades
 * directly: there is no per-request hook there and frames are not filtered
 * per user. The root cause is upstream's identity model — every browser
 * connection shares a single `browserPeer` whose principal is
 * `{ kind: 'owner' }` (dsh-login mints the launch-token cookie server-side),
 * so every dsh-login user is an owner as far as the gateway is concerned and
 * no upstream access control applies.
 *
 * The seam: `HostConnectionService.admit(request)` is a normal instance
 * method invoked dynamically at every dispatch site (HTTP route handler,
 * `requestRejection`, and `admitConnection` for upgrades), and
 * `TypertGatewayService.dispatchRpc` / `openWireStream` are likewise dynamic
 * property reads inside the connection interceptors' arrow closures. Placing
 * own-properties on those instances therefore intercepts all browser traffic
 * without touching upstream code:
 *
 *  - `admit` is shadowed to require a live dsh-login session on the browser
 *    path (closing the known "WS upgrade skips the wall" gap) and to tag the
 *    admitted peer with the dsh-login user. Tagging uses a lightweight
 *    wrapper (`Object.create(peer)` plus a non-enumerable symbol) because the
 *    underlying browser peer is shared across browsers — mutating it in
 *    place would race between users. Wrappers are cached per (peer id,
 *    session token) so the same browser session always sees the same peer
 *    object, which keeps upstream's `client.peer !== peer` identity checks
 *    working.
 *  - `dispatchRpc` / `openWireStream` are shadowed to consult that tag:
 *    untagged peers (launch-token CLI/SDK sessions, host-internal callers)
 *    pass through untouched, admins pass, the `$events` endpoints pass (the
 *    UI needs the event stream and its result channel), everything else is
 *    checked against the shared wire-surface classification and per-id
 *    ownership, and `workspace.follow` streams are filtered frame-by-frame —
 *    mirroring the upstream workspace-controller's per-principal follow
 *    filter (baseline narrowing, `upsert`/`remove`/`order` delivery-set
 *    bookkeeping, `replace` resyncs).
 *
 * Everything is feature-detected and best-effort: if upstream renames a
 * surface, the guard installs nothing (with a startup warning) and the
 * plugin keeps its previous behavior. Untagged peers keep the exact upstream
 * semantics, so CLI/API-token usage and the owner's own launch-token session
 * are unaffected.
 */

import type { IncomingMessage } from 'node:http'
import { extractSessionToken } from '../lib/auth.ts'
import type { SessionStore } from '../state/session.ts'
import type { OwnershipIndex } from '../state/ownership.ts'
import { classifyWireMethod } from '../lib/api-filter.ts'
import { collectIds, GUARDED_ID_FIELDS } from '../policy/remote-guard.ts'
import { ownedHas, probeVisibleSessionIds } from '../policy/bridge-list-filter.ts'
import type { SessionListSource } from '../policy/bridge-list-filter.ts'
import type { Visibility } from '../policy/visibility.ts'

/** Remote event endpoints (packages/api/gateway/src/stream-protocol.ts). */
export const REMOTE_EVENT_STREAM_ENDPOINT = '$events'
export const REMOTE_EVENT_RESULT_ENDPOINT = '$events/result'

/** The wire endpoint of the workspace tree snapshot stream. */
const WORKSPACE_FOLLOW_ENDPOINT = 'workspace/follow'

/** Wrapper cache bound so long-lived hosts do not accumulate wrappers. */
const WRAPPER_CACHE_LIMIT = 1024

const PEER_USER: unique symbol = Symbol('dsh-login.peer-user')

export interface PeerUser {
  username: string
  isAdmin: boolean
  /** Admin view filter: the sidebar shows only this account's resources. */
  filterUser?: string
  /**
   * The tier resolved at admission from the role index. Optional because
   * legacy compositions (and the rc.5 admit path) only know `isAdmin`; the
   * dispatch verdict still derives the live tier from `visibility`.
   */
  role?: 'owner' | 'admin' | 'user'
}

/** Minimal peer surface the guards rely on (a superset is fine). */
export interface PeerLike {
  id: string
  principal: unknown
  interactions?: unknown
  signal: AbortSignal
  ctx?: unknown
  dispose?: () => Promise<void> | void
}

interface AdmitResult {
  peer?: PeerLike | undefined
  rejection?: number | undefined
}

interface AdmitLike {
  admit?: (this: unknown, request: IncomingMessage) => AdmitResult
}

interface DispatchLike {
  dispatchRpc?: (this: unknown, endpoint: string, payload: unknown, signal: AbortSignal, peer: PeerLike) => unknown
  openWireStream?: (
    this: unknown,
    endpoint: string,
    payload: unknown,
    uplink: AsyncIterable<unknown>,
    peer: PeerLike,
    signal: AbortSignal,
    control: unknown,
    window: unknown,
  ) => unknown
}

export interface DispatchGuardDeps {
  store: SessionStore
  ownership: OwnershipIndex
  /** Live owned-session resolver for follow filtering; may return undefined (sidecar-only). */
  sessionSource: () => SessionListSource | undefined
  /**
   * Synchronous visibility resolver built on the role index. Absent keeps the
   * legacy behavior — an `isAdmin` peer bypasses every restriction — which is
   * what older tests and misconfigured hosts expect.
   */
  visibility?: (user: PeerUser) => Visibility | undefined
  /**
   * Visible-owner-scoped session resolver for follow filtering. It receives the
   * owners whose sessions the stream may show and returns their owned set, or
   * undefined when the live probe failed (the caller then falls back to the
   * sidecar's direct entries for those owners).
   */
  visibleOwnedProvider?: (owners: ReadonlySet<string>) => Promise<ReadonlySet<string> | undefined>
  /**
   * The absolute directory a caller is confined to in the directory chooser
   * (`workspaceRoot/<username>`). Present for ordinary accounts and for
   * non-owner admins; absent (or when the visibility scope is `all`) leaves the
   * chooser unclamped, which is the owner's view.
   */
  sandboxRootFor?: (user: PeerUser) => string | undefined
  /** Absolute workspace directory of an account (`<root>/<username>`). */
  rootForUser?: (username: string) => string
  /** The provisioned workspace root (`<root>`); anything outside it is the owner's. */
  workspaceRootPath?: string
  /** Whether an account is the owner (the deployment's first admin). */
  isOwner?: (username: string) => boolean
  /** Admin view filter keyed by the caller's username. */
  viewFilterOf?: (user: PeerUser) => string | undefined
}

/** Frame shapes of `workspace.follow` (packages/api/workspace-controller/src/types.ts). */
export interface WorkspaceFollowFrameLike {
  type: string
  value?: unknown
  workspace?: unknown
  workspaceId?: unknown
  workspaceIds?: unknown
  archivedSessionIds?: unknown
  pinnedSessionIds?: unknown
}

export function deniedRpc(): { ok: false; error: { code: string; message: string; details: object } } {
  return { ok: false, error: { code: 'forbidden', message: 'not permitted for this user', details: {} } }
}

export function deniedStreamError(endpoint: string): Error {
  return Object.assign(new Error(`dsh-login: forbidden stream: ${endpoint}`), { code: 'forbidden' })
}

/** Read the dsh-login tag off a (possibly wrapped) peer; undefined = untagged. */
/**
 * Tag a peer with the resolved account (test seam and composition helper).
 * @param peer - the peer object to tag.
 * @param user - the account this peer acts for.
 * @returns the same peer.
 */
export function tagPeerUser<T extends object>(peer: T, user: PeerUser): T {
  Object.defineProperty(peer, PEER_USER, { value: user, enumerable: false, writable: false, configurable: true })
  return peer
}

export function peerUser(peer: unknown): PeerUser | undefined {
  if (typeof peer !== 'object' || peer === null) return undefined
  const tagged = peer as { [PEER_USER]?: PeerUser }
  const user = tagged[PEER_USER]
  if (typeof user !== 'object' || user === null) return undefined
  const username = (user as { username?: unknown }).username
  if (typeof username !== 'string' || username === '') return undefined
  const role = (user as { role?: unknown }).role
  const taggedUser: PeerUser = { username, isAdmin: user.isAdmin === true }
  if (role === 'owner' || role === 'admin' || role === 'user') taggedUser.role = role
  const filter = (user as { filterUser?: unknown }).filterUser
  if (typeof filter === 'string' && filter !== '') taggedUser.filterUser = filter
  return taggedUser
}

/**
 * Attach the tier derived from the live role index to a peer tag.
 *
 * The tag is an admission-time hint (the dispatch verdict keeps consulting the
 * live resolver, so an owner promotion is picked up without re-admission); it
 * exists so follow filtering and diagnostics can see the tier without another
 * lookup. Without a visibility resolver the tag keeps its historical shape.
 */
function withRole(user: PeerUser, deps: DispatchGuardDeps): PeerUser {
  if (user.role !== undefined) return user
  const filter = deps.viewFilterOf?.(user) ?? user.filterUser
  const scope = filter !== undefined
    ? { all: false, owners: new Set([filter]), sees: (owner: string | undefined) => owner === filter }
    : deps.visibility?.(user)
  if (scope === undefined) return user
  return { ...user, role: scope.all ? 'owner' : (user.isAdmin ? 'admin' : 'user') }
}

/** Resolve the dsh-login user behind an incoming request (cookie → session). */
export function userFromRequest(request: Pick<IncomingMessage, 'headers'>, store: SessionStore): PeerUser | undefined {
  const token = extractSessionToken(request.headers.cookie)
  if (token === undefined) return undefined
  const session = store.verify(token)
  if (session === undefined) return undefined
  return { username: session.user, isAdmin: session.isAdmin, ...(session.filterUser === undefined ? {} : { filterUser: session.filterUser }) }
}

/**
 * Install the admit shadow. Returns the uninstall disposer.
 *
 * Feature-detected: a connection service without an `admit(request)` surface
 * installs nothing. When the request resolves to the shared browser peer and
 * carries no live dsh-login session it is rejected with 401 — this also
 * closes the pre-existing gap where a WS upgrade on `/api/remote.mux` with
 * only the process-launch cookie skipped the dsh-login wall entirely.
 */
export function installAdmitShadow(
  connection: AdmitLike & { browserPeer?: unknown },
  deps: DispatchGuardDeps,
  warn: (message: string) => void,
): () => void {
  const target = connection as unknown as Record<string, unknown>
  if (typeof target.admit !== 'function') {
    warn('dsh-login: stream guard skipped — connection service has no admit(request) surface')
    return () => {}
  }
  const original = target.admit as (this: unknown, request: IncomingMessage) => AdmitResult
  const hadOwnAdmit = Object.prototype.hasOwnProperty.call(target, 'admit')
  const browserPeer = target.browserPeer
  const wrappers = new Map<string, PeerLike>()
  const shadow = function admit(this: unknown, request: IncomingMessage): AdmitResult {
    const admission = original.call(this, request)
    if (typeof admission !== 'object' || admission === null) return admission
    if (admission.peer === undefined || admission.peer === null) return admission
    // Browser path: dsh-login's session store is the identity authority —
    // no live session means no admission (this also closes the pre-existing
    // "WS upgrade skips the wall" gap). API-credential path (v2 /connect
    // cookie, CLI/SDK): leave upstream semantics intact unless a dsh-login
    // session rides along, so a CLI token without one stays an untagged
    // owner exactly as before.
    const isBrowser = browserPeer !== undefined && admission.peer === browserPeer
    const token = extractSessionToken(request.headers?.cookie)
    if (token !== undefined) {
      const session = deps.store.verify(token)
      if (session !== undefined) {
        const user = withRole({ username: session.user, isAdmin: session.isAdmin, ...(session.filterUser === undefined ? {} : { filterUser: session.filterUser }) }, deps)
        return { ...admission, peer: wrapTagged(admission.peer, user, token, wrappers) }
      }
    }
    return isBrowser ? { rejection: 401 } : admission
  } as (this: unknown, request: IncomingMessage) => AdmitResult
  target.admit = shadow
  return () => {
    if (target.admit !== shadow) return
    if (hadOwnAdmit) target.admit = original
    else delete target.admit
  }
}

/**
 * Tag a Peer this plugin owns with the dsh-login identity behind it.
 *
 * Under DSH 0.2.3-alpha.1 the browser Peer is minted by dsh-login's own
 * `ConnectionAuthentication` provider (src/web-auth.ts) instead of being
 * handed out by the connection service's admit path, so the tag is applied at
 * creation time. Peers owned by upstream stay untouched: a peer that already
 * carries foreign, non-configurable properties is skipped rather than
 * mutated.
 *
 * @param peer - peer created by this plugin (an object it is free to annotate).
 * @param user - identity the peer speaks for.
 */
export function tagPeer(peer: PeerLike, user: PeerUser): void {
  const tagged = peer as { [PEER_USER]?: PeerUser }
  if (tagged[PEER_USER] !== undefined) return
  try {
    Object.defineProperty(peer, PEER_USER, { value: user, enumerable: false, writable: false, configurable: true })
  } catch {
    // A frozen/foreign peer keeps upstream semantics (untagged = pass-through).
  }
}

function wrapTagged(peer: PeerLike, user: PeerUser, token: string, cache: Map<string, PeerLike>): PeerLike {
  const key = `${peer.id}|${token}`
  const existing = cache.get(key)
  if (existing !== undefined) return existing
  const wrapper: PeerLike = Object.create(peer)
  Object.defineProperty(wrapper, PEER_USER, { value: user, enumerable: false, writable: false, configurable: false })
  cache.set(key, wrapper)
  if (cache.size > WRAPPER_CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  return wrapper
}

/**
 * Install the dispatch shadows on the gateway service. Returns the uninstall
 * disposer. Feature-detected per surface; a missing surface is a startup
 * warning and keeps that channel unguarded.
 */
export function installDispatchShadows(
  gateway: DispatchLike | undefined,
  deps: DispatchGuardDeps,
  warn: (message: string) => void,
): () => void {
  if (gateway === undefined) {
    warn('dsh-login: stream guard skipped — typertGateway service is unavailable')
    return () => {}
  }
  const target = gateway as unknown as Record<string, unknown>
  const uninstalls: Array<() => void> = []
  if (typeof target.dispatchRpc === 'function') {
    uninstalls.push(shadowRpc(target, deps, warn))
  } else {
    warn('dsh-login: stream guard skipped — gateway service has no dispatchRpc surface')
  }
  if (typeof target.openWireStream === 'function') {
    uninstalls.push(shadowStream(target, deps, warn))
  } else {
    warn('dsh-login: stream guard skipped — gateway service has no openWireStream surface (streaming methods stay unguarded)')
  }
  return () => {
    for (const uninstall of uninstalls) uninstall()
  }
}

function shadowRpc(target: Record<string, unknown>, deps: DispatchGuardDeps, warn: (message: string) => void): () => void {
  const original = target.dispatchRpc as (this: unknown, ...args: unknown[]) => unknown
  const hadOwn = Object.prototype.hasOwnProperty.call(target, 'dispatchRpc')
  const warnedUnknown = new Set<string>()
  const shadow = function dispatchRpc(this: unknown, ...args: unknown[]): unknown {
    if (dispatchVerdict(args[0], args[1], args[3], deps, warnedUnknown, warn) === 'deny') return deniedRpc()
    clampDirectoryRequest(args[0], args[1], args[3], deps)
    return original.apply(this, args)
  } as (this: unknown, ...args: unknown[]) => unknown
  target.dispatchRpc = shadow
  return () => {
    if (target.dispatchRpc !== shadow) return
    if (hadOwn) target.dispatchRpc = original
    else delete target.dispatchRpc
  }
}

function shadowStream(target: Record<string, unknown>, deps: DispatchGuardDeps, warn: (message: string) => void): () => void {
  const original = target.openWireStream as (this: unknown, ...args: unknown[]) => unknown
  const hadOwn = Object.prototype.hasOwnProperty.call(target, 'openWireStream')
  const warnedUnknown = new Set<string>()
  // Async like the upstream surface: a synchronous guard throw must surface
  // as a rejected promise, exactly like an upstream dispatch error would.
  const shadow = async function openWireStream(this: unknown, ...args: unknown[]): Promise<unknown> {
    const endpoint = args[0]
    if (dispatchVerdict(endpoint, args[1], args[3], deps, warnedUnknown, warn) === 'deny') {
      throw deniedStreamError(typeof endpoint === 'string' ? endpoint : 'stream')
    }
    const result = await original.apply(this, args)
    if (endpoint === WORKSPACE_FOLLOW_ENDPOINT) {
      return wrapFollowSource(result, args[3], deps, warn)
    }
    return result
  }
  target.openWireStream = shadow
  return () => {
    if (target.openWireStream !== shadow) return
    if (hadOwn) target.openWireStream = original
    else delete target.openWireStream
  }
}

/**
 * Shared dispatch verdict for a tagged peer. Returns 'deny' or 'pass';
 * untagged peers, the `$events` endpoints, and any non-`ns/method` endpoint
 * shape pass — the last one is upstream's own malformed-endpoint error to give.
 *
 * Tiers (resolved from the live role index when one is wired):
 *  - owner: pass everything;
 *  - admin: method classification is skipped (admins keep the full surface),
 *    but every guarded id is still checked against the visible scope, so a
 *    method addressing another admin's session is denied;
 *  - user: the historical wire-surface allow-list plus own-id checks.
 *
 * Without a visibility resolver the historical behavior is kept exactly:
 * `isAdmin` passes unconditionally.
 */
/**
 * Confine the directory chooser to one directory per account: a non-owner
 * caller can only list or create inside `workspaceRoot/<username>`, because
 * every request naming a path outside it is rewritten to the root. This is a
 * UI-level restriction (the shell still sees the whole filesystem); it stops
 * users from browsing or registering someone else's directory by accident.
 * @param endpoint - the dispatch endpoint (`namespace/method`).
 * @param payload - the wire payload; its `args` object is mutated in place.
 * @param peer - the dispatching peer, used to resolve the caller.
 * @param deps - guard dependencies carrying the per-account root.
 */
export function clampDirectoryRequest(endpoint: unknown, payload: unknown, peer: unknown, deps: DispatchGuardDeps): void {
  if (endpoint !== 'directoryPicker/list' && endpoint !== 'directoryPicker/createDirectory') return
  const user = peerUser(peer)
  if (user === undefined) return
  const scope = deps.visibility?.(user)
  if (scope !== undefined && scope.all) return
  const root = deps.sandboxRootFor?.(user)
  if (root === undefined || root === '') return
  if (typeof payload !== 'object' || payload === null) return
  const args = (payload as { args?: unknown }).args
  if (typeof args !== 'object' || args === null) return
  const record = args as { path?: unknown }
  const path = record.path
  const inside = typeof path === 'string' && (path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`))
  if (!inside) record.path = root
}

function dispatchVerdict(
  endpoint: unknown,
  payload: unknown,
  peer: unknown,
  deps: DispatchGuardDeps,
  warnedUnknown: Set<string>,
  warn: (message: string) => void,
): 'deny' | 'pass' {
  const user = peerUser(peer)
  if (user === undefined) return 'pass'
  const scope = deps.visibility?.(user)
  const role = scope !== undefined
    ? (scope.all ? 'owner' : (user.isAdmin ? 'admin' : 'user'))
    : (user.role ?? (user.isAdmin ? 'admin' : 'user'))
  if (role === 'owner') return 'pass'
  // Legacy admin (no role index wired): every restriction stays bypassed.
  if (role === 'admin' && scope === undefined) return 'pass'
  if (typeof endpoint !== 'string' || endpoint === '') return 'pass'
  if (endpoint === REMOTE_EVENT_STREAM_ENDPOINT || endpoint === REMOTE_EVENT_RESULT_ENDPOINT) return 'pass'
  const parts = endpoint.split('/')
  if (parts.length !== 2) return 'pass'
  const dotted = `${parts[0]}.${parts[1]}`
  if (role !== 'admin') {
    const classification = classifyWireMethod(dotted)
    if (classification !== 'user') {
      if (classification === 'unknown' && !warnedUnknown.has(dotted)) {
        warnedUnknown.add(dotted)
        warn(`dsh-login: stream guard denied unknown wire method '${dotted}' — upstream may have renamed it; refresh src/api-filter.ts`)
      }
      return 'deny'
    }
  }
  const args = readDispatchArgs(payload)
  for (const id of guardedIds(args)) {
    const owner = deps.ownership.lookup(id)
    const visible = scope !== undefined ? scope.sees(owner) : owner === user.username
    if (!visible) return 'deny'
  }
  return 'pass'
}

function readDispatchArgs(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null) return undefined
  return (payload as { args?: unknown }).args
}

/**
 * Collect ids from a wire args record: every GUARDED_ID_FIELDS entry present
 * contributes its ids (collectIds' object branch stops at the first matching
 * key, so an args record carrying both a sessionId and a workspaceId must be
 * scanned per field to leave no id unchecked).
 */
function guardedIds(args: unknown): string[] {
  if (typeof args !== 'object' || args === null) return []
  const ids: string[] = []
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (!(GUARDED_ID_FIELDS as readonly string[]).includes(key)) continue
    for (const id of collectIds(value)) ids.push(id)
  }
  return ids
}

function wrapFollowSource(
  source: unknown,
  peer: unknown,
  deps: DispatchGuardDeps,
  warn: (message: string) => void,
): unknown {
  const user = peerUser(peer)
  if (user === undefined) return source
  // An admin's explicit view filter wins over the role-derived scope: the
  // sidebar then shows only the selected account's tree.
  const filter = deps.viewFilterOf?.(user) ?? user.filterUser
  try {
    process.getBuiltinModule('node:fs').appendFileSync('/tmp/dsh-follow.log', JSON.stringify({ user: user.username, isAdmin: user.isAdmin, filter: filter ?? null }) + '\n')
  } catch { /* diagnostics only */ }
  // Owner (all visible) and legacy admins (no role index) keep the raw stream;
  // a non-owner admin is narrowed exactly like an ordinary user, but over its
  // visible owners set instead of just itself.
  const scope = filter !== undefined
    ? { all: false, owners: new Set([filter]), sees: (owner: string | undefined) => owner === filter }
    : deps.visibility?.(user)
  if (scope === undefined) {
    if (user.isAdmin || user.role === 'owner') return source
    return narrowFollowSource(source, deps, user, new Set([user.username]), warn)
  }
  if (scope.all) return source
  return narrowFollowSource(source, deps, user, scope.owners, warn)
}

function narrowFollowSource(
  source: unknown,
  deps: DispatchGuardDeps,
  user: PeerUser,
  owners: ReadonlySet<string>,
  warn: (message: string) => void,
): unknown {
  if (typeof source !== 'object' || source === null) return source
  if (typeof (source as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function') {
    warn('dsh-login: workspace.follow guard skipped — upstream stream handle is not async-iterable')
    return source
  }
  return filterWorkspaceFollowFrames(source as AsyncIterable<unknown>, deps, user, owners)
}

/**
 * Resolve the visible-session set for a follow frame: the injected provider
 * first (it can use whichever host session surface is live), otherwise the
 * sidecar-backed probe. A failed provider degrades to the probe instead of
 * opening the stream up; the probe itself never returns undefined.
 */
async function resolveVisibleOwned(
  deps: DispatchGuardDeps,
  owners: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  if (deps.visibleOwnedProvider !== undefined) {
    try {
      const owned = await deps.visibleOwnedProvider(owners)
      if (owned !== undefined) return owned
    } catch { /* fall through to the sidecar-backed probe */ }
  }
  return probeVisibleSessionIds(owners, deps.ownership, deps.sessionSource())
}

/**
 * Filter a `workspace.follow` frame stream down to one user's view, mirroring
 * the upstream workspace-controller's per-principal filter:
 *
 *  - `baseline`/`replace` rebuild the owner-view model and deliver only the
 *    workspaces this viewer can see (directly owned by a visible owner, or
 *    through any visible session inside the workspace's `sessionIds`).
 *  - `upsert` forwards newly visible workspaces (narrowed), and resyncs an
 *    already-delivered workspace that just lost visibility with a `replace`.
 *  - `remove` is only forwarded for workspaces the client actually received.
 *  - `order` is re-delivered narrowed, or as a `replace` resync when a
 *    previously delivered workspace is no longer visible.
 *  - `archived`/`pinned` are forwarded narrowed to visible sessions.
 *  - Unknown frame shapes are dropped (fail closed) instead of forwarded.
 *
 * The visible-session set is refreshed from the sidecar plus a live session
 * probe before every frame, so long-running streams pick up newly created
 * sessions without a reconnect. An ordinary user passes only its own username
 * as a visible owner; a non-owner admin passes the owners its visibility scope
 * covers (itself plus ordinary users).
 */
export async function* filterWorkspaceFollowFrames(
  source: AsyncIterable<unknown>,
  deps: DispatchGuardDeps,
  user: PeerUser,
  visibleOwners: ReadonlySet<string> = new Set([user.username]),
): AsyncGenerator<unknown, void, undefined> {
  const model = new Map<string, Record<string, unknown>>()
  const delivered = new Set<string>()
  let order: string[] = []
  let archived: string[] = []
  let pinned: string[] = []

  const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : []

  const ownsWorkspace = (item: Record<string, unknown>, owned: ReadonlySet<string>): boolean => {
    // With an explicit view filter, a workspace belongs to the view when its
    // path is that account's directory — ownership records alone let an
    // unattributed/blank Session drag a foreign workspace into the tree.
    const filterTarget = deps.viewFilterOf?.(user) ?? user.filterUser
    if (filterTarget !== undefined && deps.isOwner?.(filterTarget) === true) return true
    if (filterTarget !== undefined) {
      const root = deps.rootForUser?.(filterTarget)
      if (root !== undefined && root !== '') {
        const path = typeof item.path === 'string' ? item.path : ''
        const prefix = root.endsWith('/') ? root : `${root}/`
        if (path === root || path.startsWith(prefix)) return true
        // A workspace outside every account directory (an arbitrary project
        // folder) belongs to no ordinary user: it counts as the owner's.
        const rootPath = deps.workspaceRootPath
        const insideAnyAccount = path !== '' && typeof rootPath === 'string' && rootPath !== ''
          && (path === rootPath || path.startsWith(rootPath.endsWith('/') ? rootPath : `${rootPath}/`))
        if (!insideAnyAccount) return deps.isOwner?.(filterTarget) === true
        if (path !== '') return false
      }
    }
    const workspaceId = item.workspaceId
    if (typeof workspaceId !== 'string' || workspaceId === '') return false
    const workspaceOwner = deps.ownership.lookup(workspaceId)
    if (workspaceOwner !== undefined && visibleOwners.has(workspaceOwner)) return true
    for (const sessionId of stringList(item.sessionIds)) {
      if (ownedHas(owned, sessionId)) return true
    }
    return false
  }

  // "Filtered to the owner" means no narrowing at all: his tree is complete,
  // including the sessions inside each workspace.
  // "Filtered to me" is not a narrowing: the caller sees exactly their own
  // full view. This is cache-free (no owner derivation involved), so it cannot
  // silently break the owner's tree.
  const ownerView = (): boolean => {
    const target = deps.viewFilterOf?.(user) ?? user.filterUser
    if (target === undefined) return false
    if (target === user.username) return true
    return deps.isOwner?.(target) === true
  }
  const narrowItem = (item: Record<string, unknown>, owned: ReadonlySet<string>): Record<string, unknown> => {
    if (ownerView()) return item
    return {
      ...item,
      sessionIds: stringList(item.sessionIds).filter(sessionId => ownedHas(owned, sessionId)),
    }
  }

  const filteredBaseline = (owned: ReadonlySet<string>): WorkspaceFollowFrameLike => {
    const ids = order.length > 0 ? order : [...model.keys()]
    const items: Record<string, unknown>[] = []
    for (const id of ids) {
      const item = model.get(id)
      if (item !== undefined && ownsWorkspace(item, owned)) items.push(narrowItem(item, owned))
    }
    return {
      type: 'replace',
      value: {
        items,
        archivedSessionIds: ownerView() ? archived : archived.filter(sessionId => ownedHas(owned, sessionId)),
        pinnedSessionIds: ownerView() ? pinned : pinned.filter(sessionId => ownedHas(owned, sessionId)),
      },
    }
  }

  const visibleId = (id: string, owned: ReadonlySet<string>): boolean => {
    const item = model.get(id)
    return item !== undefined && ownsWorkspace(item, owned)
  }

  for await (const raw of source) {
    if (typeof raw !== 'object' || raw === null) continue
    const frame = raw as WorkspaceFollowFrameLike
    const owned = await resolveVisibleOwned(deps, visibleOwners)
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        const value = frame.value
        if (typeof value !== 'object' || value === null || !Array.isArray((value as { items?: unknown }).items)) continue
        const baseline = value as { items: unknown[]; archivedSessionIds?: unknown; pinnedSessionIds?: unknown }
        model.clear()
        delivered.clear()
        archived = stringList(baseline.archivedSessionIds)
        pinned = stringList(baseline.pinnedSessionIds)
        const items: Record<string, unknown>[] = []
        for (const entry of baseline.items) {
          if (typeof entry !== 'object' || entry === null) continue
          const item = entry as Record<string, unknown>
          const workspaceId = item.workspaceId
          if (typeof workspaceId !== 'string' || workspaceId === '') continue
          model.set(workspaceId, item)
          if (ownsWorkspace(item, owned)) {
            delivered.add(workspaceId)
            items.push(narrowItem(item, owned))
          }
        }
        yield {
          type: frame.type,
          value: {
            ...baseline,
            items,
            archivedSessionIds: ownerView() ? archived : archived.filter(sessionId => ownedHas(owned, sessionId)),
            pinnedSessionIds: ownerView() ? pinned : pinned.filter(sessionId => ownedHas(owned, sessionId)),
          },
        }
        break
      }
      case 'upsert': {
        const workspace = frame.workspace
        if (typeof workspace !== 'object' || workspace === null) continue
        const item = workspace as Record<string, unknown>
        const workspaceId = item.workspaceId
        if (typeof workspaceId !== 'string' || workspaceId === '') continue
        model.set(workspaceId, item)
        if (ownsWorkspace(item, owned)) {
          delivered.add(workspaceId)
          yield { type: 'upsert', workspace: narrowItem(item, owned) }
        } else if (delivered.has(workspaceId)) {
          // The client has already seen this workspace; it just lost
          // visibility, so resync instead of letting it linger.
          delivered.delete(workspaceId)
          yield filteredBaseline(owned)
        }
        break
      }
      case 'remove': {
        const workspaceId = frame.workspaceId
        if (typeof workspaceId !== 'string' || workspaceId === '') continue
        model.delete(workspaceId)
        if (delivered.delete(workspaceId)) yield frame
        break
      }
      case 'order': {
        order = stringList(frame.workspaceIds)
        if (delivered.size === 0) break
        let lost = false
        for (const id of delivered) {
          if (!visibleId(id, owned)) {
            lost = true
            break
          }
        }
        if (lost) {
          yield filteredBaseline(owned)
          break
        }
        const ids = order.length > 0 ? order : [...model.keys()]
        yield { type: 'order', workspaceIds: ids.filter(id => visibleId(id, owned)) }
        break
      }
      case 'archived': {
        archived = stringList(frame.archivedSessionIds)
        yield { type: 'archived', archivedSessionIds: archived.filter(sessionId => owned.has(sessionId)) }
        break
      }
      case 'pinned': {
        pinned = stringList(frame.pinnedSessionIds)
        yield { type: 'pinned', pinnedSessionIds: ownerView() ? pinned : pinned.filter(sessionId => ownedHas(owned, sessionId)) }
        break
      }
      default:
        // Unknown frame type: drop it rather than leak an unfiltered shape.
        continue
    }
  }
}
