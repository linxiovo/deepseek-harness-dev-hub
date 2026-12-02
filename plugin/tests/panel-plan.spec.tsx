// @vitest-environment jsdom
// The Hub's Plan page: focus and full graph, per-role tallies and filters, worded states, the node drawer and the Doc Tree entrance.
import { act } from 'react'
import { expect, it } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { all, at, click, find, mount, remount, text, usePanel } from './fixtures/panel.tsx'
import { installationState, planGraph, planNode, server } from './fixtures/panel-server.ts'

usePanel()
type Node = ApiResponse<'GET plans/:id'>['nodes'][number]
type Detail = ApiResponse<'GET plans/:id/nodes/:nodeId'>
type Subtotal = ApiResponse<'GET tickets/:id/meter'>['total']
const sha = (letter: string) => letter.repeat(40)
const claim = (nodeId: string, role: Node['role']) => ({ planId: 'plan-a', nodeId, ticketId: `t-${nodeId}`, assignmentId: `a-${nodeId}`,
  session: `worker-${nodeId}`, role, pendingAction: null, claimedAt: '2026-12-01T00:00:00Z', startedAt: '2026-12-01T00:05:00Z' })
const receipt = (nodeId: string) => ({ ticketId: `t-${nodeId}`, assignmentId: `a-${nodeId}`, receiptId: `r-${nodeId}`, base: sha('a'),
  generation: 1, candidate: sha('b'), integration: sha('c'), actual: sha('c'), verifiedAt: '2026-11-30T00:00:00Z' })
const contract = (path: string) => ({ interfaceContract: { path, requirements: `${path} requirements` } })
const credential = { id: 'cred-1', projectId: 'p1', planId: 'plan-a', nodeId: 'payments', ticketId: 't-payments', title: '支付沙箱账号',
  credentialId: 'payment-sandbox', occurrence: 1, affectedNodes: ['payments'], configuration: '', providerUrl: null, verifierConfigured: false,
  status: 'awaiting' as const, verification: 'not-checked' as const }

// Two delivered backend tickets feed one running backend ticket with two prerequisites; a frontend dashboard waits for its interface;
// a backend ticket waits for an account; a delivered backend and frontend pair is a distant branch outside focus.
const NODES: Node[] = [
  planNode('catalog', { title: '商品目录接口', status: 'delivered', action: 'delivered', claim: claim('catalog', 'backend'),
    delivery: receipt('catalog'), ...contract('docs/api/catalog.md') }),
  planNode('accounts', { title: '账户鉴权接口', status: 'delivered', action: 'delivered', claim: claim('accounts', 'backend'),
    delivery: receipt('accounts'), ...contract('docs/api/accounts.md') }),
  planNode('orders', { title: '订单汇总接口', blockedBy: ['catalog', 'accounts'], status: 'running', action: 'running', focused: true,
    claim: claim('orders', 'backend'), ...contract('docs/api/orders.md') }),
  planNode('payments', { title: '支付网关接入', blockedBy: ['accounts'], status: 'running', action: 'credential', blockedReason: 'credential',
    focused: true, claim: claim('payments', 'backend'), attention: credential, ...contract('docs/api/payments.md') }),
  planNode('dashboard', { title: '订单仪表盘', role: 'frontend', blockedBy: ['orders', 'accounts'], status: 'blocked', action: 'blocked',
    blockedReason: 'predecessors', waiting_for: 'predecessors', waiting_on: ['orders'] }),
  planNode('search', { title: '检索索引', status: 'delivered', action: 'delivered', claim: claim('search', 'backend'), delivery: receipt('search'),
    ...contract('docs/api/search.md') }),
  planNode('results', { title: '搜索结果页', role: 'frontend', blockedBy: ['search'], status: 'delivered', action: 'delivered',
    claim: claim('results', 'frontend'), delivery: receipt('results') }),
]
const GRAPH = planGraph({ goal: '商城下单与支付', backend: { total: 5, delivered: 3 }, frontend: { total: 2, delivered: 1 }, running: 1,
  awaitingHuman: 1, nodes: NODES })
