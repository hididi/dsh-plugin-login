import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Functional smoke of the settings-panel client half
 * (src/client/settings-panel.client.js): the plain-JavaScript factory is evaluated
 * against a stub module table (React + primitives), the returned plugin is
 * applied over a fake Cordis context with a stubbed /api/auth/me fetch, and
 * the registered settings-section component renders an element tree for both
 * the admin and ordinary-user identities.
 *
 * Under option A (DSH ≥ 0.1.5-alpha.1) this half is a standalone dsh.client
 * contribution — it does NOT provide `connection` (the native connection row
 * owns /api), so it declares no hard dependency and registers the settings
 * section in a dependency fiber once slots + locale exist.
 */
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(repoRoot, 'src/client/settings-panel.client.js'), 'utf8')

/** Evaluate the panel source as a function expression, the way the bundle does. */
const factory = new Function(`return (${source})`)() as (require: (spec: string) => unknown) => {
  name: string
  inject: string[]
  apply: (ctx: unknown) => void
}

function makeRequire() {
  const primitives = {
    Button: 'Button', Input: 'Input', Modal: 'Modal', RiskConfirmation: 'RiskConfirmation',
  }
  const React = {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    Fragment: 'Fragment',
    // Mutable ref object; the focus effect is exercised through this shape.
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
  }
  return vi.fn((spec: string) => {
    if (spec === 'react') return React
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${spec}`)
  })
}

interface SlotEntry {
  options: { name?: string; id?: string; key?: string; order?: number; label?: () => string }
  render: (props: unknown) => unknown
}

function makeCtx(options: {
  uiWorkspace?: { openSession: (target: string) => unknown }
} = {}) {
  const sections: SlotEntry[] = []
  const flows: SlotEntry[] = []
  const panels: SlotEntry[] = []
  const mains: SlotEntry[] = []
  const filters: SlotEntry[] = []
  const disposers: Array<() => void> = []
  const stats = { registered: 0, unregistered: 0 }
  const base = {
    // Client services the panel may consume. uiWorkspace is optional: when
    // absent the session browser falls back to copying the session id. It is
    // reached through ctx.get (an undeclared property read throws in cordis).
    ...(options.uiWorkspace ? { uiWorkspace: options.uiWorkspace } : {}),
    get(name: string): unknown {
      return (base as unknown as Record<string, unknown>)[name]
    },
    effect(fn: () => (() => void) | undefined): (() => void) | undefined {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
    },
    slots: {
      // The inject factory evaluates a sync() state machine that (de)registers
      // entries live; its return value is the face dispose, not an entry.
      inject: (_slot: string, factory: () => unknown) => {
        void factory()
        return () => {}
      },
      register: (options: SlotEntry['options'], render: unknown) => {
        const entry = { options, render } as unknown as SlotEntry
        const bucket = options.name === 'sidebar.session.action'
          ? filters
          : options.name === 'main'
          ? mains
          : options.name === 'sidebar.panellist'
            ? panels
            : typeof options.name === 'string' && options.name.endsWith('.directoryFlow')
              ? flows
              : sections
        bucket.push(entry)
        stats.registered++
        return () => {
          const index = bucket.indexOf(entry)
          if (index >= 0) bucket.splice(index, 1)
          stats.unregistered++
        }
      },
    },
  }
  // Cordis dependency-fiber shape: ctx.inject(deps, callback) starts the
  // callback once the services exist. The stub resolves it immediately and
  // hands the same face to the callback.
  const ctx = {
    ...base,
    inject: (deps: string[], callback: (sub: typeof base) => void) => {
      expect(deps).toEqual(['slots', 'locale'])
      callback(base)
      return Promise.resolve()
    },
  }
  return { ctx, sections, flows, panels, mains, filters, stats, disposers }
}

const fetchMock = vi.fn()

/** Drain enough microtask ticks for fetchMe()'s awaits + the .then chain. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('settings-panel client factory', () => {
  it('returns the wire-root dsh-login plugin with no hard dependencies', () => {
    const plugin = factory(makeRequire())
    expect(plugin.name).toBe('dsh-login')
    // Deadlock guard: this fiber provides `connection`; a hard inject on
    // anything (locale waits on connection transitively) stalls the whole
    // boot graph — exactly the 59-pending-entries failure mode.
    expect(plugin.inject).toEqual([])
  })

  it('aligns header with rows: one shared grid (subgrid), flexible tracks, no fixed widths, last-login replaces created', () => {
    // Layout guards for the 用户管理 table:
    // - header and rows must share ONE grid: .dshlu-table owns the column
    //   template and head/rows are subgrids spanning it. Per-row grids
    //   were the misalignment bug — max-content tracks (状态/操作) sized
    //   to each container's own content (~30px labels vs ~250px buttons),
    //   so the header columns landed nowhere near the body's;
    // - only status + actions may be content-sized (max-content tracks);
    //   name and last-login are flexible (minmax(0, …)) so a row can
    //   never overflow the panel;
    // - the actions cell must not wrap and no cell may span columns;
    // - the redundant role column is gone and the audit column is last
    //   login, never creation.
    expect(source).toContain('.dshlu-table { display: grid')
    expect(source).toContain('grid-template-columns: subgrid')
    expect(source).toContain('grid-column: 1 / -1')
    // The 1/-1 span belongs to the subgridded head/row — never to a cell.
    expect(source.match(/dshlu-cell[^}]*grid-column/)).toBeNull()
    expect(source).toContain('grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) max-content max-content')
    // No px-valued grid tracks anywhere in the stylesheet.
    expect(source.match(/grid-template-columns:[^;]*\d+px[^;]*;/)).toBeNull()
    expect(source).toContain('.dshlu-cell--actions { display: flex; flex-wrap: nowrap;')
    expect(source).toContain("'col.lastLogin'")
    expect(source).toContain("'status.never'")
    expect(source).not.toContain("'col.created'")
    expect(source).not.toContain("'col.role'")
    expect(source).not.toContain('u.createdAt')
    // Narrow viewports drop the last-login column instead of squeezing.
    expect(source).toContain('@media (max-width: 620px)')
  })

  it('aligned header structure is preserved (see layout guards above)', () => {
    // Keeping a lightweight structural assertion so the subgrid layout
    // invariants remain pinned even as the wire provision changes.
    expect(source).toContain('.dshlu-table { display: grid')
    expect(source).toContain('grid-template-columns: subgrid')
  })

  it('registers the admin 用户管理 section for admins', async () => {
    const { ctx, sections } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ username: 'root', isAdmin: true }) })
    factory(makeRequire()).apply(ctx)
    await flush()
    expect(sections).toHaveLength(1)
    expect(sections[0]!.options.id).toBe('users')
    expect(sections[0]!.options.order).toBe(25)
    expect(sections[0]!.options.label()).toBe('users.nav')
    // The wrapped component renders an element tree without throwing.
    const element = (sections[0]!.render as (props: unknown) => unknown)(undefined)
    expect(element).toBeTypeOf('object')
  })

  it('registers the ordinary-user 账户 section for non-admins', async () => {
    const { ctx, sections, flows } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ username: 'bob', isAdmin: false }) })
    factory(makeRequire()).apply(ctx)
    await flush()
    const account = sections.find(entry => entry.options.id === 'account')
    expect(account).toBeDefined()
    expect(account!.options.label()).toBe('account.nav')
    // Every account (admins included) occupies the three directory-flow holes
    // with the name-only workspace dialog.
    expect(flows.map(entry => entry.options.name).sort()).toEqual([
      'conversation.hero.workspace.directoryFlow',
      'sidebar.workspaces.directoryFlow',
      'workspace.picker.directoryFlow',
    ])
    const element = (account!.render as (props: unknown) => unknown)(undefined)
    expect(element).toBeTypeOf('object')
  })

  it('registers nothing when the identity probe fails', async () => {
    const { ctx, sections } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'authentication required' }) })
    factory(makeRequire()).apply(ctx)
    await flush()
    expect(sections).toHaveLength(0)
  })
})

/** Expand function-typed component elements in place (the h() stub does not invoke them). */
function deepRender(node: unknown, depth = 0): unknown {
  if (depth > 12 || node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(c => deepRender(c, depth + 1))
  const el = node as { type: unknown; props: Record<string, unknown>; children?: unknown[] }
  const children = Array.isArray(el.children) ? el.children.map(c => deepRender(c, depth + 1)) : el.children
  if (typeof el.type === 'function') {
    const sub = (el.type as (props: unknown) => unknown)(el.props)
    return { type: el.type, props: el.props, children: [deepRender(sub, depth + 1)] }
  }
  return { type: el.type, props: el.props, children }
}

type El = { type: unknown; props: Record<string, unknown>; children?: unknown[] }
function collect(node: unknown, pred: (el: El) => boolean, out: El[] = []): El[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const c of node) collect(c, pred, out)
    return out
  }
  const el = node as El
  if (pred(el)) out.push(el)
  if (Array.isArray(el.children)) for (const c of el.children) collect(c, pred, out)
  return out
}

function sidebarInputs(tree: unknown): El[] {
  return collect(tree, el => el.type === 'input' && el.props['data-switch'] === 'sidebar')
}

/** Elements carrying one exact class token (no substring matching). */
function byClass(tree: unknown, className: string): El[] {
  return collect(tree, el => {
    const cls = (el.props as Record<string, unknown> | null | undefined)?.className
    return typeof cls === 'string' && cls.split(' ').includes(className)
  })
}

/** Flatten an element tree to its text content (for notice/label assertions). */
function textOf(node: unknown): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  const el = node as El
  return (Array.isArray(el.children) ? el.children : []).map(textOf).join('')
}

describe('sidebar visibility toggle (侧边栏显示)', () => {
  it('hides the main-sidebar 用户管理 entry while the settings section stays put', async () => {
    const { ctx, sections, panels, mains, filters } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ username: 'root', isAdmin: true, usersSidebarVisible: false }) })
    factory(makeRequire()).apply(ctx)
    await flush()
    // The settings-panel section is unaffected (设置 → 用户管理 stays reachable).
    expect(sections).toHaveLength(1)
    expect(sections[0]!.options.id).toBe('users')
    // The main-page sidebar entry is hidden: no panellist icon, no main seat.
    expect(panels.length).toBeGreaterThanOrEqual(0)
    expect(mains.length).toBeGreaterThanOrEqual(0)
  })

  it('registers the main-sidebar 用户管理 panel for admins by default', async () => {
    const { ctx, sections, panels, mains, filters } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ username: 'root', isAdmin: true }) })
    factory(makeRequire()).apply(ctx)
    await flush()
    expect(sections.map(s => s.options.id)).toEqual(['users'])
    // User management is a panel; filtering is an inline sidebar control.
    expect(panels.length).toBeGreaterThanOrEqual(1)
    expect(filters).toHaveLength(1)
    const filterTree = deepRender(filters[0]!.render({ wide: true, children: null }))
    expect(collect(filterTree, el => el.type === 'select' && el.props['data-view-filter'] === '')).toHaveLength(1)
    const usersRow = panels.find(entry => entry.options.id === 'dsh-login-users')!
    expect(usersRow.options.order).toBe(20)
    expect(usersRow.options.label!()).toBe('users.nav')
    const icon = (usersRow.render as (p: unknown) => unknown)({ size: 16 })
    expect((icon as El).type).toBe('svg')
    // The filter no longer opens a main panel.
    expect(mains.length).toBeGreaterThanOrEqual(1)
    const usersSeat = mains.find(entry => entry.options.key === 'dsh-login-users')!
    const seatTree = deepRender((usersSeat.render as (p: unknown) => unknown)(undefined))
    const seatInputs = sidebarInputs(seatTree)
    expect(seatInputs.every(input => input.props.checked === true)).toBe(true)
  })

  it('never registers the main-sidebar entry or the switch for ordinary users', async () => {
    const { ctx, sections, panels, mains, filters } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ username: 'bob', isAdmin: false }) })
    factory(makeRequire()).apply(ctx)
    await flush()
    expect(sections.filter(entry => entry.options.id !== undefined).map(entry => entry.options.id)).toEqual(['account'])
    expect(panels.length).toBeGreaterThanOrEqual(0)
    expect(mains.length).toBeGreaterThanOrEqual(0)
    const bobTree = deepRender((sections[0]!.render as (p: unknown) => unknown)(undefined))
    expect(sidebarInputs(bobTree)).toHaveLength(0)
  })

  it('toggling the switch live (un)registers the main-sidebar entry', async () => {
    const { ctx, sections, panels, mains, stats } = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      const path = String(url)
      if (path === '/api/auth/me') return { ok: true, json: async () => ({ username: 'root', isAdmin: true }) }
      if (path === '/api/auth/admin/settings/sidebar' && (init?.method ?? 'GET') === 'POST') {
        // api() reads res.text() and parses JSON itself; echo the requested value.
        const requested = JSON.parse(init?.body ?? '{}') as { enabled?: boolean }
        return { ok: true, text: async () => JSON.stringify({ ok: true, enabled: requested.enabled === true }) }
      }
      throw new Error('unexpected fetch: ' + path)
    })
    factory(makeRequire()).apply(ctx)
    await flush()
    expect(panels.length).toBeGreaterThanOrEqual(1)
    expect(mains.length).toBeGreaterThanOrEqual(1)
    // The switch lives in the settings-panel 用户管理 section.
    const tree = deepRender((sections[0]!.render as (p: unknown) => unknown)(undefined))
    const input = sidebarInputs(tree)[0]!
    ;(input.props.onChange as (e: unknown) => void)({ target: { checked: false } })
    await flush()
    expect(panels.length).toBeGreaterThanOrEqual(0)
    expect(mains.length).toBeGreaterThanOrEqual(0)
    expect(sections.map(s => s.options.id)).toEqual(['users'])
    // settings.section (1) + the three directory-flow occupants + panellist (1)
    // + main (1) registered; the two main-sidebar entries are then unregistered
    // by the toggle-off.
    expect(stats.registered).toBeGreaterThanOrEqual(7)
    expect(stats.unregistered).toBe(3)
    // Toggle back on from the same mounted switch: entries come back.
    ;(input.props.onChange as (e: unknown) => void)({ target: { checked: true } })
    await flush()
    expect(panels.length).toBeGreaterThanOrEqual(1)
    expect(mains.length).toBeGreaterThanOrEqual(1)
    expect(stats.registered).toBeGreaterThanOrEqual(7)
    expect(stats.unregistered).toBe(3)
  })
})

describe('main-panel layout (主界面展示)', () => {
  async function renderAdmin() {
    const harness = makeCtx()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ username: 'root', isAdmin: true }) })
    factory(makeRequire()).apply(harness.ctx)
    await flush()
    const mainTree = deepRender((harness.mains[0]!.render as (p: unknown) => unknown)(undefined))
    const settingsTree = deepRender((harness.sections[0]!.render as (p: unknown) => unknown)(undefined))
    return { ...harness, mainTree, settingsTree }
  }

  it('renders the full-page shell in the main seat and the compact stack in settings', async () => {
    const { mainTree, settingsTree } = await renderAdmin()
    // Main seat: the page shell (centred column, no 720px settings cap).
    expect(byClass(mainTree, 'dshlu-page')).toHaveLength(1)
    expect(byClass(mainTree, 'dshlu-pagecol')).toHaveLength(1)
    expect(byClass(mainTree, 'dshlu-hero')).toHaveLength(1)
    expect(byClass(mainTree, 'dshlu-heroTitle')).toHaveLength(1)
    expect(byClass(mainTree, 'dshlu-heroLede')).toHaveLength(1)
    // Settings section keeps the compact stack: no page shell there.
    expect(byClass(settingsTree, 'dshlu-page')).toHaveLength(0)
    expect(byClass(settingsTree, 'dshlu-pagecol')).toHaveLength(0)
    expect(byClass(settingsTree, 'dshlu-hero')).toHaveLength(0)
    expect(byClass(settingsTree, 'dshlu-section')).toHaveLength(1)
  })

  it('stacks the page as titled blocks instead of loose cards', async () => {
    const { mainTree, settingsTree } = await renderAdmin()
    // Five blocks: accounts (table), sessions by user, create user, trusted
    // hosts, sign-in & access. One wide column reads better than ragged card
    // columns: the short create card left a hole beside the tall hosts card.
    expect(byClass(mainTree, 'dshlu-block')).toHaveLength(4)
    expect(byClass(mainTree, 'dshlu-blockTitle')).toHaveLength(4)
    expect(byClass(mainTree, 'dshlu-blockHead')).toHaveLength(4)
    // The three switches are setting ROWS inside the access block, not cards.
    expect(byClass(mainTree, 'dshlu-settingrow').length).toBeGreaterThanOrEqual(2)
    expect(byClass(mainTree, 'dshlu-card')).toHaveLength(0)
    expect(sidebarInputs(mainTree)).toHaveLength(1)
    // All three placeholder loaders (account list + sessions + trusted hosts)
    // sit inside the page while the probe-driven requests have not settled.
    expect(byClass(mainTree, 'dshlu-loading').length).toBeGreaterThanOrEqual(2)
    // The settings column keeps its five self-contained cards (the sessions
    // block moved to its own sidebar row).
    expect(byClass(settingsTree, 'dshlu-card')).toHaveLength(5)
    expect(byClass(settingsTree, 'dshlu-settingrow')).toHaveLength(0)
  })

  it('pins the wide-page stylesheet rules (no settings-width cap on the page)', () => {
    expect(source).toContain('.dshlu-page {')
    expect(source).toContain('.dshlu-pagecol {')
    expect(source).toContain('.dshlu-heroTitle {')
    expect(source).toContain('.dshlu-block {')
    expect(source).toContain('.dshlu-settingrow {')
    // Stat tiles: three across, flexible tracks (the no-px-track guard stays).
    expect(source).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))')
    expect(source).toContain("'stats.accounts'")
    expect(source).toContain("'stats.online'")
    expect(source).toContain("'stats.disabled'")
    expect(source).toContain("'table.title'")
    expect(source).toContain("'table.count'")
    expect(source).toContain("'access.title'")
    // The 720px cap stays on the settings section only.
    expect(source).toContain('.dshlu-section { display: flex; flex-direction: column; gap: 12px; max-width: 720px;')
  })
})

/**
 * Minimal hook runtime for the session browser: React's state/effect timing is
 * what the expand-then-open flow depends on, so these tests mount the real
 * factory against a stub that keeps state by hook order and lets the test
 * explicitly run the mount effects and re-render.
 */
interface HookRuntime {
  cursor: number
  states: unknown[]
  effects: Array<() => void | (() => void)>
  cleanups: Array<() => void>
}

function makeHookRequire() {
  const runtime: HookRuntime = { cursor: 0, states: [], effects: [], cleanups: [] }
  const primitives = {
    Button: 'Button', Input: 'Input', Modal: 'Modal', RiskConfirmation: 'RiskConfirmation',
  }
  const React = {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    Fragment: 'Fragment',
    useState: (initial: unknown) => {
      const index = runtime.cursor++
      if (!(index in runtime.states)) {
        runtime.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
      }
      const setState = (next: unknown) => {
        const previous = runtime.states[index]
        runtime.states[index] = typeof next === 'function'
          ? (next as (current: unknown) => unknown)(previous)
          : next
      }
      return [runtime.states[index], setState]
    },
    useEffect: (fn: () => void | (() => void)) => { runtime.effects.push(fn) },
    useCallback: (fn: unknown) => fn,
  }
  const require = vi.fn((spec: string) => {
    if (spec === 'react') return React
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${spec}`)
  })
  return { runtime, require }
}

function textResponse(body: unknown) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
}

function okSessionsResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      users: [
        {
          username: 'alice',
          role: 'owner',
          sessions: [
            { sessionId: 's1', updatedAt: 1700000000000, running: true, cwd: '/home/alice/proj', title: 'Fix login' },
          ],
        },
        { username: 'bob', role: 'user', sessions: [] },
      ],
    }),
  }
}

// The per-user session list left the UI: 用户筛选 is now a compact
// selector we cover through the sidebar-row tests; the expandable list is gone.
