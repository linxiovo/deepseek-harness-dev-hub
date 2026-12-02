/** The Plan DAG read model and layout the panel draws: words for states and waits, review lanes, contract sources and geometry. */
import { describe, expect, it } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { layoutPlanGraph, lineage, visibleEdges, PLAN_LAYOUT } from '../src/client/plan-layout.ts'
import { contractSource, nameList, planActionText, planNodeDetail, planStatusText, planTone, reviewLanes, sameReviewer,
  type PlanDirectory, type PlanNode, type PlanReview } from '../src/client/plan-model.ts'
import { en, zh } from '../src/client/locales.ts'
import type { T } from '../src/client/text.ts'

type Graph = ApiResponse<'GET plans/:id'>
const translator = (dictionary: Record<string, string>): T => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
}) as T
const t = translator(zh), te = translator(en)
const node = (id: string, fields: Partial<PlanNode> = {}): PlanNode => ({ id, featureId: 'feature', title: id, role: 'backend', acceptance: [1],
  demonstration: '', blockedBy: [], status: 'waiting-for-slot', action: 'waiting-for-slot', focused: false, ...fields })
const graphOf = (nodes: PlanNode[]): Pick<Graph, 'nodes' | 'edges'> => ({ nodes,
  edges: nodes.flatMap(item => item.blockedBy.filter(id => nodes.some(other => other.id === id)).map(from => ({ from, to: item.id }))) })
const directory = (nodes: PlanNode[]): PlanDirectory => new Map(nodes.map(item => [item.id, item]))

// A backend ticket with two prerequisites, a frontend dependent that also skips a column, an account-setup node and a delivered branch.
const catalog = node('catalog', { title: '商品目录', status: 'delivered', action: 'delivered',
  interfaceContract: { path: 'docs/api/catalog.md', requirements: 'list' } })
const accounts = node('accounts', { title: '账户', status: 'delivered', action: 'delivered',
  interfaceContract: { path: 'docs/api/accounts.md', requirements: 'login' } })
const orders = node('orders', { title: '订单汇总', blockedBy: ['catalog', 'accounts'], status: 'running', action: 'running', focused: true,
  interfaceContract: { path: 'docs/api/orders.md', requirements: 'summary' } })
const payments = node('payments', { title: '支付', blockedBy: ['accounts'], status: 'running', action: 'credential', blockedReason: 'credential',
  focused: true, interfaceContract: { path: 'docs/api/payments.md', requirements: 'pay' },
  attention: { id: 'c1', projectId: 'p1', planId: 'plan-a', nodeId: 'payments', ticketId: 't-payments', title: '支付沙箱测试账号',
    credentialId: 'sandbox', occurrence: 1, affectedNodes: ['payments'], configuration: '', providerUrl: null, verifierConfigured: false,
    status: 'awaiting', verification: 'not-checked' } })
const dashboard = node('dashboard', { title: '订单仪表盘', role: 'frontend', blockedBy: ['orders', 'accounts'], status: 'blocked', action: 'blocked',
  blockedReason: 'predecessors', waiting_for: 'predecessors', waiting_on: ['orders'] })
const search = node('search', { title: '检索', status: 'delivered', action: 'delivered', interfaceContract: { path: 'docs/api/search.md', requirements: 'q' } })
const results = node('results', { title: '搜索结果', role: 'frontend', blockedBy: ['search'], status: 'delivered', action: 'delivered' })
const plan = [catalog, accounts, orders, payments, dashboard, search, results]

