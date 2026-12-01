// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { PROJECT_SCOPE_HEADER, type ApiResponse } from '../src/app/api.ts'
import { apiMessages, caller } from '../src/client/api.ts'
import { DocTreeDock, PlanDock } from '../src/client/conversation-dock.tsx'
import { en } from '../src/client/locales.ts'
import { deferred } from './fixtures/async.ts'
import { translator } from './fixtures/panel.tsx'
import { planGraph } from './fixtures/panel-server.ts'

const t = translator(en)
const container = document.createElement('div')
let root: Root | undefined

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  container.remove()
  vi.unstubAllGlobals()
})

async function render(view: ReactNode) {
  if (!root) {
    document.body.append(container)
    root = createRoot(container)
  }
  await act(async () => root?.render(view))
}

async function press(name: string) {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === name || item.title === name)
  if (!button) throw new Error(`No button named ${name}`)
  await act(async () => button.click())
}

function doc(commit: string, markdown: string, path = 'DOCS.md'): ApiResponse<'GET doc-tree'> {
  return { path, markdown, source: { kind: 'ticket', ticketId: 'ticket-one', worktree: '/work/ticket-one', commit, unmerged: true } }
}

it('reopens the same candidate root instead of displaying a leaf from a newer commit', async () => {
  const before = 'a'.repeat(40), after = 'b'.repeat(40)
  const scopes: (string | null)[] = []
  let commit = before
  vi.stubGlobal('fetch', async (url: string) => {
    const query = new URL(url, 'http://localhost').searchParams
    scopes.push(query.get('ticketId'))
    if (!query.has('ticketId')) return Response.json({ error: 'unexpected mainline request' }, { status: 404 })
    return Response.json(query.get('path') === 'docs/contract.md'
      ? doc(commit, '# Contract from the new revision', 'docs/contract.md')
      : doc(commit, commit === before ? '# First candidate\n\n[Contract](docs/contract.md)' : '# New candidate'))
  })
  const call = caller(() => apiMessages(t), 'project-one')
  await render(<DocTreeDock t={t} call={call} ticketId="ticket-one" />)
  commit = after
  await press('Contract')
  expect(container.textContent).toContain('New candidate')
  expect(container.textContent).not.toContain('Contract from the new revision')
  expect(container.textContent).not.toContain(before)
  expect(scopes).toEqual(['ticket-one', 'ticket-one', 'ticket-one'])
})

it('follows same-version relative Markdown links and does not substitute mainline for a missing candidate leaf', async () => {
  const commit = 'a'.repeat(40)
  const scopes: (string | null)[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const query = new URL(url, 'http://localhost').searchParams
    scopes.push(query.get('ticketId'))
    if (!query.has('ticketId')) return Response.json({ path: 'docs/missing.md', markdown: '# Unrelated mainline content',
      source: { kind: 'mainline', commit, ref: 'refs/heads/main' } } satisfies ApiResponse<'GET doc-tree'>)
    if (query.get('path') === 'docs/接口 guide.md') return Response.json(doc(commit, '# Guide\n\n## First step\n\n[Missing](missing.md)',
      'docs/接口 guide.md'))
    if (query.get('path') === 'docs/missing.md') return Response.json({ error: 'Doc Tree document not found' }, { status: 404 })
    return Response.json(doc(commit, [
      '# Candidate only', '',
      '| Document |', '| --- |', '| [Guide](docs/接口%20guide.md#first-step) |', '',
      '[Outside](../../secret.md) [External](//other.example/else.md) [Active](javascript:alert(1))', '',
      '<iframe src="https://other.example"></iframe>',
    ].join('\n')))
  })
  const call = caller(() => apiMessages(t), 'project-one')
  await render(<DocTreeDock t={t} call={call} ticketId="ticket-one" />)
  expect(container.querySelector('iframe, a[href], img[src]')).toBeNull()
  const buttons = [...container.querySelectorAll('button')].map(item => item.textContent)
  for (const unsupported of ['Outside', 'External', 'Active']) expect(buttons).not.toContain(unsupported)
  await press('Guide')
  expect(document.activeElement?.textContent).toBe('First step')
  expect(container.textContent).toContain(commit)
  await press('Missing')
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t('dock.docMissing'))
  expect(container.textContent).not.toContain('Unrelated mainline content')
  expect(scopes).toEqual(['ticket-one', 'ticket-one', 'ticket-one', 'ticket-one'])
  await press(t('dock.docBack'))
  expect(document.activeElement?.textContent).toBe('First step')
})

