// @vitest-environment jsdom
import { act, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { ApiError, caller, usePoll } from '../src/client/api.ts'
import { apply } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { SettingsSchema } from '../src/policy.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Entry = { options: { name: string; id?: string; key?: string; order?: number; locale?: string; label?: () => string }; component: ComponentType<Record<string, unknown>> }
const t = ((key: keyof typeof zh, params?: Record<string, unknown>) => (zh[key] ?? key).replace(/\{(\w+)\}/g,
  (source, name: string) => params?.[name] === undefined ? source : String(params[name]))) as never
const disposers: (() => void)[] = []
function fixture(listed: string[], initial?: string) {
  const subscribers = new Set<() => void>()
  let mounted = initial
  const select = (id: string | undefined) => { mounted = id; for (const listener of subscribers) listener() }
  const entries: Entry[] = []
  const dictionaries: Record<string, unknown> = {}
  const ctx = {
    slots: { inject: (_name: string, register: () => void) => register(), register: (options: Entry['options'], component: Entry['component']) => { entries.push({ options, component }); return () => {} } },
    locale: { register: (ns: string, value: unknown) => { dictionaries[ns] = value; return () => {} }, bind: () => t },
    effect: (effect: () => unknown) => { const dispose = effect(); if (typeof dispose === 'function') disposers.push(() => dispose()) },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: Object.fromEntries(listed.map(id => [id, {}])) }) }, refresh: vi.fn(async () => {}) },
    uiWorkspace: { openSession: vi.fn() },
    sidebarRight: { mounted: { getSnapshot: () => mounted,
      subscribe: (listener: () => void) => { subscribers.add(listener); return () => subscribers.delete(listener) } }, openContent: vi.fn() },
    sidebarRightTabs: { register: () => () => {} },
    actionCards: { register: () => () => {} },
    layout: { selectPanel: vi.fn() },
    // Omit config form service so Deployment renders read-only.
    get: () => undefined,
  }
  apply(ctx as never)
  const entry = (name: string) => entries.find(item => item.options.name === name)!
  return { ctx, entries, dictionaries, entry, select, main: entry('main'), nav: entry('sidebar.panellist') }
}
async function render(entry: Entry, props: Record<string, unknown>) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(<entry.component {...props} />) })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { container, dispose: () => { act(() => { root.unmount() }); container.remove() } }
}
const openMaster = async (container: HTMLElement) => {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === zh.openMaster)!
  await act(async () => { button.click() })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const serve = (projectId?: string) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
  if (path === 'overview') return Response.json({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 3, idle: 0 }, flow: { triggers: 0, filtered: 0, judged: 0, accepted: 0, evaluating: 0 }, policyVersion: 'v' })
  if (path === 'state') return Response.json({ projectId, masterId: 'master', settings: SettingsSchema.parse({}), revisions: { policy: 0, eval: 0, executor: 0 }, sources: [], policy_version: 'v', health: {}, outgoing: [], load: { running: 0, queued: 0 },
    setup: { machine: { stateDir: '/srv/state', worktreeRoot: '/srv/state/worktrees', blockedCommands: [], promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }, problem: null, feishuProblem: null, accounts: null } })
  return Response.json({ error: 'unavailable' }, { status: 503 })
}))
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); vi.unstubAllGlobals() })

it('registers a localized main panel, sidebar entry and Plugin Manager row page, and no settings section', () => {
  const { entries, dictionaries, main, nav } = fixture([])
  expect(entries.filter(entry => entry.options.name === 'main').map(entry => entry.options.key)).toEqual(['dsh-superagent'])
  expect(entries.some(entry => entry.options.name.startsWith('sidebar.workspaces'))).toBe(false)
  expect(entries.find(entry => entry.options.name === 'plugins.row.config')?.options).toMatchObject({ key: 'dsh-superagent#dsh-superagent', locale: 'dshSuperagent' })
  expect(Object.keys(dictionaries)).toEqual(['dshSuperagent'])
  expect(main.options).toMatchObject({ key: 'dsh-superagent', locale: 'dshSuperagent' })
  expect(nav.options).toMatchObject({ id: 'dsh-superagent', order: 10, locale: 'dshSuperagent' })
  expect(nav.options.label?.()).toBe(zh.panel)
})

