/**
 * Deterministic layout of a Plan DAG: columns by dependency depth, one horizontal lane per role (backend above frontend), and
 * spread ports so each dependency of a node draws its own visible edge. A dependency that skips a column runs along a rail at the
 * top of its target's lane instead of under unrelated cards. Pure geometry, checked by tests without a browser.
 */
import { PLAN_ROLES, type PlanGraph, type PlanRole } from './plan-model.ts'

export interface PlanLayoutSize {
  nodeWidth: number; nodeHeight: number; columnGap: number; rowGap: number; laneGap: number; laneHead: number; padding: number
}
export const PLAN_LAYOUT: PlanLayoutSize = { nodeWidth: 244, nodeHeight: 124, columnGap: 104, rowGap: 18, laneGap: 30, laneHead: 38,
  padding: 26 }
export const COMPACT_LAYOUT: PlanLayoutSize = { nodeWidth: 190, nodeHeight: 116, columnGap: 60, rowGap: 14, laneGap: 26, laneHead: 34,
  padding: 16 }
/** Vertical distance between two rails of one lane. */
const RAIL = 6

export interface PlanPoint { x: number; y: number }
export interface PlanLane { role: PlanRole; top: number; height: number; rows: number }
export interface PlanEdgeLayout { from: string; to: string; path: string; start: PlanPoint; end: PlanPoint; rail?: number }
export interface PlanLayout {
  size: PlanLayoutSize
  width: number
  height: number
  positions: ReadonlyMap<string, PlanPoint>
  columns: ReadonlyMap<string, number>
  lanes: readonly PlanLane[]
  edges: readonly PlanEdgeLayout[]
  incoming: ReadonlyMap<string, readonly string[]>
  outgoing: ReadonlyMap<string, readonly string[]>
  /** Reading order — column, then lane, then row — used for the DOM and keyboard order of the nodes. */
  order: readonly string[]
}

