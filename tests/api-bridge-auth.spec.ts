import { mkdtempSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import { MemoryCredentials } from './memory-credentials.ts'
import { SessionStore } from '../src/state/session.ts'
import { OwnershipIndex } from '../src/state/ownership.ts'
import { createApiBridgeAuth, type ApiBridgeAuthDeps } from '../src/seam/api-bridge-auth.ts'
import { visibilityOf, type Role } from '../src/policy/visibility.ts'
import * as DshLogin from '../src/index.ts'

/**
 * Minimal stand-ins: the wall reads headers.cookie (+ method/url/body on the
 * POST paths) and writes a response.
 */
interface FakeRequest {
  headers: { cookie?: string }
  method?: string
  url?: string
  setEncoding?(encoding: string): unknown
  [Symbol.asyncIterator]?: () => AsyncIterableIterator<string>
}

function fakeRequest(cookie?: string, opts?: { method?: string; url?: string; body?: string }): FakeRequest {
  const req: FakeRequest = { headers: cookie === undefined ? {} : { cookie } }
  if (opts?.method !== undefined) req.method = opts.method
  if (opts?.url !== undefined) req.url = opts.url
  if (opts?.body !== undefined) {
    const chunk = opts.body
    req.setEncoding = () => req
    req[Symbol.asyncIterator] = async function* () { yield chunk }
  }
  return req
}

/** Plain fake: captures status + body for deny/401 paths (no tee surface). */
function fakeResponse(): { status?: number; body?: string; writeHead(n: number, h?: unknown): unknown; end(b?: string): unknown } {
  const res: { status?: number; body?: string; writeHead(n: number, h?: unknown): unknown; end(b?: string): unknown } = {
    writeHead(n) { res.status = n; return res },
    end(b) { res.body = b ?? ''; return res },
  }
  return res
}

/**
 * Full fake with the ServerResponse surface the response tee wraps. The tee
 * binds the ORIGINAL methods first and replaces them; the bridge (next) then
 * writes through the wrapped ones and flush() replays through the originals.
 */
function fakeTeeResponse(): {
  headersSent: boolean
  status?: number
  headers: Record<string, unknown>
  chunks: string[]
  setHeader(name: string, value: unknown): unknown
  writeHead(n: number, ...rest: unknown[]): unknown
  write(b: unknown): unknown
  end(b?: unknown): unknown
} {
  const res = {
    headersSent: false,
    status: undefined as number | undefined,
    headers: {} as Record<string, unknown>,
    chunks: [] as string[],
    setHeader(name: string, value: unknown) { res.headers[String(name).toLowerCase()] = value; return res },
    writeHead(n: number) { res.status = n; return res },
    write(b: unknown) { res.chunks.push(String(b)); return true },
    end(b?: unknown) { if (b !== undefined) res.chunks.push(String(b)); return res },
  }
  return res
}

const unitOwnershipPath = join(mkdtempSync(join(tmpdir(), 'dsh-bridge-auth-unit-')), 'ownership.json')

function unitDeps(store: SessionStore, overrides: Partial<ApiBridgeAuthDeps> = {}): ApiBridgeAuthDeps {
  return {
    store,
    ownership: new OwnershipIndex(unitOwnershipPath),
    quietDenials: true,
    ...overrides,
  }
}

describe('createApiBridgeAuth (unit)', () => {
  it('admits a request carrying a live dsh_session cookie (calls next)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const next = async () => 'inner'
    const res = fakeResponse()
    const result = await createApiBridgeAuth(unitDeps(store))(fakeRequest(`dsh_session=${token}`) as never, res as never, next)
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })

  it('answers 401 without calling next when the cookie is missing or unknown', async () => {
    const store = new SessionStore(3600)
    const wall = createApiBridgeAuth(unitDeps(store))
    let innerRan = false
    const next = async () => { innerRan = true }

    for (const cookie of [undefined, 'other=1', 'dsh_session=', 'dsh_session=deadbeef']) {
      const res = fakeResponse()
      await wall(fakeRequest(cookie) as never, res as never, next)
      expect(res.status).toBe(401)
      expect(res.body).toBe('unauthorized')
    }
    expect(innerRan).toBe(false)
  })

  it('denies an expired session (fail-closed)', async () => {
    const store = new SessionStore(-1) // negative ttl → already expired
    const { token } = store.create('alice', false)
    const res = fakeResponse()
    await createApiBridgeAuth(unitDeps(store))(fakeRequest(`dsh_session=${token}`) as never, res as never, async () => 'inner')
    expect(res.status).toBe(401)
  })

  it('denies a revoked session — logout actually revokes the bridge', async () => {
    const store = new SessionStore(3600)
    const wall = createApiBridgeAuth(unitDeps(store))
    const { token } = store.create('alice', false)
    const admitted = await wall(fakeRequest(`dsh_session=${token}`) as never, fakeResponse() as never, async () => 'inner')
    expect(admitted).toBe('inner')

    store.revoke(token)
    const res = fakeResponse()
    await wall(fakeRequest(`dsh_session=${token}`) as never, res as never, async () => 'inner')
    expect(res.status).toBe(401)
  })

  it('passes non-POST bridge traffic through (GET/SSE ride the upstream fence)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store))
    const res = fakeResponse()
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'GET', url: '/api/credentials.list' }) as never,
      res as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })

  it('forwards the approval result from a signed-in ordinary user to the native gateway', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store))
    const request = fakeRequest(`dsh_session=${token}`, {
      method: 'POST',
      url: '/api/$events/result',
      body: JSON.stringify({ type: 'client-request', rpcId: 'approval-1', payload: {} }),
    })
    const response = fakeResponse()
    const next = vi.fn(async () => { response.end('handled by gateway') })

    await wall(request as never, response as never, next)

    expect(next).toHaveBeenCalledOnce()
    expect(response.body).toBe('handled by gateway')
  })

  it('requires a live login session to submit an approval result', async () => {
    const wall = createApiBridgeAuth(unitDeps(new SessionStore(3600)))
    const request = fakeRequest(undefined, { method: 'POST', url: '/api/$events/result' })
    const response = fakeResponse()
    const next = vi.fn(async () => {})

    await wall(request as never, response as never, next)

    expect(next).not.toHaveBeenCalled()
    expect(response.status).toBe(401)
  })

  it('quietly denies a non-admin POST to a non-whitelisted endpoint with a wire-correct envelope', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store))
    let innerRan = false
    const res = fakeResponse()
    await wall(
      fakeRequest(`dsh_session=${token}`, {
        method: 'POST',
        url: '/api/credentials.list',
        body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: 'credentials.list', payload: {} }),
      }) as never,
      res as never,
      async () => { innerRan = true },
    )
    expect(innerRan).toBe(false)
    expect(res.status).toBe(200)
    const envelope = JSON.parse(res.body!) as { type?: string; rpcId?: string; result?: { ok?: boolean; error?: { code?: string } } }
    expect(envelope.type).toBe('server-response')
    expect(envelope.rpcId).toBe('rpc-1')
    expect(envelope.result?.ok).toBe(false)
    expect(envelope.result?.error?.code).toBe('forbidden')
  })

  it('answers a plain 403 for denied methods when quietDenials is off', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, { quietDenials: false }))
    const res = fakeResponse()
    await wall(
      fakeRequest(`dsh_session=${token}`, {
        method: 'POST',
        url: '/api/credentials.list',
        body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: 'credentials.list', payload: {} }),
      }) as never,
      res as never,
      async () => 'inner',
    )
    expect(res.status).toBe(403)
  })

  describe('raw upload route (issue #13)', () => {
    const rawOwnershipPath = join(mkdtempSync(join(tmpdir(), 'dsh-raw-upload-')), 'ownership.json')

    const rawWall = (
      store: SessionStore,
      overrides: Partial<ApiBridgeAuthDeps> = {},
    ): ReturnType<typeof createApiBridgeAuth> =>
      createApiBridgeAuth(unitDeps(store, { ownership: new OwnershipIndex(rawOwnershipPath), ...overrides }))

    const uploadUrl = (sessionId?: string): string =>
      sessionId === undefined
        ? '/api/session/uploadFileBinary?name=report.pdf'
        : `/api/session/uploadFileBinary?sessionId=${sessionId}&name=report.pdf`

    it('admits a binary POST into a session the caller owns', async () => {
      const store = new SessionStore(3600)
      const ownership = new OwnershipIndex(rawOwnershipPath)
      ownership.record('sess-alice', 'alice')
      const { token } = store.create('alice', false)
      const wall = rawWall(store, { ownership })
      const res = fakeResponse()

      const result = await wall(
        fakeRequest(`dsh_session=${token}`, { method: 'POST', url: uploadUrl('sess-alice') }) as never,
        res as never,
        async () => 'inner',
      )

      expect(result).toBe('inner')
      expect(res.status).toBeUndefined()
    })

    it("denies a binary POST into another user's session (nothing reaches the service)", async () => {
      const store = new SessionStore(3600)
      const ownership = new OwnershipIndex(rawOwnershipPath)
      ownership.record('sess-bob', 'bob')
      const { token } = store.create('alice', false)
      const wall = rawWall(store, { ownership })
      const res = fakeResponse()
      let reached = false

      await wall(
        fakeRequest(`dsh_session=${token}`, { method: 'POST', url: uploadUrl('sess-bob') }) as never,
        res as never,
        async () => { reached = true },
      )

      expect(reached, 'the foreign upload must never reach the bridge').toBe(false)
      expect(res.status).toBe(403)
      // The raw client only parses JSON bodies, so the denial has to be one.
      const body = JSON.parse(res.body!) as { ok?: boolean; error?: { code?: string; message?: string } }
      expect(body.ok).toBe(false)
      expect(body.error?.code).toBe('forbidden')
    })

    it('denies a binary POST that names no session (400 invalid-arguments)', async () => {
      const store = new SessionStore(3600)
      const { token } = store.create('alice', false)
      const wall = rawWall(store)
      const res = fakeResponse()
      let reached = false

      await wall(
        fakeRequest(`dsh_session=${token}`, { method: 'POST', url: uploadUrl() }) as never,
        res as never,
        async () => { reached = true },
      )

      expect(reached).toBe(false)
      expect(res.status).toBe(400)
      const body = JSON.parse(res.body!) as { ok?: boolean; error?: { code?: string } }
      expect(body.ok).toBe(false)
      expect(body.error?.code).toBe('invalid-arguments')
    })

    it('admits an admin binary POST into an unknown session when no visibility resolver is wired (legacy)', async () => {
      const store = new SessionStore(3600)
      const { token } = store.create('root', true)
      const wall = rawWall(store)
      const res = fakeResponse()

      const result = await wall(
        fakeRequest(`dsh_session=${token}`, { method: 'POST', url: uploadUrl('sess-unknown') }) as never,
        res as never,
        async () => 'inner',
      )

      expect(result).toBe('inner')
      expect(res.status).toBeUndefined()
    })

    it('does not report the raw pathname as an unknown (renamed) wire method', async () => {
      const store = new SessionStore(3600)
      const { token } = store.create('alice', false)
      const seen: string[] = []
      const wall = rawWall(store, { onUnknownMethod: method => seen.push(method) })

      await wall(
        fakeRequest(`dsh_session=${token}`, { method: 'POST', url: uploadUrl('sess-unknown') }) as never,
        fakeResponse() as never,
        async () => 'inner',
      )

      // The route is a raw pathname, not a wire method: the stale-allow-list
      // diagnostic must stay silent for it.
      expect(seen).toEqual([])
    })
  })

  it('admits the methods issue #4 reported as denied (ordinary user, real wire names)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store))
    // The three symptoms: the composer model dialog, the add-workspace picker,
    // and the settings→models provider catalog. Each must reach the inner
    // handler instead of the forbidden envelope.
    for (const endpoint of [
      'models.catalog',
      'directoryPicker.pick',
      'directoryPicker.list',
      'llm.listProviders',
      'llm.discoverModels',
    ]) {
      const res = fakeResponse()
      let innerRan = false
      await wall(
        fakeRequest(`dsh_session=${token}`, {
          method: 'POST',
          url: `/api/${endpoint}`,
          body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: endpoint, payload: {} }),
        }) as never,
        res as never,
        async () => { innerRan = true },
      )
      expect(innerRan, `${endpoint} must be admitted for an ordinary user`).toBe(true)
      expect(res.status).toBeUndefined()
    }
  })

  it('reports an unknown (renamed) method but stays silent for a known admin-only one', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const seen: string[] = []
    const wall = createApiBridgeAuth(unitDeps(store, { onUnknownMethod: method => seen.push(method) }))
    const post = async (endpoint: string): Promise<void> => {
      await wall(
        fakeRequest(`dsh_session=${token}`, {
          method: 'POST',
          url: `/api/${endpoint}`,
          body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: endpoint, payload: {} }),
        }) as never,
        fakeResponse() as never,
        async () => 'inner',
      )
    }
    // `credentials.list` is the 0.3.5 spelling that no longer exists: this is
    // the issue-#4 failure mode, so it must be reported.
    await post('credentials.list')
    // `credentials.describe` is admin-only but *real*: an ordinary denial is the
    // intended boundary and must not spam the log.
    await post('credentials.describe')
    expect(seen).toEqual(['credentials.list'])
  })

  it('falls back to 403 when the denied body cannot yield an rpcId', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store))
    const res = fakeResponse()
    await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/credentials.list', body: 'not-json' }) as never,
      res as never,
      async () => 'inner',
    )
    expect(res.status).toBe(403)
  })

  it('lets an admin POST reach a non-whitelisted endpoint when no visibility resolver is wired (legacy)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('root', true)
    const wall = createApiBridgeAuth(unitDeps(store))
    const res = fakeResponse()
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/terminal.create', body: '{}' }) as never,
      res as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })

  it('records ownership from an admitted non-admin session.create response (tee)', async () => {
    const store = new SessionStore(3600)
    const ownership = new OwnershipIndex(join(mkdtempSync(join(tmpdir(), 'dsh-tee-')), 'ownership.json'))
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership }))
    const res = fakeTeeResponse()

    await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/session.create', body: '{}' }) as never,
      res as never,
      // The bridge answers a wire envelope; the tee must not corrupt it.
      async () => {
        res.setHeader('content-type', 'application/json')
        res.writeHead(200)
        res.end(JSON.stringify({ type: 'server-response', rpcId: 'r', result: { ok: true, value: { sessionId: 's-created' } } }))
        return 'bridged'
      },
    )

    expect(res.status).toBe(200)
    expect(JSON.parse(res.chunks.join(''))).toEqual({ type: 'server-response', rpcId: 'r', result: { ok: true, value: { sessionId: 's-created' } } })
    expect(ownership.lookup('s-created')).toBe('alice')
  })

  it('filters session.list responses down to the owned set (bare controller shape)', async () => {
    const store = new SessionStore(3600)
    const ownership = new OwnershipIndex(join(mkdtempSync(join(tmpdir(), 'dsh-tee-')), 'ownership.json'))
    ownership.record('s-owned', 'alice')
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, {
      ownership,
      ownedProvider: async () => new Set(['s-owned']),
    }))
    const res = fakeTeeResponse()

    await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/session.list', body: '{}' }) as never,
      res as never,
      async () => {
        res.setHeader('content-type', 'application/json')
        res.writeHead(200)
        res.end(JSON.stringify({ items: [{ sessionId: 's-owned' }, { sessionId: 's-other' }] }))
        return 'bridged'
      },
    )

    expect(JSON.parse(res.chunks.join(''))).toEqual({ items: [{ sessionId: 's-owned' }] })
  })

  it('flushes a non-JSON or failing-shape response unchanged (observation never corrupts)', async () => {
    const store = new SessionStore(3600)
    const ownership = new OwnershipIndex(join(mkdtempSync(join(tmpdir(), 'dsh-tee-')), 'ownership.json'))
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, {
      ownership,
      ownedProvider: async () => new Set(['s-owned']),
    }))
    const res = fakeTeeResponse()
    const rawBody = '<html>unexpected</html>'

    await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/session.list', body: '{}' }) as never,
      res as never,
      async () => {
        res.setHeader('content-type', 'text/html')
        res.writeHead(200)
        res.end(rawBody)
        return 'bridged'
      },
    )

    expect(res.chunks.join('')).toBe(rawBody)
  })

  it('records (non-owner-)admin-created sessions too in legacy mode (record-only, no filtering)', async () => {
    const store = new SessionStore(3600)
    const ownership = new OwnershipIndex(join(mkdtempSync(join(tmpdir(), 'dsh-tee-')), 'ownership.json'))
    const { token } = store.create('root', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership }))
    const res = fakeTeeResponse()

    await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/session.create', body: '{}' }) as never,
      res as never,
      async () => {
        res.setHeader('content-type', 'application/json')
        res.writeHead(200)
        res.end(JSON.stringify({ result: { ok: true, value: { sessionId: 's-admin' } } }))
        return 'bridged'
      },
    )

    expect(ownership.lookup('s-admin')).toBe('root')
  })

  it('fires the provisioner on the first admitted non-admin POST (fire-and-forget)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const provisioner = { ensure: vi.fn(async () => {}) }
    const wall = createApiBridgeAuth(unitDeps(store, { provisioner }))
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/api/session.list', body: '{}' }) as never,
      fakeTeeResponse() as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    // The wall does not await ensure (best-effort), so yield a tick first.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(provisioner.ensure).toHaveBeenCalledWith({ username: 'alice', isAdmin: false })
  })

  it('leaves an unrecognized URL alone (no enforcement outside /api/)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store))
    const res = fakeResponse()
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'POST', url: '/other/path', body: '{}' }) as never,
      res as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Three-tier visibility at the bridge wall: the owner keeps the historical