const detail = (id: string, fields: Partial<Detail> = {}): Detail => {
  const { recovery: _recovery, ...node } = NODES.find(item => item.id === id)!
  return { ...node, instructions: [], criteria: [{ id: '4', statement: `${node.title}可被验证`, observable: `${node.title}的可观察结果`,
    delivery: node.role }], ...fields }
}
const subtotal = (tokens: number | null): Subtotal => ({ input_tokens: tokens, cache_read_tokens: null, cache_write_tokens: null,
  output_tokens: null, reasoning_tokens: null, known_components_total_tokens: tokens, reported_total_tokens: tokens, counted_calls: tokens ? 3 : 0,
  reported_total_calls: tokens ? 3 : 0, total_complete: tokens !== null, billing_status: 'not-final', quality: tokens ? 'measured' : 'unknown',
  range: [], missing: [], in_flight: [], unknown: [], sampled_at: tokens ? '2026-12-01T00:10:00Z' : null, source: tokens ? 'session-events' : 'none' })
const review = (axis: 'standards' | 'spec', conclusion: 'passed' | 'blocked') => ({ id: `rv-${axis}`, axis, reviewer_session: `review-${axis}`,
  generation: 1, basis: ['diff'], base: sha('a'), candidate: sha('b'), conclusion, blockers: conclusion === 'blocked' ? ['状态机允许非法流转'] : [],
  summary: `${axis} 结论`, at: '2026-12-01T00:20:00Z', read: `ticket/t-orders/review/rv-${axis}` })
const EVIDENCE: ApiResponse<'GET tickets/:id/delivery-check'> = { ticket_id: 't-orders', assignment_id: 'a-orders', base: sha('a'),
  candidate: sha('b'), generation: 1, clean: true, missing: ['dual-review', 'acceptance:4'], ready: false, ci_status: 'pending_local_gate',
  status: 'return_for_recheck', mainline: { status: 'pending_merge' },
  evidence: { ticket_id: 't-orders', assignment_id: 'a-orders', base: sha('a'), candidate: sha('b'), generation: 1,
    mainline: { status: 'pending_merge' }, observed_at: '2026-12-01T00:30:00Z', criteria: [{ id: '4', text: '订单汇总接口可被验证' }],
    local: { revision: { base: sha('a'), candidate: sha('b'), generation: 1 }, events: [], reviews: [review('standards', 'passed'),
      review('spec', 'blocked')], failed_checks: [], blockers: [], repaired: [], followups: [],
    acceptance: [{ id: '4', text: '订单汇总接口可被验证', result: null }], tests: null, docs: null, missing: ['dual-review'], ready: false },
    revisions: null, ci: { status: 'pending_local_gate', required: [], evidence: null } } }

function serve() {
  server.installation = installationState()
  server.plans = [GRAPH]
  server.planNodes = { 'plan-a/orders': detail('orders', { ticketId: 't-orders', ticketStage: { stage: 'working' },
    execution: { name: 'orders', directory: '/state/tickets/orders', repository: '/work/shop', worktree: '/work/shop/.worktrees/agent-orders',
      branch: 'agent/orders', base: { ref: 'refs/heads/main', sha: sha('a') }, preparation: { state: 'unverified' } } }),
    'plan-a/payments': detail('payments', { ticketId: 't-payments', ticketStage: { stage: 'working' }, attention: credential }),
    'plan-a/dashboard': detail('dashboard'), 'plan-a/accounts': detail('accounts', { ticketId: 't-accounts', ticketStage: { stage: 'ended' } }) }
  server.deliveryChecks = { 't-orders': EVIDENCE }
  server.ticketMeters = { 't-orders': { scope: 'ticket', id: 't-orders', attributed: subtotal(42_000), shared: subtotal(9_000),
    total: subtotal(42_000), sessions: [] } }
  server.planDeliveries['plan-a'] = { planId: 'plan-a', status: 'awaiting-tickets', waitingFor: ['orders', 'payments', 'dashboard'] }
  server.docs = query => ({ path: query.path ?? 'DOCS.md', markdown: `# ${query.path ?? 'DOCS.md'}\n\n契约正文`, source: query.ticketId
    ? { kind: 'ticket', ticketId: query.ticketId, worktree: '/work/shop/.worktrees/agent-orders', commit: sha('b'), unmerged: true }
    : { kind: 'mainline', ref: 'refs/heads/main', commit: sha('c') } })
}
const cards = () => all('.dt-dag-node')
const titles = () => cards().map(card => card.title).sort()
const card = (title: string) => cards().find(item => item.title === title)!
const sheet = () => document.querySelector<HTMLElement>('.dt-plan-sheet')!
const sheetTab = async (name: string) => click([...sheet().querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent === name)!)
const panel = () => [...sheet().querySelectorAll<HTMLElement>('[role="tabpanel"]')].find(item => !item.hidden)!
const escape = async () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

