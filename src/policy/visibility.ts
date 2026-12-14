/**
 * Role tiers and session visibility.
 *
 * dsh-login has always had two roles (`isAdmin`). This module adds the third
 * tier the deployment needs:
 *
 *  - `owner` — the FIRST admin account (earliest `createdAt` among the admins).
 *    Sees every session of every account, including other admins'.
 *  - `admin` — every other admin. Sees its own sessions plus those of all
 *    ordinary users; it must NOT see another admin's sessions (or the owner's).
 *  - `user` — an ordinary account. Sees only its own sessions.
 *
 * Deriving the owner from the stored records (instead of a new persisted flag)
 * keeps the credential payload backward compatible: no migration, no new field
 * that an older build would strip. The consequence — deleting the owner
 * promotes the next-earliest admin — is intentional and documented.
 *
 * Everything here is pure: the seams consult it through the small synchronous
 * RoleIndex cache (`src/state/roles.ts`) because `dispatchRpc` cannot await.
 */

import type { UserRecord } from '../state/users.ts'

/** One account's tier. */
export type Role = 'owner' | 'admin' | 'user'

/** The authenticated caller a seam resolves before deciding. */
export interface Viewer {
  readonly username: string
  readonly role: Role
}

/** Which accounts' sessions a viewer may see. */
export interface Visibility {
  /** True for the owner: no filtering at all. */
  readonly all: boolean
  /** Accounts whose sessions are visible; empty when `all`. */
  readonly owners: ReadonlySet<string>
  /** Whether one owner name is visible to this viewer. */
  sees(owner: string | undefined): boolean
}

/** Everything visible: the owner's scope (and the pre-existing admin behavior). */
export const ALL_VISIBLE: Visibility = {
  all: true,
  owners: new Set<string>(),
  sees: () => true,
}

/**
 * Derive every account's role from the user records.
 *
 * The owner is the admin with the smallest `createdAt`; ties break on the
 * username so the answer is stable for records written in the same millisecond.
 * @param records - the stored user records.
 * @returns username → role for every record.
 */
export function deriveRoles(records: readonly UserRecord[]): Map<string, Role> {
  const roles = new Map<string, Role>()
  let owner: UserRecord | undefined
  for (const record of records) {
    if (record.isAdmin !== true) {
      roles.set(record.username, 'user')
      continue
    }
    if (owner === undefined
      || record.createdAt < owner.createdAt
      || (record.createdAt === owner.createdAt && record.username < owner.username)) {
      owner = record
    }
    roles.set(record.username, 'admin')
  }
  if (owner !== undefined) roles.set(owner.username, 'owner')
  return roles
}

/**
 * Resolve one account's role.
 * @param records - the stored user records.
 * @param username - the account to look up.
 * @returns its role, or `undefined` when the account is unknown.
 */
export function resolveRole(records: readonly UserRecord[], username: string): Role | undefined {
  return deriveRoles(records).get(username)
}

/**
 * Build the visibility scope of one viewer.
 *
 * A plain admin's set is computed from the records it was given, so an account
 * created after the scope was built is not visible until the cache refreshes —
 * fail-closed, never the other way around.
 * @param viewer - the authenticated caller.
 * @param roles - username → role for the deployment's accounts.
 * @returns the scope the seams filter with.
 */
export function visibilityOf(viewer: Viewer, roles: ReadonlyMap<string, Role>): Visibility {
  if (viewer.role === 'owner') return ALL_VISIBLE
  const owners = new Set<string>([viewer.username])
  if (viewer.role === 'admin') {
    for (const [username, role] of roles) {
      if (role === 'user') owners.add(username)
    }
  }
  return {
    all: false,
    owners,
    sees: (owner: string | undefined) => owner !== undefined && owners.has(owner),
  }
}
