import { describe, expect, it } from 'vitest'
import { OwnershipIndex } from '../src/state/ownership.ts'
import {
  extractSessionItems,
  extractSessionRecords,
  ownedSessionClosure,
  probeOwnedSessionIds,
  probeSessionItems,
  probeVisibleSessionIds,
  visibleSessionClosure,
  type SessionListSource,
} from '../src/policy/bridge-list-filter.ts'
import { tmpFile } from './helpers.ts'

/** A gateway stand-in answering session.list with one canned value. */
function fakeGateway(value: unknown): SessionListSource {
  return {
    async invoke() {
      return value
    },
  }
}

describe('visibleSessionClosure', () => {
  it('attributes a lineage child to its parent’s owner, not to a seed name', () => {
    const ownership = new OwnershipIndex(tmpFile())
    ownership.record('s-alice', 'alice')
    ownership.record('s-bob', 'bob')
    const items = [
      { sessionId: 's-alice' },
      { sessionId: 's-bob' },
      { sessionId: 's-bob-child', parentSessionId: 's-bob' },
      { sessionId: 's-bob-grandchild', parentSessionId: 's-bob-child' },
    ]
    const visible = visibleSessionClosure(new Set(['alice', 'bob']), items, ownership)
    expect([...visible].sort()).toEqual(['s-alice', 's-bob', 's-bob-child', 's-bob-grandchild'])
    expect(ownership.lookup('s-bob-child')).toBe('bob')
    expect(ownership.lookup('s-bob-grandchild')).toBe('bob')
  })

  it('never includes a non-visible owner’s direct sessions or lineage', () => {
    const ownership = new OwnershipIndex(tmpFile())
    ownership.record('s-alice', 'alice')
    ownership.record('s-admin', 'admin-b')
    const items = [
      { sessionId: 's-alice' },
      { sessionId: 's-admin' },
      { sessionId: 's-admin-child', parentSessionId: 's-admin' },
    ]
    const visible = visibleSessionClosure(new Set(['alice']), items, ownership)
    expect([...visible]).toEqual(['s-alice'])
    expect(ownership.lookup('s-admin-child')).toBeUndefined()
  })

  it('keeps the single-owner wrapper behavior unchanged', () => {
    const ownership = new OwnershipIndex(tmpFile())
    ownership.record('s-alice', 'alice')
    ownership.record('s-bob', 'bob')
    const closure = ownedSessionClosure('alice', [{ sessionId: 's-alice' }, { sessionId: 's-bob' }], ownership)
    expect([...closure]).toEqual(['s-alice'])
  })
})

describe('session.list probes', () => {
  it('keeps the raw item fields while deriving headers', () => {
    const value = {
      result: {
        ok: true,
        value: {
          items: [
            { sessionId: 's-1', parentSessionId: 'p-1', updatedAt: 7, running: true, cwd: '/w', title: 't' },
            { sessionId: 's-2', updatedAt: 8 },
          ],
        },
      },
    }
    expect(extractSessionRecords(value)).toEqual([
      { sessionId: 's-1', parentSessionId: 'p-1', updatedAt: 7, running: true, cwd: '/w', title: 't' },
      { sessionId: 's-2', updatedAt: 8 },
    ])
    expect(extractSessionItems(value)).toEqual([
      { sessionId: 's-1', parentSessionId: 'p-1' },
      { sessionId: 's-2' },
    ])
    expect(extractSessionRecords({ items: [{ sessionId: '' }] })).toBeUndefined()
    expect(extractSessionRecords({ nope: true })).toBeUndefined()
  })

  it('reports complete:false for a missing gateway, a failed call, or an unknown shape', async () => {
    await expect(probeSessionItems(undefined)).resolves.toEqual({ records: [], headers: [], complete: false })
    await expect(probeSessionItems({ invoke: async () => { throw new Error('down') } })).resolves.toEqual({ records: [], headers: [], complete: false })
    await expect(probeSessionItems(fakeGateway({ unexpected: true }))).resolves.toEqual({ records: [], headers: [], complete: false })
  })

  it('probes a visible-owner set and still answers from the sidecar when the gateway fails', async () => {
    const ownership = new OwnershipIndex(tmpFile())
    ownership.record('s-alice', 'alice')
    ownership.record('s-bob', 'bob')

    const probed = await probeVisibleSessionIds(new Set(['alice', 'bob']), ownership, fakeGateway({
      items: [
        { sessionId: 's-alice' },
        { sessionId: 's-bob' },
        { sessionId: 's-bob-child', parentSessionId: 's-bob' },
      ],
    }))
    expect([...probed].sort()).toEqual(['s-alice', 's-bob', 's-bob-child'])
    expect(ownership.lookup('s-bob-child')).toBe('bob')

    const degraded = await probeVisibleSessionIds(new Set(['alice']), ownership, undefined)
    expect([...degraded]).toEqual(['s-alice'])
  })

  it('keeps the single-owner probe wrapper behavior unchanged', async () => {
    const ownership = new OwnershipIndex(tmpFile())
    ownership.record('s-alice', 'alice')
    ownership.record('s-bob', 'bob')
    await expect(probeOwnedSessionIds('alice', ownership, undefined)).resolves.toEqual(new Set(['s-alice']))
  })
})