it('opens on running and need-you tickets with their direct prerequisites; the full graph adds the delivered distant branch', async () => {
  serve()
  at({ page: 'plan' })
  await mount()
  expect(titles()).toEqual(['商品目录接口', '支付网关接入', '订单汇总接口', '账户鉴权接口'].sort())
  expect(server.requests.map(request => request.path)).toEqual(expect.arrayContaining(['plans/plan-a?view=focus', 'plans/plan-a?view=all']))
  // One ticket, one node; each of its two prerequisites draws its own edge.
  expect(text()).toContain('商品目录接口 → 订单汇总接口')
  expect(text()).toContain('账户鉴权接口 → 订单汇总接口')
  await click(find('全图'))
  expect(titles()).toEqual(NODES.map(item => item.title).sort())
  expect(new Set(cards().map(item => item.title)).size).toBe(NODES.length)
  expect(text()).toContain('检索索引 → 搜索结果页')
  expect(text()).toContain('订单汇总接口 → 订单仪表盘')
  expect(text()).toContain('账户鉴权接口 → 订单仪表盘')
})

it('tallies backend and frontend tickets with their delivered share at the top and in the filter, and filters without changing them', async () => {
  serve()
  at({ page: 'plan' })
  await mount()
  const rings = () => all('.dt-plan-ring').map(ring => ring.textContent)
  expect(rings()[0]).toContain(zh['dock.backend'])
  expect(rings()[0]).toContain('3/5')
  expect(rings()[0]).toContain('已交付 60%')
  expect(rings()[1]).toContain('1/2')
  expect(rings()[1]).toContain('已交付 50%')
  await click(find('前端，已交付 1/2'))
  // Focus holds no frontend ticket: the page says which filter emptied it, and the totals still count the whole Plan.
  expect(server.requests.map(request => request.path)).toContain('plans/plan-a?view=focus&role=frontend')
  expect(text()).toContain('此视图中没有前端票')
  await click(find('全图'))
  expect(titles()).toEqual(['搜索结果页', '订单仪表盘'].sort())
  expect(cards().every(item => item.dataset.role === 'frontend')).toBe(true)
  expect(rings()[0]).toContain('3/5')
  expect(find('后端，已交付 3/5').getAttribute('aria-checked')).toBe('false')
})

it('words each ticket’s role, action and wait without color, and keeps a Plan with waiting tickets in progress', async () => {
  serve()
  at({ page: 'plan', query: { view: 'all' } })
  await mount()
  const dashboard = card('订单仪表盘')
  expect(dashboard.textContent).toContain(zh['dock.frontend'])
  expect(dashboard.textContent).toContain('等前置接口合入')
  expect(dashboard.textContent).toContain('等 订单汇总接口')
  expect(dashboard.getAttribute('aria-label')).toContain('订单仪表盘，前端，等前置接口合入')
  expect(card('支付网关接入').textContent).toContain('待配置账号')
  expect(card('支付网关接入').textContent).toContain('账号：支付沙箱账号')
  expect(document.querySelector('.dt-plan-hero .dt-plan-status')?.textContent).toBe(zh['plan.status.in-progress'])
  expect(document.querySelector('.dt-plan-needs')?.textContent).toContain('支付网关接入')
  // Only `summary.status` labels the Plan as waiting.
  server.plans = [{ ...GRAPH, summary: { status: 'waiting', running: 0, awaitingHuman: 1 } }]
  await click(find(zh.refreshLabel))
  expect(document.querySelector('.dt-plan-hero .dt-plan-status')?.textContent).toBe(zh['plan.status.waiting'])
  expect(text()).toContain(zh['plan.statusHint.waiting'])
})

it('opens a claimed ticket’s drawer on acceptance, worktree, interface document, reviews, verification, usage and the artifact entrance', async () => {
  serve()
  at({ page: 'plan', query: { node: 'orders' } })
  await mount()
  expect(sheet().getAttribute('role')).toBe('dialog')
  expect(sheet().textContent).toContain('订单汇总接口可被验证')
  await sheetTab('执行')
  expect(panel().textContent).toContain('/work/shop/.worktrees/agent-orders')
  expect(panel().textContent).toContain('agent/orders')
  await sheetTab('审查与验证')
  expect(panel().textContent).toContain(zh['plan.evidenceNotReady'])
  expect(panel().textContent).toContain('规范审查')
  expect(panel().textContent).toContain('规格审查')
  expect(panel().textContent).toContain('状态机允许非法流转')
  expect(panel().textContent).toContain('验收 #4')
  await sheetTab('计量')
  expect(panel().textContent).toContain('42,000')
  expect(panel().textContent).toContain('9,000')
  await sheetTab('产物')
  expect(panel().textContent).toContain(zh['plan.artifactNone'])
  await sheetTab('接口文档')
  expect(panel().textContent).toContain('docs/api/orders.md')
  await click([...panel().querySelectorAll<HTMLElement>('button')].find(button => button.textContent === zh['plan.openContract'])!)
  // The running ticket's own contract is read from its candidate, in a Doc Tree beside the graph.
  expect(server.requests.map(request => request.path)).toContain('doc-tree?path=docs/api/orders.md&ticketId=t-orders')
  expect(document.querySelector('.dt-plan-docsheet')?.textContent).toContain('契约正文')
})

