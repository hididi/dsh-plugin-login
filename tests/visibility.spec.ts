import { describe, expect, it } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { MemoryCredentials } from './memory-credentials.ts'
import { UserStore, type UserRecord } from '../src/state/users.ts'
import { RoleIndex } from '../src/state/roles.ts'
import { ALL_VISIBLE, deriveRoles, resolveRole, visibilityOf, type Role } from '../src/policy/visibility.ts'

/** One stored account record (hash/salt are irrelevant to role derivation). */
function record(username: string, isAdmin: boolean, createdAt: number, extra: Partial<UserRecord> = {}): UserRecord {
  return { username, hash: 'hash', salt: 'salt', isAdmin, createdAt, ...extra }
}

/** A real UserStore over the in-memory credentials provider. */
async function storeWith(records: UserRecord[]): Promise<UserStore> {
  const credentials = new MemoryCredentials(undefined, { ROLES_TEST_USERS: JSON.stringify(records) })
  return new UserStore(credentials, credentialRef('ROLES_TEST_USERS'))
}

/** A visibility resolver over an explicit username → role map. */
function scopeFor(username: string, isAdmin: boolean, roles: ReadonlyMap<string, Role>) {
  const role = roles.get(username) ?? 'user'
  return visibilityOf({ username, role: isAdmin ? role : 'user' }, roles)
}

describe('deriveRoles', () => {
  it('makes the earliest-created admin the owner and every other admin a plain admin', () => {
    const roles = deriveRoles([
      record('alice', false, 10),
      record('root', true, 20),
      record('root2', true, 30),
    ])
    expect(roles.get('alice')).toBe('user')
    expect(roles.get('root')).toBe('owner')
    expect(roles.get('root2')).toBe('admin')
    expect(resolveRole([record('root', true, 20)], 'root')).toBe('owner')
    expect(resolveRole([record('root', true, 20)], 'ghost')).toBeUndefined()
  })

  it('breaks an owner tie on the username so the answer is stable', () => {
    const roles = deriveRoles([
      record('zeta', true, 100),
      record('alpha', true, 100),
    ])
    expect(roles.get('alpha')).toBe('owner')
    expect(roles.get('zeta')).toBe('admin')
  })

  it('promotes the next-earliest admin when the owner is deleted', () => {
    const records = [
      record('root', true, 20),
      record('root2', true, 30),
      record('root3', true, 40),
      record('bob', false, 5),
    ]
    expect(deriveRoles(records).get('root')).toBe('owner')
    const afterRemoval = deriveRoles(records.filter(entry => entry.username !== 'root'))
    expect(afterRemoval.get('root2')).toBe('owner')
    expect(afterRemoval.get('root3')).toBe('admin')
    expect(afterRemoval.get('bob')).toBe('user')
  })

  it('derives no owner when no admin exists (fail closed)', () => {
    const roles = deriveRoles([record('alice', false, 1), record('bob', false, 2)])
    expect([...roles.values()]).toEqual(['user', 'user'])
    expect(deriveRoles([]).size).toBe(0)
  })
})

describe('visibilityOf', () => {
  const roles = new Map<string, Role>([
    ['owner', 'owner'],
    ['admin-a', 'admin'],
    ['admin-b', 'admin'],
    ['alice', 'user'],
    ['bob', 'user'],
  ])

  it('gives the owner everything, including another admin’s sessions', () => {
    const scope = visibilityOf({ username: 'owner', role: 'owner' }, roles)
    expect(scope).toBe(ALL_VISIBLE)
    expect(scope.all).toBe(true)
    expect(scope.sees('admin-b')).toBe(true)
    expect(scope.sees('alice')).toBe(true)
    expect(scope.sees('ghost')).toBe(true)
  })

  it('gives an ordinary admin itself plus ordinary users, never another admin or the owner', () => {
    const scope = visibilityOf({ username: 'admin-a', role: 'admin' }, roles)
    expect(scope.all).toBe(false)
    expect([...scope.owners].sort()).toEqual(['admin-a', 'alice', 'bob'])
    expect(scope.sees('admin-a')).toBe(true)
    expect(scope.sees('alice')).toBe(true)
    expect(scope.sees('admin-b')).toBe(false)
    expect(scope.sees('owner')).toBe(false)
    expect(scope.sees(undefined)).toBe(false)
  })

  it('gives an ordinary user only itself', () => {
    const scope = visibilityOf({ username: 'alice', role: 'user' }, roles)
    expect([...scope.owners]).toEqual(['alice'])
    expect(scope.sees('alice')).toBe(true)
    expect(scope.sees('bob')).toBe(false)
    expect(scope.sees(undefined)).toBe(false)
  })
})

