/**
 * Synchronous role cache for the dispatch/bridge seams.
 *
 * `src/policy/visibility.ts` derives the tiers from the stored user records,
 * but `dispatchRpc` cannot await a credential read: the gateway calls it from a
 * synchronous property read inside a request's hot path. This index is the
 * async→sync bridge — it snapshots the derived roles on login/admin mutations
 * and on boot, and the seams consult that snapshot synchronously.
 *
 * Fail-closed rules:
 *
 *  - an account missing from the snapshot is an ordinary `user` (never
 *    `admin`/`owner`), so a failed or not-yet-finished refresh can only hide
 *    sessions, never reveal another admin's;
 *  - a failed refresh keeps the previous snapshot instead of clearing it (a
 *    transient credential error must not demote the owner mid-flight);
 *  - a session carrying `isAdmin: false` is never treated as admin/owner even
 *    when the snapshot still calls it one (revocation/disable cannot leave a
 *    stale promotion behind).
 *
 * The owner is derived, never persisted: the earliest-created admin account is
 * the owner, so deleting it promotes the next-earliest admin on the next
 * refresh. That keeps the `${password}_USERS` credential payload backward
 * compatible (no new field, no migration).
 */
import type { UserStore, UserRecord } from './users.ts'
import { deriveRoles, visibilityOf as scopeOf, type Role, type Viewer, type Visibility } from '../policy/visibility.ts'

/** One immutable role snapshot. `refreshedAt === 0` means "never loaded". */
export interface RoleSnapshot {
  /** username → role for every account known at refresh time. */
  readonly roles: ReadonlyMap<string, Role>
  /** The derived owner (earliest admin), when the deployment has one. */
  readonly owner: string | undefined
  /** Epoch ms of the last successful refresh; 0 before the first one. */
  readonly refreshedAt: number
}

/**
 * Accept only records the role derivation can trust: a non-empty username and
 * a numeric creation stamp. A record without a usable `createdAt` sorts after
 * every dated admin (it must never win the owner derivation by accident).
 */
function normalize(records: readonly UserRecord[]): UserRecord[] {
  const normalized: UserRecord[] = []
  for (const record of records) {
    if (typeof record !== 'object' || record === null) continue
    if (typeof record.username !== 'string' || record.username === '') continue
    const createdAt = Number.isFinite(record.createdAt) ? record.createdAt : Number.POSITIVE_INFINITY
    normalized.push({ ...record, createdAt })
  }
  return normalized
}

/** Build a snapshot from normalized records. */
function snapshotOf(records: readonly UserRecord[]): RoleSnapshot {
  const roles = deriveRoles(records)
  let owner: string | undefined
  for (const [username, role] of roles) {
    if (role === 'owner') {
      owner = username
      break
    }
  }
  return { roles, owner, refreshedAt: Date.now() }
}

/**
 * Role cache over the credential-backed user store. One instance lives on the
 * plugin fiber; `index.ts` refreshes it on boot and after every account
 * mutation (login/setup, admin create/remove/password/disable).
 */
export class RoleIndex {
  private current: RoleSnapshot = { roles: new Map<string, Role>(), owner: undefined, refreshedAt: 0 }

  constructor(private readonly users: UserStore) {}

  /**
   * Re-read the user records and replace the snapshot. Never throws: a failed
   * read keeps the previous snapshot (fail closed for newly seen accounts,
   * which stay `user` until a later refresh succeeds).
   */
  async refresh(): Promise<void> {
    let records: readonly UserRecord[]
    try {
      records = await this.users.list()
    } catch {
      return
    }
    this.current = snapshotOf(normalize(records))
  }

  /**
   * Resolve one account's tier from the current snapshot.
   * @param username - the account to look up.
   * @param isAdmin - the live session's admin bit, when the caller has one.
   *   `false` demotes a stale admin/owner; it can never promote.
   * @returns the tier; unknown accounts and empty names are `user`.
   */
  roleOf(username: string, isAdmin?: boolean): Role {
    if (username === '') return 'user'
    if (isAdmin === false) return 'user'
    return this.current.roles.get(username) ?? 'user'
  }

  /**
   * The viewer record a seam resolves before deciding.
   * @param username - the authenticated account.
   * @param isAdmin - the live session's admin bit.
   * @returns the viewer with its derived tier.
   */
  viewerOf(username: string, isAdmin?: boolean): Viewer {
    return { username, role: this.roleOf(username, isAdmin) }
  }

  /**
   * The scope a seam filters with.
   * @param username - the authenticated account.
   * @param isAdmin - the live session's admin bit.
   * @returns the visible-owners scope for that viewer.
   */
  visibilityOf(username: string, isAdmin?: boolean): Visibility {
    return scopeOf(this.viewerOf(username, isAdmin), this.current.roles)
  }

  /**
   * Load the snapshot if it was never refreshed. Boot-time refresh is
   * fire-and-forget and can lose a race with the credential service, which
   * left the cache empty — nobody was the owner and every filtered list
   * collapsed to zero rows. Async seams await this before deciding.
   */
  async ensureLoaded(): Promise<void> {
    if (this.current.refreshedAt !== 0) return
    await this.refresh()
  }

  /** The current snapshot (replaced, never mutated, by `refresh`). */
  snapshot(): RoleSnapshot {
    return this.current
  }
}
