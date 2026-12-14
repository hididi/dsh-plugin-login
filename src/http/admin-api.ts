/**
 * Admin JSON API routes.
 *
 * All routes live under /api/auth (session-cookie authenticated, admin
 * gated, 8 KB body cap). The standalone /admin HTML page was removed: user
 * management ships inside the GUI settings panel (设置-用户管理) via the
 * browser bundle's settings section — these JSON routes are its backend.
 * The webserver registers (kind, path) pairs — not methods — so the users
 * collection path dispatches GET (list) and POST (create) inside one handler.
 */
import type { ServerResponse, IncomingMessage } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { Session, SessionStore } from '../state/session.ts'
import type { UserRecord, UserStore } from '../state/users.ts'
import { MAX_HOST_LENGTH, isBareAuthority } from '../state/hosts.ts'
import type { TrustedHosts } from '../state/hosts.ts'
import type { OwnershipIndex } from '../state/ownership.ts'
import type { RoleIndex } from '../state/roles.ts'
import { readBody, sendJson } from '../lib/http-json.ts'
import { extractSessionToken } from '../lib/auth.ts'
import type { DefaultWorkspaceSetting } from '../state/workspace-setting.ts'
import type { BooleanSetting } from '../lib/boolean-setting.ts'
import type { CompatApplyResult } from '../seam/remote-web-ui-compat.ts'
import { deriveCapabilities } from '../policy/capabilities.ts'
import { probeSessionItems, visibleSessionClosure, type SessionListSnapshot, type SessionListSource } from '../policy/bridge-list-filter.ts'
import { ALL_VISIBLE, type Role, type Visibility } from '../policy/visibility.ts'

/** One session row of GET /api/auth/admin/user-sessions. */
interface UserSessionEntry {
  sessionId: string
  updatedAt: number
  running: boolean
  cwd: string
  title?: string
}

/** Shared dependencies for the admin routes. */
export interface AdminDeps {
  users: UserStore
  store: SessionStore
  /** TrustedHosts registry surfaced to admins for listing/manual management. Optional for back-compat. */
  hosts?: TrustedHosts
  /** Live + persisted "默认用户工作空间" toggle. Optional for back-compat. */
  defaultWorkspaceSetting?: DefaultWorkspaceSetting
  /** Live + persisted "remote-web-ui 兼容" toggle. Optional for back-compat. */
  remoteWebUiSetting?: BooleanSetting
  /** Live + persisted "侧边栏显示" toggle (whether 用户管理 shows in the main-page sidebar). Optional for back-compat. */
  sidebarSetting?: BooleanSetting
  /** Runtime applier of the compat flag to remote-web-ui (returns the outcome). */
  onRemoteWebUiApply?: (enabled: boolean) => Promise<CompatApplyResult>
  /** Synchronous role cache (tier derivation). Optional for back-compat. */
  roles?: RoleIndex
  /** Ownership sidecar used to attribute live sessions to accounts. Optional for back-compat. */
  ownership?: OwnershipIndex
  /** Lazy live session-list source for the user-sessions view. Optional for back-compat. */
  sessionSource?: () => SessionListSource | undefined
  /** username → that account's provisioned default workspace. Optional. */
  workspacesByUser?: () => ReadonlyArray<{ username: string, workspaceId: string, path: string }>
  /** Set or clear an admin's view filter (username-keyed). */
  setViewFilter?: (admin: string, target: string | null) => void
  /** Read one admin's view filter. */
  viewFilterOf?: (admin: string) => string | undefined
  /** Fired after every mutation that changes accounts, so the role cache follows it. */
  onAccountsChanged?: () => void | Promise<void>
}

/** Resolve the live session from the request cookie, if any. */
function requireSession(deps: AdminDeps, req: IncomingMessage): Session | undefined {
  const token = extractSessionToken(req.headers.cookie)
  return token === undefined ? undefined : deps.store.verify(token)
}