// admin path, an ordinary admin keeps the full method surface but its list
// responses and raw routes are narrowed to its visible owners (itself +
// ordinary users), and an ordinary user keeps its own-only behavior.
// ---------------------------------------------------------------------------

describe('three-tier visibility (bridge wall)', () => {
  const tierRoles = new Map<string, Role>([
    ['owner', 'owner'],
    ['admin-a', 'admin'],
    ['admin-b', 'admin'],
    ['alice', 'user'],
    ['bob', 'user'],
  ])

  const visibilityFor = (username: string, isAdmin: boolean) =>
    visibilityOf({ username, role: isAdmin ? (tierRoles.get(username) ?? 'user') : 'user' }, tierRoles)

  const tierOwnership = (): OwnershipIndex =>
    new OwnershipIndex(join(mkdtempSync(join(tmpdir(), 'dsh-tier-')), 'ownership.json'))

  const post = (token: string, url: string, body = '{}'): FakeRequest =>
    fakeRequest(`dsh_session=${token}`, { method: 'POST', url, body })

  it('filters a non-owner admin’s session.list down to its visible owners', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-owner', 'owner')
    ownership.record('s-admin-a', 'admin-a')
    ownership.record('s-admin-b', 'admin-b')
    ownership.record('s-alice', 'alice')
    const { token } = store.create('admin-a', true)
    const asked: string[][] = []
    const wall = createApiBridgeAuth(unitDeps(store, {
      ownership,
      visibility: visibilityFor,
      visibleOwnedProvider: async (owners) => {
        asked.push([...owners].sort())
        return new Set(['s-admin-a', 's-alice'])
      },
    }))
    const res = fakeTeeResponse()

    await wall(post(token, '/api/session.list'), res as never, async () => {
      res.setHeader('content-type', 'application/json')
      res.writeHead(200)
      res.end(JSON.stringify({ items: [
        { sessionId: 's-owner' },
        { sessionId: 's-admin-b' },
        { sessionId: 's-admin-a' },
        { sessionId: 's-alice' },
      ] }))
      return 'bridged'
    })

    expect(JSON.parse(res.chunks.join(''))).toEqual({ items: [{ sessionId: 's-admin-a' }, { sessionId: 's-alice' }] })
    expect(asked).toEqual([['admin-a', 'alice', 'bob']])
  })

  it('checks a session-log export GET against the caller’s visibility (foreign session denied)', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-admin-a', 'admin-a')
    ownership.record('s-admin-b', 'admin-b')
    const { token } = store.create('admin-a', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))

    const foreign = fakeResponse()
    const blocked = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'GET', url: '/api/session/log/export?sessionId=s-admin-b' }),
      foreign as never,
      async () => 'inner',
    )
    expect(blocked).not.toBe('inner')
    expect(foreign.status).toBe(403)

    const own = fakeResponse()
    const allowed = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'GET', url: '/api/session/log/export?sessionId=s-admin-a' }),
      own as never,
      async () => 'inner',
    )
    expect(allowed).toBe('inner')
    expect(own.status).toBeUndefined()
  })

  it('lets a non-owner admin export an ordinary user’s log', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-alice', 'alice')
    const { token } = store.create('admin-a', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))
    const res = fakeResponse()
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'GET', url: '/api/session/log/export?sessionId=s-alice' }),
      res as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })

  it('lets the owner export any session’s log', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-admin-b', 'admin-b')
    const { token } = store.create('owner', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))
    const res = fakeResponse()
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'GET', url: '/api/session/log/export?sessionId=s-admin-b' }),
      res as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })

  it('keeps an unattributed session’s log readable (predates the ownership index)', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))
    const res = fakeResponse()
    const result = await wall(
      fakeRequest(`dsh_session=${token}`, { method: 'GET', url: '/api/session/log/export?sessionId=s-legacy' }),
      res as never,
      async () => 'inner',
    )
    expect(result).toBe('inner')
    expect(res.status).toBeUndefined()
  })

  it('rewrites a foreign directory path to the caller’s own workspace before dispatch', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, {
      visibility: () => ({ all: false, owners: new Set(['alice']), sees: () => false }),
      workspaceRootOf: () => '/ws/alice',
    }))
    const request = fakeRequest(`dsh_session=${token}`, {
      method: 'POST',
      url: '/api/directoryPicker/list',
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'directoryPicker/list', payload: { args: { path: '/Users/marcos' } } }),
    })
    let forwarded = ''
    const result = await wall(request as never, fakeResponse() as never, async () => {
      for await (const chunk of request as unknown as AsyncIterable<string>) forwarded += chunk
      return 'inner'
    })
    expect(result).toBe('inner')
    expect(JSON.parse(forwarded).payload.args.path).toBe('/ws/alice')
  })

  const workspaceDirs = (): Record<string, string> => ({
    owner: '/ws/owner', 'admin-a': '/ws/admin-a', 'admin-b': '/ws/admin-b',
    alice: '/ws/alice', bob: '/ws/bob',
  })

  const hideInvisible = (dirs: Record<string, string>) =>
    (scope: { sees(username: string | undefined): boolean }): ReadonlySet<string> =>
      new Set(Object.entries(dirs).filter(([username]) => !scope.sees(username)).map(([, dir]) => dir))

  const listDirectories = async (token: string, deps: Parameters<typeof createApiBridgeAuth>[0]) => {
    const wall = createApiBridgeAuth(deps)
    const res = fakeTeeResponse()
    const dirs = workspaceDirs()
    await wall(post(token, '/api/directoryPicker.list'), res as never, async () => {
      res.setHeader('content-type', 'application/json')
      res.writeHead(200)
      res.end(JSON.stringify({
        path: '/ws', home: '/home/x', crumbs: [], truncated: false,
        entries: Object.entries(dirs).map(([name, path]) => ({ name, path, hidden: false })),
      }))
      return 'bridged'
    })
    return JSON.parse(res.chunks.join('')) as { entries: Array<{ name: string }> }
  }

  it('hides other admins’ workspace directories in the chooser (non-owner admin)', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    const { token } = store.create('admin-a', true)
    const body = await listDirectories(token, unitDeps(store, {
      ownership,
      visibility: visibilityFor,
      hiddenWorkspaceDirs: hideInvisible(workspaceDirs()),
    }))
    expect(body.entries.map(entry => entry.name).sort()).toEqual(['admin-a', 'alice', 'bob'])
  })

  it('hides every other account’s directory from an ordinary user', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    const { token } = store.create('alice', false)
    const body = await listDirectories(token, unitDeps(store, {
      ownership,
      visibility: visibilityFor,
      hiddenWorkspaceDirs: hideInvisible(workspaceDirs()),
    }))
    expect(body.entries.map(entry => entry.name)).toEqual(['alice'])
  })

  it('leaves the chooser unfiltered for the owner', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    const { token } = store.create('owner', true)
    const body = await listDirectories(token, unitDeps(store, {
      ownership,
      visibility: visibilityFor,
      hiddenWorkspaceDirs: hideInvisible(workspaceDirs()),
    }))
    expect(body.entries.length).toBe(5)
  })

  it('leaves the owner’s list responses unfiltered (today’s admin path)', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-admin-b', 'admin-b')
    const { token } = store.create('owner', true)
    let providerCalls = 0
    const wall = createApiBridgeAuth(unitDeps(store, {
      ownership,
      visibility: visibilityFor,
      visibleOwnedProvider: async () => { providerCalls += 1; return new Set() },
    }))
    const res = fakeTeeResponse()

    await wall(post(token, '/api/session.list'), res as never, async () => {
      res.setHeader('content-type', 'application/json')
      res.writeHead(200)
      res.end(JSON.stringify({ items: [{ sessionId: 's-admin-b' }, { sessionId: 's-alice' }] }))
      return 'bridged'
    })

    expect(JSON.parse(res.chunks.join(''))).toEqual({ items: [{ sessionId: 's-admin-b' }, { sessionId: 's-alice' }] })
    expect(providerCalls).toBe(0)
  })

  it('keeps full method access for a non-owner admin (no USER_ALLOWED gate)', async () => {
    const store = new SessionStore(3600)
    const { token } = store.create('admin-a', true)
    const wall = createApiBridgeAuth(unitDeps(store, { visibility: visibilityFor }))
    const res = fakeResponse()
    let innerRan = false

    await wall(post(token, '/api/credentials.list'), res as never, async () => { innerRan = true })

    expect(innerRan, 'an admin may call admin-only methods').toBe(true)
    expect(res.status).toBeUndefined()
  })

  it('checks a non-owner admin’s raw routes against the visible scope, not username equality', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-admin-b', 'admin-b')
    ownership.record('s-alice', 'alice')
    const { token } = store.create('admin-a', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))
    const upload = (sessionId: string): string => `/api/session/uploadFileBinary?sessionId=${sessionId}&name=x.bin`

    const denied = fakeResponse()
    let reached = false
    await wall(post(token, upload('s-admin-b')), denied as never, async () => { reached = true })
    expect(reached, 'another admin’s session must never be reachable').toBe(false)
    expect(denied.status).toBe(403)

    const unknown = fakeResponse()
    await wall(post(token, upload('s-unknown')), unknown as never, async () => 'inner')
    expect(unknown.status).toBe(403)

    const allowed = fakeResponse()
    const result = await wall(post(token, upload('s-alice')), allowed as never, async () => 'inner')
    expect(result).toBe('inner')
    expect(allowed.status).toBeUndefined()
  })

  it('records an ordinary admin’s created session under its own username', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    const { token } = store.create('admin-a', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))
    const res = fakeTeeResponse()

    await wall(post(token, '/api/session.create'), res as never, async () => {
      res.setHeader('content-type', 'application/json')
      res.writeHead(200)
      res.end(JSON.stringify({ result: { ok: true, value: { sessionId: 's-admin-created' } } }))
      return 'bridged'
    })

    expect(ownership.lookup('s-admin-created')).toBe('admin-a')
  })

  it('falls back to the sidecar closure when the visible probe is unavailable', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-admin-a', 'admin-a')
    ownership.record('s-alice', 'alice')
    ownership.record('s-admin-b', 'admin-b')
    const { token } = store.create('admin-a', true)
    const wall = createApiBridgeAuth(unitDeps(store, { ownership, visibility: visibilityFor }))
    const res = fakeTeeResponse()

    await wall(post(token, '/api/session.list'), res as never, async () => {
      res.setHeader('content-type', 'application/json')
      res.writeHead(200)
      res.end(JSON.stringify({ items: [
        { sessionId: 's-admin-a' },
        { sessionId: 's-admin-b' },
        { sessionId: 's-alice' },
      ] }))
      return 'bridged'
    })

    expect(JSON.parse(res.chunks.join(''))).toEqual({ items: [{ sessionId: 's-admin-a' }, { sessionId: 's-alice' }] })
  })

  it('leaves ordinary-user filtering unchanged', async () => {
    const store = new SessionStore(3600)
    const ownership = tierOwnership()
    ownership.record('s-alice', 'alice')
    ownership.record('s-bob', 'bob')
    const { token } = store.create('alice', false)
    const wall = createApiBridgeAuth(unitDeps(store, {
      ownership,
      visibility: visibilityFor,
      ownedProvider: async () => new Set(['s-alice']),
    }))
    const res = fakeTeeResponse()

    await wall(post(token, '/api/session.list'), res as never, async () => {
      res.setHeader('content-type', 'application/json')
      res.writeHead(200)
      res.end(JSON.stringify({ items: [{ sessionId: 's-alice' }, { sessionId: 's-bob' }] }))
      return 'bridged'
    })

    expect(JSON.parse(res.chunks.join(''))).toEqual({ items: [{ sessionId: 's-alice' }] })
  })
})