/** The visible edges exactly as the API lists them, without duplicates or endpoints outside the view. */
export function visibleEdges(graph: Pick<PlanGraph, 'nodes' | 'edges'>): { from: string; to: string }[] {
  const visible = new Set(graph.nodes.map(node => node.id)), seen = new Set<string>()
  return graph.edges.filter(({ from, to }) => {
    const key = `${from}\u0000${to}`
    if (from === to || !visible.has(from) || !visible.has(to) || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Longest-path depth from the sources of the visible subgraph (Kahn's order). A cycle is a host bug and keeps depth 0. */
function depths(ids: readonly string[], incoming: ReadonlyMap<string, readonly string[]>, outgoing: ReadonlyMap<string, readonly string[]>) {
  const depth = new Map<string, number>(), waiting = new Map(ids.map(id => [id, incoming.get(id)!.length]))
  const ready = ids.filter(id => waiting.get(id) === 0)
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index]!, level = depth.get(id) ?? 0
    depth.set(id, level)
    for (const next of outgoing.get(id)!) {
      depth.set(next, Math.max(depth.get(next) ?? 0, level + 1))
      const left = waiting.get(next)! - 1
      waiting.set(next, left)
      if (left === 0) ready.push(next)
    }
  }
  for (const id of ids) if (!depth.has(id)) depth.set(id, 0)
  return depth
}

/** Offsets of `count` ports centered on a node side, at most 16px apart and inside its rounded corners. */
function ports(count: number, height: number): number[] {
  if (count <= 1) return [height / 2]
  const step = Math.min(16, (height - 36) / (count - 1))
  return Array.from({ length: count }, (_, index) => height / 2 + (index - (count - 1) / 2) * step)
}

type Point = readonly [number, number]
const mid = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
const at = ([x, y]: Point) => `${round(x)} ${round(y)}`
const round = (value: number) => Math.round(value * 10) / 10
/**
 * Every edge is drawn as `M C L C`, so CSS can morph one into another when a filter moves its ends.
 * A neighbouring edge is one S-curve split at its middle; a rail edge rises or falls to its rail, runs along it and drops into its port.
 */
function edgePath(start: PlanPoint, end: PlanPoint, gap: number, rail?: number): string {
  const p0: Point = [start.x, start.y], p3: Point = [end.x, end.y]
  if (rail === undefined) {
    const bend = Math.max(28, (end.x - start.x) * 0.5)
    const p1: Point = [start.x + bend, start.y], p2: Point = [end.x - bend, end.y]
    const p01 = mid(p0, p1), p12 = mid(p1, p2), p23 = mid(p2, p3), p012 = mid(p01, p12), p123 = mid(p12, p23), m = mid(p012, p123)
    return `M${at(p0)} C${at(p01)} ${at(p012)} ${at(m)} L${at(m)} C${at(p123)} ${at(p23)} ${at(p3)}`
  }
  const bend = gap / 4
  return `M${at(p0)} C${at([start.x + bend, start.y])} ${at([start.x + bend, rail])} ${at([start.x + 2 * bend, rail])} `
    + `L${at([end.x - 2 * bend, rail])} C${at([end.x - bend, rail])} ${at([end.x - bend, end.y])} ${at(p3)}`
}

export function layoutPlanGraph(graph: Pick<PlanGraph, 'nodes' | 'edges'>, size: PlanLayoutSize = PLAN_LAYOUT): PlanLayout {
  const ids = graph.nodes.map(node => node.id)
  const role = new Map(graph.nodes.map(node => [node.id, node.role]))
  const edges = visibleEdges(graph)
  const incoming = new Map<string, string[]>(ids.map(id => [id, []])), outgoing = new Map<string, string[]>(ids.map(id => [id, []]))
  for (const { from, to } of edges) { incoming.get(to)!.push(from); outgoing.get(from)!.push(to) }
  const depth = depths(ids, incoming, outgoing)
  const roles = PLAN_ROLES.filter(item => ids.some(id => role.get(id) === item))
  const columnCount = Math.max(1, ...ids.map(id => depth.get(id)! + 1))

  // groups[column][lane] keeps registration order first; barycenter sweeps then pull each node toward its neighbours.
  const groups = Array.from({ length: columnCount }, () => roles.map(() => [] as string[]))
  for (const id of ids) groups[depth.get(id)!]![roles.indexOf(role.get(id)!)]!.push(id)
  const slot = new Map<string, number>()
  const settle = () => { for (const column of groups) column.forEach((lane, index) => lane.forEach((id, row) => slot.set(id, index * 10_000 + row))) }
  settle()
  const center = (neighbours: readonly string[], fallback: number) => neighbours.length
    ? neighbours.reduce((sum, id) => sum + slot.get(id)!, 0) / neighbours.length : fallback
  const sweep = (column: string[][], by: ReadonlyMap<string, readonly string[]>) => {
    for (const lane of column) lane.sort((a, b) => center(by.get(a)!, slot.get(a)!) - center(by.get(b)!, slot.get(b)!)
      || slot.get(a)! - slot.get(b)!)
    settle()
  }
  for (let pass = 0; pass < 4; pass++) {
    for (const column of groups) sweep(column, incoming)
    for (const column of [...groups].reverse()) sweep(column, outgoing)
  }

  // A dependency that skips a column needs a rail in its target's lane; the lane head grows when one lane needs many.
  const long = edges.filter(({ from, to }) => depth.get(to)! - depth.get(from)! > 1)
  const railCount = roles.map(item => long.filter(edge => role.get(edge.to) === item).length)
  const rowStep = size.nodeHeight + size.rowGap
  const lanes: PlanLane[] = []
  let top = size.padding
  roles.forEach((item, index) => {
    const rows = Math.max(1, ...groups.map(column => column[index]!.length))
    const head = size.laneHead + Math.max(0, railCount[index]! - 3) * RAIL
    const height = head + rows * size.nodeHeight + (rows - 1) * size.rowGap
    lanes.push({ role: item, top, height, rows })
    top += height + size.laneGap
  })
  const positions = new Map<string, PlanPoint>()
  groups.forEach((column, columnIndex) => column.forEach((lane, laneIndex) => {
    const band = lanes[laneIndex]!, offset = (band.rows - lane.length) * rowStep / 2
    const head = band.height - (band.rows * size.nodeHeight + (band.rows - 1) * size.rowGap)
    lane.forEach((id, row) => positions.set(id, { x: size.padding + columnIndex * (size.nodeWidth + size.columnGap),
      y: band.top + head + offset + row * rowStep }))
  }))
  const y = (id: string) => positions.get(id)!.y

  // Rails: the nearest target takes the rail closest to the cards, so a rail never crosses a drop into a nearer card.
  const rails = new Map<string, number>()
  roles.forEach((item, index) => {
    const band = lanes[index]!, cards = band.top + band.height - (band.rows * size.nodeHeight + (band.rows - 1) * size.rowGap)
    long.filter(edge => role.get(edge.to) === item)
      .sort((a, b) => depth.get(a.to)! - depth.get(b.to)! || y(a.to) - y(b.to) || depth.get(a.from)! - depth.get(b.from)! || y(a.from) - y(b.from))
      .forEach((edge, rank) => rails.set(`${edge.from}\u0000${edge.to}`, cards - 10 - rank * RAIL))
  })

  // Spread ports: incoming edges sorted by where they arrive from, outgoing by where they head.
  const half = size.nodeHeight / 2
  const arrival = (from: string, to: string) => rails.get(`${from}\u0000${to}`) ?? y(from) + half
  const departure = (from: string, to: string) => rails.get(`${from}\u0000${to}`) ?? y(to) + half
  const inPort = new Map<string, number>(), outPort = new Map<string, number>()
  for (const id of ids) {
    const sources = [...incoming.get(id)!].sort((a, b) => arrival(a, id) - arrival(b, id) || a.localeCompare(b))
    ports(sources.length, size.nodeHeight).forEach((offset, index) => inPort.set(`${sources[index]}\u0000${id}`, offset))
    const targets = [...outgoing.get(id)!].sort((a, b) => departure(id, a) - departure(id, b) || a.localeCompare(b))
    ports(targets.length, size.nodeHeight).forEach((offset, index) => outPort.set(`${id}\u0000${targets[index]}`, offset))
  }
  const paths = edges.map(({ from, to }) => {
    const source = positions.get(from)!, target = positions.get(to)!, key = `${from}\u0000${to}`, rail = rails.get(key)
    const start = { x: source.x + size.nodeWidth, y: source.y + outPort.get(key)! }
    const end = { x: target.x, y: target.y + inPort.get(key)! }
    return { from, to, start, end, path: edgePath(start, end, size.columnGap, rail), ...rail === undefined ? {} : { rail } }
  })

  const order = [...ids].sort((a, b) => depth.get(a)! - depth.get(b)! || y(a) - y(b))
  return {
    size, positions, columns: depth, lanes, edges: paths, incoming, outgoing, order,
    width: size.padding * 2 + columnCount * size.nodeWidth + (columnCount - 1) * size.columnGap,
    height: lanes.length ? top - size.laneGap + size.padding : size.padding * 2,
  }
}

/** Every ancestor and descendant of `id` in the visible graph, with `id` itself: the lineage a hover or selection lights up. */
export function lineage(layout: Pick<PlanLayout, 'incoming' | 'outgoing'>, id: string): Set<string> {
  const related = new Set([id])
  for (const edges of [layout.incoming, layout.outgoing]) {
    const pending = [id]
    while (pending.length) for (const next of edges.get(pending.pop()!) ?? []) if (!related.has(next)) { related.add(next); pending.push(next) }
  }
  return related
}