describe('layout', () => {
  const layout = layoutPlanGraph(graphOf(plan))
  it('draws every ticket once and one edge per visible prerequisite, with a separate arrival port for each', () => {
    expect([...layout.positions.keys()].sort()).toEqual(plan.map(item => item.id).sort())
    expect(layout.order).toHaveLength(plan.length)
    expect(layout.edges.map(edge => `${edge.from}>${edge.to}`).sort()).toEqual(['accounts>dashboard', 'accounts>orders', 'accounts>payments',
      'catalog>orders', 'orders>dashboard', 'search>results'])
    const fanIn = layout.edges.filter(edge => edge.to === 'orders')
    expect(new Set(fanIn.map(edge => edge.end.y)).size).toBe(2)
    expect(fanIn.every(edge => edge.end.x === layout.positions.get('orders')!.x)).toBe(true)
  })
  it('columns tickets by their longest prerequisite chain and keeps backend above frontend in separate lanes', () => {
    expect(['catalog', 'accounts', 'search'].map(id => layout.columns.get(id))).toEqual([0, 0, 0])
    expect(['orders', 'payments', 'results'].map(id => layout.columns.get(id))).toEqual([1, 1, 1])
    expect(layout.columns.get('dashboard')).toBe(2)
    expect(layout.lanes.map(lane => lane.role)).toEqual(['backend', 'frontend'])
    const [backend, frontend] = layout.lanes
    for (const item of plan) {
      const { y } = layout.positions.get(item.id)!, lane = item.role === 'backend' ? backend! : frontend!
      expect(y).toBeGreaterThanOrEqual(lane.top)
      expect(y + PLAN_LAYOUT.nodeHeight).toBeLessThanOrEqual(lane.top + lane.height)
    }
    expect(backend!.top + backend!.height).toBeLessThan(frontend!.top)
  })
  it('never overlaps two cards', () => {
    const boxes = [...layout.positions.values()]
    for (const [index, a] of boxes.entries()) for (const b of boxes.slice(index + 1)) {
      const apart = a.x + PLAN_LAYOUT.nodeWidth <= b.x || b.x + PLAN_LAYOUT.nodeWidth <= a.x || a.y + PLAN_LAYOUT.nodeHeight <= b.y
        || b.y + PLAN_LAYOUT.nodeHeight <= a.y
      expect(apart).toBe(true)
    }
  })
  it('runs a dependency that skips a column along a rail above the target lane’s cards instead of under other cards', () => {
    const skip = layout.edges.find(edge => edge.from === 'accounts' && edge.to === 'dashboard')!
    const frontendCards = Math.min(...plan.filter(item => item.role === 'frontend').map(item => layout.positions.get(item.id)!.y))
    expect(skip.rail).toBeDefined()
    expect(skip.rail!).toBeLessThan(frontendCards)
    expect(skip.rail!).toBeGreaterThan(layout.lanes[1]!.top)
    expect(layout.edges.filter(edge => edge.rail !== undefined).map(edge => edge.to)).toEqual(['dashboard'])
  })
  it('draws every edge with one path shape, so a filter change can morph it', () => {
    for (const edge of layout.edges) expect(edge.path).toMatch(/^M[\d. -]+ C[\d. -]+ L[\d. -]+ C[\d. -]+$/)
  })
  it('is deterministic, ignores edges to hidden nodes and survives a cycle the host should never send', () => {
    expect(layoutPlanGraph(graphOf(plan))).toEqual(layout)
    const filtered = { nodes: [orders, dashboard], edges: [{ from: 'catalog', to: 'orders' }, { from: 'orders', to: 'dashboard' },
      { from: 'orders', to: 'dashboard' }] }
    expect(visibleEdges(filtered)).toEqual([{ from: 'orders', to: 'dashboard' }])
    const loop = layoutPlanGraph({ nodes: [node('a', { blockedBy: ['b'] }), node('b', { blockedBy: ['a'] })],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] })
    expect(loop.positions.size).toBe(2)
  })
  it('lights up the whole lineage of a node and nothing else', () => {
    expect([...lineage(layout, 'orders')].sort()).toEqual(['accounts', 'catalog', 'dashboard', 'orders'])
    expect([...lineage(layout, 'results')].sort()).toEqual(['results', 'search'])
  })
})

describe('words', () => {
  const all = directory(plan)
  it('says a frontend ticket waits for a prerequisite interface to merge, and names it even when the filter hides it', () => {
    expect(planActionText(t, dashboard, all)).toBe('等前置接口合入')
    expect(planNodeDetail(t, dashboard, all)).toBe('等 订单汇总')
    const backendWait = node('ledger', { blockedBy: ['orders'], action: 'blocked', blockedReason: 'predecessors', waiting_on: ['orders'] })
    expect(planActionText(t, backendWait, all)).toBe('等前置合入')
    expect(nameList(te, ['catalog', 'accounts', 'orders', 'search'], all)).toBe('商品目录, 账户 and 2 more')
  })
  it('names the account a ticket waits for, and keeps work in motion apart from work that needs a person', () => {
    expect(planActionText(t, payments, all)).toBe('待配置账号')
    expect(planNodeDetail(t, payments, all)).toBe('账号：支付沙箱测试账号')
    expect([payments, orders, dashboard, catalog].map(planTone)).toEqual(['attention', 'live', 'blocked', 'delivered'])
    expect(planActionText(t, node('n', { action: 'blocked', blockedReason: 'unverified-delivery' }), all)).toBe(zh['dock.unverified-delivery'])
  })
  it('labels the Plan from its own summary: waiting nodes do not stop a Plan in progress', () => {
    expect(planStatusText(t, 'in-progress').label).toBe('进行中')
    expect(planStatusText(t, 'waiting').label).toBe('等待推进')
  })
})

describe('evidence', () => {
  const review = (axis: PlanReview['axis'], conclusion: PlanReview['conclusion'], session: string, at: string, blockers: string[] = []): PlanReview =>
    ({ id: `${axis}-${at}`, axis, reviewer_session: session, generation: 1, basis: [], base: 'b', candidate: 'c', conclusion, blockers,
      summary: '', at, read: '' })
  it('reads both review lanes of the current candidate, newest first, and flags one reviewer on both lanes', () => {
    expect(reviewLanes([]).map(lane => lane.state)).toEqual(['pending', 'pending'])
    const lanes = reviewLanes([review('standards', 'blocked', 's1', '1'), review('standards', 'passed', 's1', '2'), review('spec', 'passed', 's2', '1',
      ['a blocker'])])
    expect(lanes.map(lane => [lane.axis, lane.state])).toEqual([['standards', 'passed'], ['spec', 'blocked']])
    expect(sameReviewer(lanes)).toBe(false)
    expect(sameReviewer(reviewLanes([review('standards', 'passed', 'same', '1'), review('spec', 'passed', 'same', '1')]))).toBe(true)
  })
  it('reads a contract from the provider’s candidate only while that Ticket is undelivered', () => {
    expect(contractSource(orders, 't-orders')).toEqual({ ticketId: 't-orders' })
    expect(contractSource(accounts, 't-accounts')).toEqual({})
    expect(contractSource(orders, undefined)).toEqual({})
  })
})