/** Read and parse a JSON object body; null on oversized/malformed input. */
async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let body: string
  try {
    body = await readBody(req)
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(body) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** Best-effort role-cache refresh after a successful account mutation. */
async function notifyAccountsChanged(deps: AdminDeps): Promise<void> {
  try {
    await deps.onAccountsChanged?.()
  } catch { /* the role cache keeps its previous snapshot */ }
}

/** Admin gate: 401 without a session, 403 for non-admin sessions, else the session. */
function requireAdmin(deps: AdminDeps, req: IncomingMessage, res: ServerResponse): Session | undefined {
  const session = requireSession(deps, req)
  if (session === undefined) {
    sendJson(res, 401, { error: 'authentication required' })
    return undefined
  }
  if (!session.isAdmin) {
    sendJson(res, 403, { error: 'admin required' })
    return undefined
  }
  return session
}

export function createAdminRoutes(deps: AdminDeps): WebRoute[] {
  const sidebarSetting = deps.sidebarSetting
  const me: WebRoute = { kind: 'exact', path: '/api/auth/me', handler: async (req, res) => {
    const session = requireSession(deps, req)
    if (session === undefined) return sendJson(res, 401, { error: 'authentication required' })
    // Admins additionally learn whether 用户管理 currently shows in the settings
    // sidebar (the panel's recovery path needs the flag before probing admin
    // routes). Ordinary users get the exact historical shape.
    const visible = sidebarSetting?.get() !== false
    if (session.isAdmin) return sendJson(res, 200, { username: session.user, isAdmin: session.isAdmin, usersSidebarVisible: visible })
    return sendJson(res, 200, { username: session.user, isAdmin: session.isAdmin })
  } }

  // Per-identity capability surface: tells a client what this identity may
  // actually use, so it does not probe (and get denied on) everything else.
  // Session-authenticated, not admin-gated — ordinary users need it most.
  const capabilitiesRoute: WebRoute = { kind: 'exact', path: '/api/auth/capabilities', handler: async (req, res) => {
    const session = requireSession(deps, req)
    if (session === undefined) return sendJson(res, 401, { error: 'authentication required' })
    return sendJson(res, 200, {
      username: session.user,
      isAdmin: session.isAdmin,
      capabilities: deriveCapabilities({ username: session.user, isAdmin: session.isAdmin }),
    })
  } }

  const usersRoute: WebRoute = { kind: 'exact', path: '/api/auth/admin/users', handler: async (req, res) => {
    if (req.method === 'GET') {
      if (requireAdmin(deps, req, res) === undefined) return
      const records = await deps.users.list()
      const online = deps.store.onlineCounts()
      return sendJson(res, 200, {
        users: records.map(record => ({
          username: record.username,
          isAdmin: record.isAdmin,
          lastLoginAt: record.lastLoginAt ?? null,
          disabled: record.disabled === true,
          onlineSessions: online.get(record.username) ?? 0,
        })),
      })
    }
    if (requireAdmin(deps, req, res) === undefined) return
    const body = await readJsonObject(req)
    if (body === null) return sendJson(res, 400, { error: 'bad request' })
    const { username, password, isAdmin } = body
    if (typeof username !== 'string' || typeof password !== 'string' || password.length === 0) {
      return sendJson(res, 400, { error: 'bad request' })
    }
    if (isAdmin !== undefined && typeof isAdmin !== 'boolean') return sendJson(res, 400, { error: 'bad request' })
    if ((await deps.users.list()).some(u => u.username === username)) {
      return sendJson(res, 409, { error: 'user exists' })
    }
    try {
      await deps.users.create(username, password, isAdmin === true)
    } catch {
      return sendJson(res, 400, { error: 'bad request' })
    }
    await notifyAccountsChanged(deps)
    return sendJson(res, 201, { ok: true })
  } }

  const userPassword: WebRoute = { kind: 'exact', path: '/api/auth/admin/users/password', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    const body = await readJsonObject(req)
    if (body === null) return sendJson(res, 400, { error: 'bad request' })
    const { username, password } = body
    if (typeof username !== 'string' || typeof password !== 'string' || password.length === 0) {
      return sendJson(res, 400, { error: 'bad request' })
    }
    try {
      await deps.users.setPassword(username, password)
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      if (message.includes('unknown user')) return sendJson(res, 404, { error: 'unknown user' })
      return sendJson(res, 400, { error: 'bad request' })
    }
    await notifyAccountsChanged(deps)
    // A password change must force re-login with the new password: revoke
    // the user's live cookie sessions so old cookies stop working.
    deps.store.revokeAllFor(username)
    return sendJson(res, 200, { ok: true })
  } }

  const userRemove: WebRoute = { kind: 'exact', path: '/api/auth/admin/users/remove', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    const body = await readJsonObject(req)
    if (body === null || typeof body.username !== 'string') return sendJson(res, 400, { error: 'bad request' })
    const target = body.username
    const records = await deps.users.list()
    const record = records.find(u => u.username === target)
    if (record === undefined) return sendJson(res, 404, { error: 'unknown user' })
    if (record.isAdmin && records.filter(u => u.isAdmin).length === 1) {
      return sendJson(res, 409, { error: 'cannot remove the last admin' })
    }
    await deps.users.remove(target)
    await notifyAccountsChanged(deps)
    // The removed user must lose access immediately: revoke their live
    // cookie sessions so a stale cookie cannot ride out the TTL.
    deps.store.revokeAllFor(target)
    return sendJson(res, 200, { ok: true })
  } }

  const hosts = deps.hosts
  const hostsRoute: WebRoute | undefined = hosts === undefined ? undefined : { kind: 'exact', path: '/api/auth/admin/hosts', handler: async (req, res) => {
    if (req.method === 'GET') {
      if (requireAdmin(deps, req, res) === undefined) return
      return sendJson(res, 200, { hosts: hosts.list() })
    }
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      if (requireAdmin(deps, req, res) === undefined) return
      return sendJson(res, 405, { error: 'method not allowed' })
    }
    if (requireAdmin(deps, req, res) === undefined) return
    const body = await readJsonObject(req)
    if (body === null || typeof body.host !== 'string' || body.host.length === 0) {
      return sendJson(res, 400, { error: 'bad request' })
    }
    // Reject non-bare inputs (path/userinfo/query would be silently rewritten
    // by canonicalAuthority) and oversized strings up front — mirroring
    // config's assertTrustedAuthority strictness (review #2/#5).
    const raw = body.host
    if (raw.length > MAX_HOST_LENGTH || !isBareAuthority(raw)) {
      return sendJson(res, 400, { error: 'invalid host' })
    }
    const canonical = hosts.canonicalize(raw)!
    if (req.method === 'POST') {
      // add() re-validates: rejects loopback/redundant entries; true = newly
      // added (201), false = already present / already-trusted (200).
      const added = hosts.add(raw)
      return sendJson(res, added ? 201 : 200, { ok: true, host: canonical })
    }
    hosts.remove(canonical)
    return sendJson(res, 200, { ok: true, host: canonical })
  } }

  const userDisable: WebRoute = { kind: 'exact', path: '/api/auth/admin/users/disable', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    const body = await readJsonObject(req)
    if (body === null || typeof body.username !== 'string' || typeof body.disabled !== 'boolean') {
      return sendJson(res, 400, { error: 'bad request' })
    }
    const target = body.username
    const records = await deps.users.list()
    const record = records.find(u => u.username === target)
    if (record === undefined) return sendJson(res, 404, { error: 'unknown user' })
    if (body.disabled && record.isAdmin && records.filter(u => u.isAdmin && u.disabled !== true).length === 1) {
      return sendJson(res, 409, { error: 'cannot disable the last enabled admin' })
    }
    await deps.users.setDisabled(target, body.disabled)
    await notifyAccountsChanged(deps)
    // Disabling must bite immediately: revoke the user's live cookie
    // sessions so a stale cookie cannot ride out the TTL.
    if (body.disabled) deps.store.revokeAllFor(target)
    return sendJson(res, 200, { ok: true })
  } }

  // Live session inventory for the management panel, grouped by account and
  // narrowed to the caller's visibility scope: the owner sees every account,
  // an ordinary admin sees itself plus ordinary users (never another admin or
  // the owner), and nothing outside the scope appears at all. Sessions come
  // from the live gateway list and are attributed through the ownership
  // sidecar (with lineage closure), so a subagent/fork is listed under its
  // parent's owner. `complete:false` means the live probe failed: the account
  // list is still returned, with empty session arrays.
  const userSessionsRoute: WebRoute = { kind: 'exact', path: '/api/auth/admin/user-sessions', handler: async (req, res) => {
    const session = requireAdmin(deps, req, res)
    if (session === undefined) return
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    // ?filter=<username>|'' applies the admin's sidebar view filter; the plain
    // GET reports it back. Riding this route keeps one proven endpoint.
    const filterParam = new URL(req.url ?? '/', 'http://localhost').searchParams.get('filter')
    if (filterParam !== null) {
      const target = filterParam === '' ? null : filterParam
      if (deps.setViewFilter !== undefined) deps.setViewFilter(session.user, target)
      else deps.store.setFilterUser(session.token, target)
    }
    const roles = deps.roles
    // Re-read the account set before deriving the scope so a just-created or
    // just-deleted account (and owner promotion) is reflected here.
    if (roles !== undefined) await roles.refresh()
    let records: UserRecord[]
    try {
      records = await deps.users.list()
    } catch {
      return sendJson(res, 500, { error: 'users unavailable' })
    }
    // No role index (old tests/compositions): preserve the historical admin
    // view instead of hiding every account behind a missing dependency.
    const scope: Visibility = roles === undefined ? ALL_VISIBLE : roles.visibilityOf(session.user, session.isAdmin)
    const visibleOwners: ReadonlySet<string> = scope.all
      ? new Set(records.map(record => record.username))
      : scope.owners
    const ownership = deps.ownership
    let source: SessionListSource | undefined
    try {
      source = deps.sessionSource?.()
    } catch {
      source = undefined
    }
    const probe: SessionListSnapshot = ownership === undefined
      ? { records: [], headers: [], complete: false }
      : await probeSessionItems(source)
    const visibleSessionIds = ownership === undefined
      ? new Set<string>()
      : visibleSessionClosure(visibleOwners, probe.headers, ownership)
    const sessionsByOwner = new Map<string, UserSessionEntry[]>()
    if (ownership !== undefined) {
      for (const item of probe.records) {
        const sessionId = item.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') continue
        if (!visibleSessionIds.has(sessionId)) continue
        const owner = ownership.lookup(sessionId)
        if (owner === undefined || !visibleOwners.has(owner)) continue
        const entry: UserSessionEntry = {
          sessionId,
          updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
          running: item.running === true,
          cwd: typeof item.cwd === 'string' ? item.cwd : '',
        }
        // Optional on the wire: omit it entirely rather than emitting null.
        if (typeof item.title === 'string' && item.title !== '') entry.title = item.title
        const list = sessionsByOwner.get(owner)
        if (list === undefined) sessionsByOwner.set(owner, [entry])
        else list.push(entry)
      }
    }
    // Each account's provisioned default workspace, so the panel can switch the
    // sidebar to that account's view instead of fabricating a session list.
    let workspaceOf = new Map<string, { workspaceId: string, path: string }>()
    try {
      for (const entry of deps.workspacesByUser?.() ?? []) {
        workspaceOf.set(entry.username, { workspaceId: entry.workspaceId, path: entry.path })
      }
    } catch { workspaceOf = new Map() }
    const users: Array<{ username: string; role: Role; sessions: UserSessionEntry[]; workspaceId?: string; workspacePath?: string }> = []
    for (const record of records) {
      if (!scope.all && !scope.sees(record.username)) continue
      const role = roles === undefined
        ? (record.isAdmin ? 'admin' : 'user')
        : roles.roleOf(record.username, record.isAdmin)
      const sessions = sessionsByOwner.get(record.username) ?? []
      sessions.sort((a, b) => b.updatedAt - a.updatedAt)
      const workspace = workspaceOf.get(record.username)
      users.push({
        username: record.username,
        role,
        sessions,
        ...(workspace === undefined ? {} : { workspaceId: workspace.workspaceId, workspacePath: workspace.path }),
      })
    }
    const activeFilter = deps.viewFilterOf?.(session.user) ?? (session.filterUser === undefined ? null : session.filterUser)
    return sendJson(res, 200, { ok: true, complete: ownership !== undefined && probe.complete, filter: activeFilter, users })
  } }

  // Live + persisted "默认用户工作空间" toggle. The /api provisioner reads it
  // per request, so a toggle takes effect immediately (no restart needed).
  const setting = deps.defaultWorkspaceSetting
  const settingRoute: WebRoute | undefined = setting === undefined ? undefined : { kind: 'exact', path: '/api/auth/admin/settings/default-workspace', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    if (req.method === 'GET') return sendJson(res, 200, { enabled: setting.get() })
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readJsonObject(req)
    if (body === null || typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'bad request' })
    setting.set(body.enabled)
    return sendJson(res, 200, { ok: true, enabled: setting.get() })
  } }

  // Live + persisted "remote-web-ui 兼容" toggle. When enabled, dsh-login writes
  // @linxin666/dsh-remote-web-ui's requirePairingForLan to false so non-loopback
  // (public FRP) desktop traffic rides dsh-login's /api channel instead of
  // remote-web-ui's device-pairing gate. onRemoteWebUiApply reports the runtime
  // outcome (ok/skipped/unregistered) so the panel can tell the admin whether
  // the flag actually reached remote-web-ui.
  const remoteSetting = deps.remoteWebUiSetting
  const remoteSettingRoute: WebRoute | undefined = remoteSetting === undefined ? undefined : { kind: 'exact', path: '/api/auth/admin/settings/remote-web-ui-compat', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    if (req.method === 'GET') return sendJson(res, 200, { enabled: remoteSetting.get() })
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readJsonObject(req)
    if (body === null || typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'bad request' })
    remoteSetting.set(body.enabled)
    let applied: CompatApplyResult = 'skipped'
    if (deps.onRemoteWebUiApply !== undefined) applied = await deps.onRemoteWebUiApply(body.enabled)
    return sendJson(res, 200, { ok: true, enabled: remoteSetting.get(), applied })
  } }

  // Live + persisted "侧边栏显示" toggle: whether 用户管理 appears in the settings
  // sidebar. Off hides the section; the admin fallback is the 账户 section,
  // which carries the same switch so the setting is always reachable.
  const sidebarRoute: WebRoute | undefined = sidebarSetting === undefined ? undefined : { kind: 'exact', path: '/api/auth/admin/settings/sidebar', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    if (req.method === 'GET') return sendJson(res, 200, { enabled: sidebarSetting.get() })
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readJsonObject(req)
    if (body === null || typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'bad request' })
    sidebarSetting.set(body.enabled)
    return sendJson(res, 200, { ok: true, enabled: sidebarSetting.get() })
  } }

  // Admin view filter: the sidebar (workspace.follow + list responses) shows
  // only this account until the filter is cleared.
  const viewFilterRoute: WebRoute = { kind: 'exact', path: '/api/auth/admin/view-filter', handler: async (req, res) => {
    if (requireAdmin(deps, req, res) === undefined) return
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readJsonObject(req)
    if (body === null) return sendJson(res, 400, { error: 'bad request' })
    const raw = body.username
    if (raw !== null && raw !== undefined && typeof raw !== 'string') return sendJson(res, 400, { error: 'bad request' })
    const token = extractSessionToken(req.headers.cookie)
    if (token === undefined) return sendJson(res, 401, { error: 'authentication required' })
    const username = typeof raw === 'string' && raw !== '' ? raw : null
    if (username !== null) {
      const accounts = await deps.users.list()
      if (!accounts.some(record => record.username === username)) {
        return sendJson(res, 404, { ok: false, error: { code: 'unknown-user', message: 'unknown user' } })
      }
    }
    if (deps.setViewFilter !== undefined) deps.setViewFilter(session.user, username)
    else deps.store.setFilterUser(token, username)
    return sendJson(res, 200, { ok: true, username })
  } }

  const routes: WebRoute[] = [me, capabilitiesRoute, usersRoute, userPassword, userRemove, userDisable, userSessionsRoute, viewFilterRoute]
  if (hostsRoute !== undefined) routes.push(hostsRoute)
  if (settingRoute !== undefined) routes.push(settingRoute)
  if (remoteSettingRoute !== undefined) routes.push(remoteSettingRoute)
  if (sidebarRoute !== undefined) routes.push(sidebarRoute)
  return routes
}