describe('RoleIndex', () => {
  it('caches the derived tiers and resolves all three tiers synchronously', async () => {
    const users = await storeWith([
      record('root', true, 10),
      record('root2', true, 20),
      record('alice', false, 30),
    ])
    const roles = new RoleIndex(users)
    await roles.refresh()

    expect(roles.snapshot().owner).toBe('root')
    expect(roles.roleOf('root')).toBe('owner')
    expect(roles.roleOf('root', true)).toBe('owner')
    expect(roles.roleOf('root2')).toBe('admin')
    expect(roles.roleOf('alice')).toBe('user')
    expect(roles.roleOf('alice', false)).toBe('user')
    expect(roles.roleOf('ghost', true)).toBe('user')
    expect(roles.roleOf('')).toBe('user')

    const viewer = roles.viewerOf('root2', true)
    expect(viewer).toEqual({ username: 'root2', role: 'admin' })
    expect(roles.visibilityOf('root', true).all).toBe(true)
    expect([...roles.visibilityOf('root2', true).owners].sort()).toEqual(['alice', 'root2'])
    expect([...roles.visibilityOf('alice', false).owners]).toEqual(['alice'])
  })

  it('derives the owner from stored records only, never from a persisted role field', async () => {
    const records = [record('root', true, 10), record('root2', true, 20)]
    const users = await storeWith(records)
    const roles = new RoleIndex(users)
    await roles.refresh()
    // The credential payload is untouched: no `role` field was added.
    expect(Object.keys((await users.list())[0]!)).not.toContain('role')
    expect(roles.snapshot().roles.get('root')).toBe('owner')
  })

  it('fails closed for every account until the first successful refresh', async () => {
    const users = {
      list: async () => { throw new Error('credentials unavailable') },
    } as unknown as UserStore
    const roles = new RoleIndex(users)
    await roles.refresh()
    expect(roles.snapshot()).toEqual({ roles: new Map(), owner: undefined, refreshedAt: 0 })
    expect(roles.roleOf('root', true)).toBe('user')
    expect(roles.visibilityOf('root', true).all).toBe(false)
    expect([...roles.visibilityOf('root', true).owners]).toEqual(['root'])
  })

  it('keeps the previous snapshot when a later refresh fails', async () => {
    const records = [record('root', true, 10), record('alice', false, 20)]
    let fail = false
    const users = {
      list: async () => {
        if (fail) throw new Error('credentials unavailable')
        return records
      },
    } as unknown as UserStore
    const roles = new RoleIndex(users)
    await roles.refresh()
    const before = roles.snapshot()
    expect(before.owner).toBe('root')
    fail = true
    await roles.refresh()
    expect(roles.snapshot()).toBe(before)
    expect(roles.roleOf('root', true)).toBe('owner')

    fail = false
    await users.list()
    await roles.refresh()
    expect(roles.snapshot().roles.get('root')).toBe('owner')
  })

  it('promotes the next-earliest admin after the owner record disappears', async () => {
    let records = [
      record('root', true, 10),
      record('root2', true, 20),
      record('root3', true, 30),
      record('bob', false, 40),
    ]
    const users = {
      list: async () => records,
    } as unknown as UserStore
    const roles = new RoleIndex(users)
    await roles.refresh()
    expect(roles.visibilityOf('root', true).all).toBe(true)
    expect([...roles.visibilityOf('root2', true).owners].sort()).toEqual(['bob', 'root2'])

    records = records.filter(entry => entry.username !== 'root')
    await roles.refresh()
    expect(roles.snapshot().owner).toBe('root2')
    expect(roles.roleOf('root2', true)).toBe('owner')
    expect(roles.visibilityOf('root2', true).all).toBe(true)
    expect([...roles.visibilityOf('root3', true).owners].sort()).toEqual(['bob', 'root3'])
  })
})

describe('scopeFor helper agreement', () => {
  it('matches the direct visibility derivation for each tier', () => {
    const roles = new Map<string, Role>([['root', 'owner'], ['admin', 'admin'], ['user', 'user']])
    expect(scopeFor('root', true, roles).all).toBe(true)
    expect([...scopeFor('admin', true, roles).owners].sort()).toEqual(['admin', 'user'])
    expect([...scopeFor('user', false, roles).owners]).toEqual(['user'])
  })
})
