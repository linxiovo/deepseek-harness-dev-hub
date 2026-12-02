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


type PlanNode = ApiResponse<'GET plans/:id'>['nodes'][number]
type NodeDetail = ApiResponse<'GET plans/:id/nodes/:nodeId'>
/** The host's selection: focused nodes and their direct prerequisites unless `view=all`, then the role, then visible edges. */
function servePlan(graph: ApiResponse<'GET plans/:id'>, details: Record<string, NodeDetail> = {}) {
  const requests: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const route = new URL(url, 'http://localhost')
    requests.push(`${route.pathname.replace('/orchestrator/api/', '')}${route.search}`)
    if (route.pathname === '/orchestrator/api/plans') return Response.json({ items: [{ id: graph.id, specId: graph.specId,
      handoffId: graph.handoffId }], total: 1, next_offset: null } satisfies ApiResponse<'GET plans'>)
    if (route.pathname === `/orchestrator/api/plans/${graph.id}`) {
      const view = route.searchParams.get('view'), role = route.searchParams.get('role'), focus = new Set<string>()
      if (view !== 'all') for (const node of graph.nodes) if (node.focused) { focus.add(node.id); for (const id of node.blockedBy) focus.add(id) }
      const nodes = graph.nodes.filter(node => (view === 'all' || focus.has(node.id)) && (!role || node.role === role))
      const visible = new Set(nodes.map(node => node.id))
      return Response.json({ ...graph, nodes, edges: nodes.flatMap(node => node.blockedBy.filter(id => visible.has(id)).map(from => ({ from,
        to: node.id }))) })
    }
    const detail = route.pathname.match(/\/plans\/[^/]+\/nodes\/(.+)$/)
    if (detail && details[detail[1]!]) return Response.json(details[detail[1]!])
    return Response.json({ error: 'unexpected request' }, { status: 404 })
  })
  return requests
}
const flush = async () => { for (let index = 0; index < 6; index++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const titles = () => [...container.querySelectorAll('.dt-dag-node')].map(node => node.querySelector('.dt-dag-node-title')?.textContent)
async function choose(name: string) {
  const option = [...container.querySelectorAll<HTMLElement>('[role="radio"]')]
    .find(item => item.textContent?.trim() === name || item.getAttribute('aria-label')?.startsWith(name))
  if (!option) throw new Error(`No option named ${name}`)
  await act(async () => option.click())
  await flush()
}
/** A node's detail answer: its graph fields without the graph's short recovery, plus what only the detail carries. */
const detailOf = ({ recovery: _recovery, ...rest }: PlanNode, fields: Pick<NodeDetail, 'criteria'> & Partial<NodeDetail>): NodeDetail =>
  ({ ...rest, instructions: [], ...fields })
const node = (id: string, fields: Partial<PlanNode>): PlanNode => ({ id, featureId: 'feature', title: id, role: 'backend', acceptance: [1],
  demonstration: `${id} works`, blockedBy: [], status: 'waiting-for-slot', action: 'waiting-for-slot', focused: false, ...fields })

it('shows dependency direction in focus, keeps per-role totals through filters, and opens node evidence in the dock', async () => {
  const api = node('api', { title: 'API contract', status: 'delivered', action: 'delivered' })
  const browser = node('browser', { title: 'Browser view', role: 'frontend', blockedBy: ['api'], status: 'running', action: 'running', focused: true })
  const polish = node('polish', { title: 'Final polish', role: 'frontend', blockedBy: ['browser'], status: 'blocked', action: 'blocked',
    blockedReason: 'predecessors', waiting_for: 'predecessors', waiting_on: ['browser'] })
  const graph = { ...planGraph({ backend: { delivered: 1, total: 1 }, frontend: { delivered: 0, total: 2 } }), nodes: [api, browser, polish] }
  const requests = servePlan(graph, { polish: detailOf(polish, { criteria: [{ id: '1', statement: 'Links have visible keyboard focus',
    observable: 'Tab shows a visible outline', delivery: 'frontend' }] }) })
  await render(<PlanDock t={t} call={caller(() => apiMessages(t), 'project-one')} />)
  await flush()
  // Focus first: the running node and its direct prerequisite, with the edge pointing from the prerequisite to its dependent.
  expect(titles()).toEqual(['API contract', 'Browser view'])
  expect(container.textContent).toContain('API contract → Browser view')
  expect(container.textContent).not.toContain('Browser view → API contract')
  expect(requests).toContain('plans/plan-a?view=focus')
  await choose(t('dock.all'))
  expect(titles()).toEqual(['API contract', 'Browser view', 'Final polish'])
  expect(container.textContent).toContain('Browser view → Final polish')
  await choose(t('dock.frontend'))
  expect(requests).toContain('plans/plan-a?view=all&role=frontend')
  expect(titles()).toEqual(['Browser view', 'Final polish'])
  expect(container.textContent).not.toContain('API contract → Browser view')
  // The filter hides nodes, never the totals of either role.
  expect(container.querySelector('.dt-plan-meter[data-role="backend"]')?.textContent).toContain('1/1')
  expect(container.querySelector('.dt-plan-meter[data-role="frontend"]')?.textContent).toContain('0/2')
  const card = [...container.querySelectorAll<HTMLElement>('.dt-dag-node')].find(item => item.title === 'Final polish')!
  expect(card.textContent).toContain(t('plan.wait.predecessors'))
  expect(card.getAttribute('aria-label')).toContain('Waiting on Browser view')
  await act(async () => card.click())
  await flush()
  const sheet = container.querySelector('.dt-plan-sheet[data-variant="inline"]')!
  expect(sheet.textContent).toContain('Links have visible keyboard focus')
  expect(sheet.textContent).toContain('Tab shows a visible outline')
})

it('names the interface a frontend node waits for and opens its contract in the Doc Tree tab, not in the graph', async () => {
  const api = node('api', { title: 'Orders API', status: 'delivered', action: 'delivered',
    interfaceContract: { path: 'docs/api/orders.md', requirements: 'GET /orders/summary' } })
  const board = node('board', { title: 'Orders board', role: 'frontend', blockedBy: ['api', 'feed'], status: 'blocked', action: 'blocked',
    blockedReason: 'predecessors', waiting_for: 'predecessors', waiting_on: ['feed'] })
  const feed = node('feed', { title: 'Order feed', status: 'running', action: 'running', focused: true, blockedBy: ['api'],
    interfaceContract: { path: 'docs/api/feed.md', requirements: 'GET /orders/feed' } })
  const graph = { ...planGraph({ backend: { delivered: 1, total: 2 }, frontend: { delivered: 0, total: 1 } }), nodes: [api, feed, board] }
  servePlan(graph, { board: detailOf(board, { criteria: [] }), feed: detailOf(feed, { criteria: [] }) })
  const opened: unknown[] = []
  await render(<PlanDock t={t} call={caller(() => apiMessages(t), 'project-one')} onOpenDoc={target => opened.push(target)} />)
  await flush()
  await choose(t('dock.all'))
  const card = [...container.querySelectorAll<HTMLElement>('.dt-dag-node')].find(item => item.title === 'Orders board')!
  expect(card.textContent).toContain(t('plan.wait.interface'))
  await act(async () => card.click())
  await flush()
  await press(t('plan.tab.docs'))
  await flush()
  const buttons = [...container.querySelectorAll('.dt-plan-contract button')]
  expect(buttons).toHaveLength(2)
  await act(async () => (buttons[0] as HTMLButtonElement).click())
  // The delivered provider's contract reads mainline; the running one's would read its candidate once it has a Ticket.
  expect(opened).toEqual([{ path: 'docs/api/orders.md' }])
  expect(container.querySelectorAll('.dt-dag-node')).toHaveLength(3)
})