it('ignores an old candidate leaf that finishes after the active project changes', async () => {
  const leaf = deferred<Response>()
  const scopes: (string | null)[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const scope = new Headers(init?.headers).get(PROJECT_SCOPE_HEADER)
    const query = new URL(url, 'http://localhost').searchParams
    scopes.push(scope)
    if (scope === 'project-two') return Response.json({ path: 'DOCS.md', markdown: '# Project two root',
      source: { kind: 'mainline', ref: 'refs/heads/main', commit: 'c'.repeat(40) } } satisfies ApiResponse<'GET doc-tree'>)
    if (query.has('path')) return leaf.promise
    return Response.json(doc('a'.repeat(40), '# Project one root\n\n[Contract](docs/contract.md)'))
  })
  const callOne = caller(() => apiMessages(t), 'project-one')
  const callTwo = caller(() => apiMessages(t), 'project-two')
  await render(<DocTreeDock t={t} call={callOne} ticketId="ticket-one" />)
  await press('Contract')
  await render(<DocTreeDock t={t} call={callTwo} />)
  await act(async () => leaf.resolve(Response.json(doc('b'.repeat(40), '# Old project leaf', 'docs/contract.md'))))
  expect(container.textContent).toContain('Project two root')
  expect(container.textContent).not.toContain('Old project leaf')
  expect(scopes).toEqual(['project-one', 'project-one', 'project-two'])
})

it('reports an expired project scope without leaving the candidate or retaining its old content', async () => {
  const scopes: (string | null)[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const query = new URL(url, 'http://localhost').searchParams
    scopes.push(query.get('ticketId'))
    if (!query.has('ticketId')) return Response.json({ path: 'DOCS.md', markdown: '# Replacement mainline root',
      source: { kind: 'mainline', commit: 'b'.repeat(40), ref: 'refs/heads/main' } } satisfies ApiResponse<'GET doc-tree'>)
    if (query.has('path')) return Response.json({ error: 'Project is no longer mounted', code: 'staleProject' }, { status: 409 })
    return Response.json(doc('a'.repeat(40), '# Earlier candidate root\n\n[Contract](docs/contract.md)'))
  })
  await render(<DocTreeDock t={t} call={caller(() => apiMessages(t), 'project-one')} ticketId="ticket-one" />)
  await press('Contract')
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Project is no longer mounted')
  expect(container.querySelector('article')).toBeNull()
  expect(scopes).toEqual(['ticket-one', 'ticket-one'])
})

it('shows dependency direction in focus, preserves per-role totals through filters, and opens node evidence', async () => {
  type Node = ApiResponse<'GET plans/:id'>['nodes'][number]
  const api: Node = { id: 'api', featureId: 'feature', title: 'API contract', role: 'backend', acceptance: [1], demonstration: 'A request succeeds',
    blockedBy: [], status: 'delivered', action: 'delivered', focused: false }
  const browser: Node = { ...api, id: 'browser', title: 'Browser view', role: 'frontend', blockedBy: ['api'], status: 'running',
    action: 'running', focused: true }
  const polish: Node = { ...browser, id: 'polish', title: 'Final polish', blockedBy: ['browser'], status: 'blocked', action: 'blocked',
    blockedReason: 'predecessors', focused: false }
  const graph = planGraph({ backend: { delivered: 1, total: 1 }, frontend: { delivered: 0, total: 2 } })
  const first = { from: 'api', to: 'browser' }, second = { from: 'browser', to: 'polish' }
  vi.stubGlobal('fetch', async (url: string) => {
    const route = new URL(url, 'http://localhost')
    switch (route.pathname) {
      case '/orchestrator/api/plans': return Response.json({ items: [{ id: graph.id, specId: graph.specId, handoffId: graph.handoffId }],
        total: 1, next_offset: null } satisfies ApiResponse<'GET plans'>)
      case '/orchestrator/api/plans/plan-a': return Response.json(route.searchParams.get('view') === 'focus'
        ? { ...graph, nodes: [api, browser], edges: [first] }
        : route.searchParams.get('role') === 'frontend' ? { ...graph, nodes: [browser, polish], edges: [second] }
          : { ...graph, nodes: [api, browser, polish], edges: [first, second] })
      case '/orchestrator/api/plans/plan-a/nodes/polish': return Response.json({ ...polish, recovery: undefined, instructions: [], criteria: [{ id: '1',
        statement: 'Links have visible keyboard focus', observable: 'Tab shows a visible outline', delivery: 'frontend' }] } satisfies
        ApiResponse<'GET plans/:id/nodes/:nodeId'>)
      default: return Response.json({ error: 'unexpected request' }, { status: 404 })
    }
  })
  await render(<PlanDock t={t} call={caller(() => apiMessages(t), 'project-one')} />)
  expect(container.textContent).toContain('API contract → Browser view')
  expect(container.textContent).not.toContain('Browser view → API contract')
  expect(container.textContent).not.toContain('Final polish')
  await press(t('dock.all'))
  expect(container.textContent).toContain('Browser view → Final polish')
  await press(t('dock.frontend'))
  expect(container.textContent).not.toContain('API contract')
  expect(container.textContent).toContain('Browser view → Final polish')
  expect(container.textContent).toContain(`${t('progressBackend')}1 / 1`)
  expect(container.textContent).toContain(`${t('progressFrontend')}0 / 2`)
  await press('Final polish')
  expect(container.textContent).toContain('Links have visible keyboard focus')
  expect(container.textContent).toContain('Tab shows a visible outline')
})