it('says an unclaimed ticket has no Ticket evidence yet instead of reading or filling one in', async () => {
  serve()
  at({ page: 'plan', query: { view: 'all', node: 'dashboard' } })
  await mount()
  await sheetTab('执行')
  expect(panel().textContent).toContain(zh['plan.unclaimed'])
  await sheetTab('审查与验证')
  expect(panel().textContent).toContain(zh['plan.unclaimedEvidence'])
  await sheetTab('计量')
  expect(panel().textContent).toContain(zh['plan.unclaimedMeter'])
  expect(server.requests.some(request => request.path.startsWith('tickets/'))).toBe(false)
  await sheetTab('接口文档')
  // A frontend ticket builds against its backend prerequisites' contracts: the running one from its candidate, the delivered one from mainline.
  const contracts = [...panel().querySelectorAll('.dt-plan-contract')].map(item => item.textContent)
  expect(contracts[0]).toContain('依赖的接口：订单汇总接口')
  expect(contracts[0]).toContain(zh['dock.docCandidate'])
  expect(contracts[1]).toContain('依赖的接口：账户鉴权接口')
  expect(contracts[1]).toContain(zh['dock.docMainline'])
})

it('keeps dependency navigation and the Doc Tree as separate entrances, and Escape closes only the top layer', async () => {
  serve()
  at({ page: 'plan', query: { view: 'all', node: 'dashboard' } })
  await mount()
  await click([...sheet().querySelectorAll<HTMLElement>('.dt-plan-dep')].find(pill => pill.textContent === '订单汇总接口')!)
  expect(sheet().querySelector('h2')?.textContent).toBe('订单汇总接口')
  expect(card('订单汇总接口').getAttribute('aria-current')).toBe('true')
  expect(server.requests.some(request => request.path.startsWith('doc-tree'))).toBe(false)
  await sheetTab('接口文档')
  await click([...panel().querySelectorAll<HTMLElement>('button')].find(button => button.textContent === zh['plan.openContract'])!)
  expect(all('[role="dialog"]')).toHaveLength(2)
  await escape()
  expect(document.querySelector('.dt-plan-docsheet')).toBeNull()
  expect(sheet().querySelector('h2')?.textContent).toBe('订单汇总接口')
  await escape()
  expect(document.querySelector('.dt-plan-sheet')).toBeNull()
})

it('selects the node that claimed a linked Ticket, and a Ticket page links to it', async () => {
  serve()
  server.ticketDetails['t-payments'] = { ...server.ticketDetails.t1!, id: 't-payments', title: '支付网关接入', planId: 'plan-a' }
  at({ page: 'execution', id: 't-payments' })
  await mount()
  await click(find(zh['plan.locate']))
  expect(sheet().querySelector('h2')?.textContent).toBe('支付网关接入')
  expect(sheet().textContent).toContain(zh['chat.noSecrets'])
  expect(card('支付网关接入').getAttribute('aria-current')).toBe('true')
})

it('offers the full graph when nothing is in motion, and says when no Plan exists', async () => {
  serve()
  server.plans = [{ ...GRAPH, nodes: NODES.filter(item => item.action === 'delivered') }]
  at({ page: 'plan' })
  await mount()
  expect(text()).toContain(zh['plan.emptyFocus'])
  await click(find(zh['plan.showAll']))
  expect(cards()).toHaveLength(4)
  server.plans = []
  at({ page: 'plan' })
  await remount()
  expect(text()).toContain(zh['plan.none'])
})

it('links the Overview’s delivery progress to the Plan page', async () => {
  serve()
  await mount()
  const progress = all('.dt-section').find(section => section.textContent?.startsWith(zh.progressTitle))!
  await click([...progress.querySelectorAll<HTMLElement>('button')].find(button => button.textContent === zh.details)!)
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(zh['tab.plan'])
  expect(cards().length).toBeGreaterThan(0)
})