it('opens the current project Plan in the native right sidebar without taking over the chat', async () => {
  let switching = false
  serveConversation(({ path }) => path === 'runtime' && switching ? Response.json({ projectId: 'alpha', reason: 'switching' }) : undefined)
  const { ctx, entry } = fixture(['hub'], 'hub')
  const toolbar = entry('conversation.header.leading')
  expect(toolbar, 'The native conversation header must have the project contribution').toBeDefined()
  const view = await render(toolbar, { sessionId: 'hub', useSessionAccess: () => true })
  try {
    expect(view.container.textContent).toContain('org/alpha')
    expect(view.container.textContent).toContain('2 执行中 · 1 待你处理')
    const dag = [...view.container.querySelectorAll('button')].find(item => item.textContent === '打开右侧 Plan DAG')!
    await act(async () => dag.click())
    expect(ctx.sidebarRight.openContent).toHaveBeenCalledWith('superagent-plan', { projectId: 'alpha', planId: 'plan-a' }, expect.anything())
    switching = true
    await act(async () => dag.click())
    expect(ctx.sidebarRight.openContent).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).not.toContain('org/alpha')
  } finally { view.dispose() }
})

type Conversation = ApiResponse<'GET project/conversation'>
function serveConversation(extend?: (request: { path: string; init?: RequestInit }) => Response | undefined, extra?: () => Partial<Conversation>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    const response = extend?.({ path, init })
    if (response) return response
    if (path === 'runtime') return Response.json({ projectId: 'alpha', status: 'ready', reason: null })
    if (path === 'state') return Response.json({ projectId: 'alpha', masterId: 'hub' })
    if (path === 'hub/conversation') return Response.json({ target: null })
    if (path === 'project/conversation') {
      expect(new Headers(init?.headers).get('x-orchestrator-project-id')).toBe('alpha')
      return Response.json({ projectId: 'alpha', repository: 'org/alpha', hubSessionId: 'hub',
        stage: 'execution', planId: 'plan-a', running: 2, awaitingHuman: 1, credentials: [], quotas: [],
        workers: [{ sessionId: 'worker-a', ticketId: 'ticket-a', title: 'Backend contract', state: 'attention', planId: 'plan-a', nodeId: 'backend' }],
        ...extra?.() })
    }
    throw new Error(`Unexpected request: ${path}`)
  }))
}

it('opens a Worker hover shortcut only after its native Session mounts and never marks an unrelated row', async () => {
  serveConversation()
  const { ctx, entry, select } = fixture(['hub', 'worker-a', 'unrelated'], 'hub')
  const header = await render(entry('conversation.header.leading'), { useSessionAccess: () => true })
  const hover = entry('sidebar.session.row.hover')
  const authorized = () => true
  const foreign = await render(hover, { sessionId: 'unrelated', useSessionAccess: authorized })
  const denied = await render(hover, { sessionId: 'worker-a', useSessionAccess: () => false })
  const worker = await render(hover, { sessionId: 'worker-a', useSessionAccess: authorized })
  try {
    expect(foreign.container.textContent).toBe('')
    expect(denied.container.textContent).toBe('')
    expect(worker.container.textContent).toContain('Backend contract · 待处理')
    const open = worker.container.querySelector('button')!
    await act(async () => open.click())
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('worker-a')
    expect(ctx.sidebarRight.openContent).not.toHaveBeenCalled()
    act(() => { select('unrelated'); select('worker-a') })
    expect(ctx.sidebarRight.openContent).not.toHaveBeenCalled()
    act(() => select('hub'))
    await act(async () => open.click())
    await act(async () => { select(undefined); select('worker-a') })
    expect(ctx.sidebarRight.openContent).toHaveBeenCalledExactlyOnceWith('superagent-plan',
      { projectId: 'alpha', planId: 'plan-a', nodeId: 'backend' }, expect.anything())
  } finally { worker.dispose(); denied.dispose(); foreign.dispose(); header.dispose() }
})

it('uses only the scoped credential verifier and keeps the card visible until a successful verification', async () => {
  type Credential = Conversation['credentials'][number]
  const credential: Credential = { id: 'action-a', projectId: 'alpha', planId: 'plan-a', nodeId: 'backend', ticketId: 'ticket-a',
    title: 'Backend contract', credentialId: 'test-account', occurrence: 0, affectedNodes: ['backend'],
    configuration: '/orchestrator/api/attention/credentials/action-a', providerUrl: 'https://keys.example.test/test-account',
    verifierConfigured: true, status: 'awaiting', verification: 'not-checked' }
  const checked = vi.fn()
  serveConversation(({ path, init }) => {
    if (!path.startsWith('attention/credentials/')) return undefined
    expect(new Headers(init?.headers).get('x-orchestrator-project-id')).toBe('alpha')
    if (path.endsWith('/verify')) {
      checked(init?.method, init?.body)
      if (checked.mock.calls.length === 1) credential.verification = 'failed'
      else { credential.verification = 'passed'; credential.status = 'verified' }
    }
    return Response.json(credential)
  }, () => ({ credentials: credential.status === 'verified' ? [] : [credential] }))
  const { entry } = fixture(['hub'], 'hub')
  const useChat = (select: (snapshot: unknown) => unknown) => select({ timeline: { turnOrder: [1, 2],
    turns: new Map([[1, { status: 'closed' }], [2, { status: 'closed' }]]) } })
  const tail = entry('conversation.chat.turnTail')
  const old = await render(tail, { sessionId: 'hub', turn: { turn: 1 }, useChat, useSessionAccess: () => true })
  const view = await render(tail, { sessionId: 'hub', turn: { turn: 2 }, useChat, useSessionAccess: () => true })
  try {
    expect(old.container.textContent).toBe('')
    expect(view.container.querySelector('a')?.href).toBe(credential.providerUrl)
    expect(view.container.querySelector('input')).toBeNull()
    await act(async () => view.container.querySelector('button')!.click())
    expect(view.container.textContent).toContain(zh['chat.credentialFailed'])
    await act(async () => view.container.querySelector('button')!.click())
    expect(checked.mock.calls).toEqual([['POST', '{}'], ['POST', '{}']])
    expect(view.container.querySelector('a')).toBeNull()
  } finally { view.dispose(); old.dispose() }
})