// ---------------------------------------------------------------------------
// Full-composition wiring: dsh-login registers the wall on the shared
// `connection/request` waterfall. There is no connection row in this test
// composition, so the test itself emits the event exactly like the native
// /api route handler does (webCtx.waterfall('connection/request', req, res,
// () => bridge(...))) and observes admit/veto.
// ---------------------------------------------------------------------------

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function loadComposition(apiBridgeAuth: boolean): Promise<{ port: number }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-bridge-auth-'))
  const dist = join(root, 'dist')
  await mkdir(dist, { recursive: true })
  const distIndex = join(dist, 'index.html')
  await writeFile(distIndex, '<html><body>shell</body></html>')
  const dataDir = join(root, 'data')
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    "- id: login",
    "  name: 'dsh-plugin-login'",
    '  config:',
    '    password: DSH_LOGIN_PASSWORD',
    `    distIndex: '${distIndex}'`,
    `    dataDir: '${dataDir}'`,
    '    sessionTtl: 3600',
    '    enabled: true',
    `    apiBridgeAuth: ${String(apiBridgeAuth)}`,
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-host-webserver', HttpServer],
    ['dsh-plugin-login', DshLogin],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  await context.plugin(MemoryCredentials)
  return { port: context.webServer.port }
}

async function setupAdmin(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/api/auth/setup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 's3cret' }),
  })
  if (res.status !== 200) throw new Error(`setup failed: ${String(res.status)}`)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

/**
 * Emit `connection/request` exactly like the native /api route handler
 * (`webCtx.waterfall('connection/request', req, res, () => bridge(...))`) and
 * return both the waterfall result and the fake response so tests can observe
 * the wall's 401.
 */
function emitBridgeRequest(cookie: string | undefined, next: () => Promise<unknown>): { result: Promise<unknown>; res: ReturnType<typeof fakeResponse> } {
  const req = fakeRequest(cookie)
  const res = fakeResponse()
  const events = context as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }
  return { result: events.waterfall('connection/request', req, res, next), res }
}

describe('dsh-login /api bridge auth wall (full composition)', () => {
  it('admits bridged requests of a logged-in user and vetoes anonymous ones', { timeout: 60_000 }, async () => {
    const { port } = await loadComposition(true)
    const cookie = await setupAdmin(port)

    // A logged-in session rides the bridge (inner = the native bridge).
    const inner = async () => 'bridged'
    await expect(emitBridgeRequest(cookie, inner).result).resolves.toBe('bridged')

    // No cookie: the wall answers 401 and the bridge never runs.
    let innerRan = false
    const spyInner = async () => { innerRan = true }
    const anonymous = emitBridgeRequest(undefined, spyInner)
    await expect(anonymous.result).resolves.toBeUndefined()
    expect(innerRan).toBe(false)
    expect(anonymous.res.status).toBe(401)

    // Logout: the same cookie that was admitted is now vetoed.
    await fetch(`http://127.0.0.1:${String(port)}/api/auth/logout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}',
    })
    let innerRanAfterLogout = false
    const afterLogout = emitBridgeRequest(cookie, async () => { innerRanAfterLogout = true })
    await expect(afterLogout.result).resolves.toBeUndefined()
    expect(innerRanAfterLogout).toBe(false)
    expect(afterLogout.res.status).toBe(401)
  })

  it('is absent when apiBridgeAuth is off (the bridge inner runs unauthenticated)', { timeout: 60_000 }, async () => {
    await loadComposition(false)
    const inner = async () => 'bridged'
    const { result } = emitBridgeRequest(undefined, inner)
    await expect(result).resolves.toBe('bridged')
  })

  it('publishes the ownership sidecar as the dshLoginOwnership service', { timeout: 60_000 }, async () => {
    await loadComposition(true)
    const ownership = (context as unknown as { get(key: string): unknown }).get('dshLoginOwnership')
    expect(ownership).toBeDefined()
    expect((ownership as { lookup(id: string): string | undefined }).lookup('anything')).toBeUndefined()
  })
})