it('opens a listed Session through the workspace from the main panel', async () => {
  serve()
  const { ctx, main } = fixture(['master'])
  const view = await render(main, { t })
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('master')
  view.dispose()
})

it('does not reopen a management deep link on refresh after the user opens the native Hub', async () => {
  const projectId = 'a'.repeat(32)
  const previous = window.location.href
  window.history.replaceState(null, '', `/?superagentProject=${projectId}&superagentView=project&unrelated=keep#anchor`)
  serve(projectId)
  const { ctx, main } = fixture(['master'])
  const view = await render(main, { t })
  try {
    await openMaster(view.container)
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('master')
    expect(`${window.location.search}${window.location.hash}`).toBe('?unrelated=keep#anchor')
  } finally {
    view.dispose()
    window.history.replaceState(null, '', previous)
  }
})

it('reports a Session missing from the catalog in the interface language', async () => {
  serve()
  const { ctx, main } = fixture([])
  const view = await render(main, { t })
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh.sessionNotListed)
  view.dispose()
})

it('polls one request at a time, keeps the data while new dependencies load, and polls less while hidden', async () => {
  vi.useFakeTimers()
  const calls: { limit: number; done: (value: string[]) => void }[] = []
  let shown: { data?: string[]; limit: number } = { limit: 0 }
  let setLimit = (_limit: number) => {}
  function Harness() {
    const [limit, update] = useState(1)
    setLimit = update
    const { data } = usePoll(() => new Promise<string[]>(done => { calls.push({ limit, done }) }), [limit], 1000)
    shown = { ...data ? { data } : {}, limit }
    return null
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(async () => { root.render(<Harness />) })
  expect(calls).toHaveLength(1)
  // A slow response holds the next poll back instead of overlapping.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(1)
  await act(async () => { calls[0]!.done(['a']) })
  expect(shown.data).toEqual(['a'])
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(calls).toHaveLength(2)
  await act(async () => { setLimit(2) })
  expect(shown).toEqual({ data: ['a'], limit: 2 })
  await act(async () => { calls[2]!.done(['a', 'b']) })
  expect(shown.data).toEqual(['a', 'b'])
  // A late response to the superseded request must not replace the newer result.
  await act(async () => { calls[1]!.done(['stale']) })
  expect(shown.data).toEqual(['a', 'b'])
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await act(async () => { calls[3]!.done(['a', 'b']) })
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(4)
  hidden.mockRestore()
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(calls).toHaveLength(5)
  act(() => { root.unmount() })
  vi.useRealTimers()
})

it('tells a dsh-superagent that does not answer from a record it does not have, and words each failure by what failed', async () => {
  const messages = { offline: 'offline', notRunning: 'not running', serverError: (status: number) => `server ${status}`,
    requestFailed: (status: number) => `request ${status}`, setup: () => 'setup', user: ({ code }: { code: string }) => `user ${code}` }
  const call = caller(() => messages)
  const failure = async (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer))
    const error = await call('GET tickets/:id', { id: 't1' }).then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ApiError)
    const { message, status, missing, details } = error as ApiError
    return { message, status, missing, unreachable: !!details.unreachable }
  }
  expect(await failure(async () => { throw new TypeError('Failed to fetch') })).toEqual({ message: 'offline', status: 0, missing: false,
    unreachable: true })
  // DSH's web server answers an empty 404 while dsh-superagent's routes are unregistered.
  expect(await failure(async () => new Response(null, { status: 404 }))).toEqual({ message: 'not running', status: 404, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response(null, { status: 502 }))).toEqual({ message: 'server 502', status: 502, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response('<html>Bad request</html>', { status: 400 }))).toEqual({ message: 'request 400',
    status: 400, missing: false, unreachable: false })
  expect(await failure(async () => Response.json({ error: 'Unknown ticket', code: 'unknownTicket' }, { status: 404 }))).toEqual({
    message: 'user unknownTicket', status: 404, missing: true, unreachable: false })
})
