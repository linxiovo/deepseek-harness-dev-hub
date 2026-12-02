import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import ActionCards, { type ActionCardFields, type ActionCardId } from '@deepseek-ai/dsh-action-cards'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { registerHandoffCard } from '../src/app/handoff-card.ts'
import { Handoffs } from '../src/app/handoffs.ts'
import { InstallationError } from '../src/app/installation-api.ts'
import { Store } from '../src/app/store.ts'
import { HANDOFF_CARD } from '../src/handoff-brief.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { deferred } from './fixtures/async.ts'

const hubId = SessionId('hub')
const projectId = 'widgets-project'
const payload = { projectId, revision: 0 }
const append = { surfaceOp: 'append' } as const
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
let directory: string
let dispose: (() => Promise<void>) | undefined
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'handoff-card-')) })
afterEach(async () => {
  await dispose?.()
  dispose = undefined
  rmSync(directory, { recursive: true, force: true })
})

async function host({ id = hubId, seed, enabled = true }: {
  id?: SessionId; seed?: readonly SessionEvent[]; enabled?: boolean
} = {}) {
  const db = new Store(join(directory, 'project.sqlite'))
  const effects = new Effects(db, new HealthBoard())
  const planned = vi.fn(async (_id: string) => {})
  effects.handle('planning', async ({ handoffId }) => { await planned(handoffId) })
  const project = { id: projectId, repository: 'acme/widgets', workspace: realpathSync.native(directory) }
  const handoffs = new Handoffs(db, effects, project)
  const ctx = new Context()
  dispose = async () => { await ctx.fiber.dispose(); await effects.drain(); db.close() }
  const session = Session.create(id, seed)
  const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[] }
  const agent = { id, ctx, session, inbox, status: 'idle' as Agent['status'] }
  let liveAgent = agent
  let canAccessProfile = true
  let current = enabled
  const verify = vi.fn<() => Promise<void>>(async () => {})
  ctx.reflect.provide('agents', { get: (key: SessionId) => key === id ? liveAgent : undefined,
    withInitiator: (_agent: Agent, run: () => Promise<unknown>) => run() })
  ctx.reflect.provide('remoteAccess', { allows: ({ kind }: { kind: string }) => kind !== 'global' || canAccessProfile })
  // Run the native projection against a detached Session, without the rest of the host lifecycle.
  ctx.reflect.provide('sessionProjections', {
    register: async <S>(unit: {
      init(header: Session['header'], inherited: Session['inheritedEventCount']): S
      apply(state: S, event: SessionEvent): S
    }) => ({ stateOf: (value: Session) => value.snapshotEvents().reduce(unit.apply, unit.init(value.header, value.inheritedEventCount)) }),
  })
  await ctx.plugin(ActionCards)
  ctx.effect(() => registerHandoffCard(ctx.actionCards, { projectId, store: db, handoffs,
    currentHub: key => key === hubId && current, verifyProjectBinding: verify }))
  const brief = { project: { repository: project.repository, workspace: project.workspace },
    goal: 'Save products for later', constraints: ['Private per shopper'],
    acceptanceScope: ['A shopper can find previously saved products'],
    authorization: { scope: 'Implement the saved-products page', release: 'not-authorized' } }
  return {
    session, agent, inbox, handoffs, verify, planned,
    retire: () => { current = false }, share: () => { canAccessProfile = false },
    replaceRoot: () => { liveAgent = { ...agent } },
    changePreset: () => {
      const settings = db.settings()
      db.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 7 } },
        { source: 'panel', block: 'executor', policyVersion: 'test', policyChanged: false, notified: [] })
    },
    runPlanning: async () => { effects.start(); await effects.idle() },
    brief,
    offer: (details: ActionCardFields = brief) => {
      session.append('turn/start', { turn: 1 })
      const messageId = answer(session, '```action-card\n' + JSON.stringify({ action: HANDOFF_CARD,
        title: 'Confirm handoff', brief: 'Saved products', details }) + '\n```')
      return ctx.actionCards.view(session).proposals[messageId]!.cardId
    },
    confirm: (cardId: ActionCardId, fields: ActionCardFields = payload) => ctx.actionCards.act(agent as never, cardId, 'confirm', fields),
    dismiss: (cardId: ActionCardId) => ctx.actionCards.act(agent as never, cardId, 'dismiss'),
    decision: (cardId: ActionCardId) => ctx.actionCards.view(session).decisions[cardId],
  }
}
type Host = Awaited<ReturnType<typeof host>>

function answer(session: Session, text: string, turn = 1, step = 0) {
  session.append('step/start', { turn, step })
  const message = createAssistantMessage({ source: { provider: 'openai', model: 'test' }, content: [{ type: 'text', text }] })
  session.append('assistant/message', { turn, step, message, stream: [] }, append)
  session.append('step/end', { turn, step })
  return message.id
}
const finish = (h: Host, turn = 1) => h.session.append('turn/end', { turn, reason: { kind: 'completed' } })
const refuse = (reason: string) => ({ status: 'refused', reason })

it('confirms the brief from the native final answer once and settles the original card', async () => {
  const h = await host(), cardId = h.offer()
  finish(h)
  const result = await h.confirm(cardId)
  const [handoff] = h.handoffs.list()
  expect(handoff).toMatchObject({ ...h.brief, status: 'confirmed', confirmedBy: {
    sessionId: hubId, messageId: `action-card:${cardId}`, source: 'action-card',
    text: JSON.stringify({ confirmed: true, brief: h.brief }),
  } })
  expect(result).toEqual({ status: 'settled', decision: { cardId, action: HANDOFF_CARD,
    phase: 'confirmed', data: { handoffId: handoff!.id } } })
  expect(await h.confirm(cardId)).toEqual(result)
  expect(await h.dismiss(cardId)).toEqual(result)
  await h.runPlanning()
  expect(h.planned.mock.calls).toEqual([[handoff!.id]])
})

it('rejects a share-only caller before any handoff is written', async () => {
  const h = await host(), cardId = h.offer()
  finish(h)
  h.share()
  expect(await h.confirm(cardId)).toEqual(refuse('access-denied'))
  expect(h.handoffs.list()).toEqual([])
})

it.each(['worker', 'retired Hub'] as const)('rejects the %s card even with global access', async label => {
  const h = await host(label === 'worker' ? { id: SessionId('worker') } : { enabled: false }), cardId = h.offer()
  finish(h)
  expect(await h.confirm(cardId)).toEqual(refuse('handoff-unavailable'))
  expect(h.handoffs.list()).toEqual([])
})

it.each<[string, (h: Host) => void]>([
  ['a later direct user message', h => h.session.append('user/message', user('Change the scope'), append)],
  ['a running turn', h => { h.agent.status = 'running' }],
  ['queued input for the next turn', h => h.inbox.nextTurn.push(user('Start a new task'))],
  ['queued steering for the next step', h => h.inbox.nextStep.push(user('Change direction'))],
  ['a later unclaimed direct input that was canceled', h => {
    h.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [user('Cancel this scope')] })
    h.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [], removedCount: 1, outcome: 'canceled' })
  }],
  ['a newer final answer without a card', h => {
    h.session.append('turn/start', { turn: 2 }); answer(h.session, 'Revised brief', 2); finish(h, 2)
  }],
])('rejects a previously final proposal after %s', async (_label, later) => {
  const h = await host(), cardId = h.offer()
  finish(h)
  later(h)
  expect(await h.confirm(cardId)).toEqual(refuse('stale-handoff'))
  expect(h.handoffs.list()).toEqual([])
})

it('rejects a card from an earlier assistant message in the same turn', async () => {
  const h = await host(), cardId = h.offer()
  answer(h.session, 'Final answer no longer offers that handoff', 1, 1)
  finish(h)
  expect(await h.confirm(cardId)).toEqual(refuse('stale-handoff'))
  expect(h.handoffs.list()).toEqual([])
})

it('rejects a proposal from a turn interrupted before completion', async () => {
  const h = await host(), cardId = h.offer()
  h.session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  expect(await h.confirm(cardId)).toEqual(refuse('stale-handoff'))
  expect(h.handoffs.list()).toEqual([])
})

it.each<[string, ActionCardFields, string]>([
  ['a different project', { ...payload, projectId: 'other-project' }, 'handoff-unavailable'],
  ['a revised preset', { ...payload, revision: 1 }, 'preset-changed'],
  ['an invalid revision', { ...payload, revision: 1.5 }, 'invalid-handoff'],
  ['a client-supplied brief', { ...payload, brief: { goal: 'Different intent' } }, 'invalid-handoff'],
])('rejects %s rather than granting authority from request fields', async (_label, fields, reason) => {
  const h = await host(), cardId = h.offer()
  finish(h)
  expect(await h.confirm(cardId, fields)).toEqual(refuse(reason))
  expect(h.handoffs.list()).toEqual([])
})

it('does not allow a brief to authorize a release with no exact target', async () => {
  const h = await host()
  const cardId = h.offer({ ...h.brief, authorization: { scope: 'Implement and release', release: 'authorized' } })
  finish(h)
  expect(await h.confirm(cardId)).toEqual(refuse('invalid-handoff'))
  expect(h.handoffs.list()).toEqual([])
})

it('refuses an offer for a different repository even when the live checkout is valid', async () => {
  const h = await host()
  const cardId = h.offer({ ...h.brief, project: { ...h.brief.project, repository: 'other/widgets' } })
  finish(h)
  expect(await h.confirm(cardId)).toEqual(refuse('handoff-unavailable'))
  expect(h.handoffs.list()).toEqual([])
})

it('refuses confirmation when physical project verification fails', async () => {
  const h = await host(), cardId = h.offer()
  finish(h)
  h.verify.mockRejectedValueOnce(new InstallationError(400, 'invalidProject'))
  expect(await h.confirm(cardId)).toEqual(refuse('handoff-unavailable'))
  expect(h.handoffs.list()).toEqual([])
})

it.each<[string, (h: Host) => void, string]>([
  ['Hub retirement', h => h.retire(), 'handoff-unavailable'],
  ['live-root replacement under the same Session ID', h => h.replaceRoot(), 'handoff-unavailable'],
  ['operator access revocation', h => h.share(), 'access-denied'],
  ['a preset change', h => h.changePreset(), 'preset-changed'],
  ['new direct input', h => h.inbox.nextTurn.push(user('Do not proceed yet')), 'stale-handoff'],
])('rechecks %s after awaiting project verification', async (_label, change, reason) => {
  const h = await host(), cardId = h.offer()
  finish(h)
  const entered = deferred(), release = deferred()
  h.verify.mockImplementation(async () => { entered.resolve(); await release.promise })
  const action = h.confirm(cardId)
  await Promise.race([entered.promise, action.then(() => { throw new Error('Expected the valid offer to reach project verification') })])
  change(h)
  release.resolve()
  expect(await action).toEqual(refuse(reason))
  expect(h.handoffs.list()).toEqual([])
})

it('recovers a durable handoff after losing the native decision without dispatching a second plan', async () => {
  let h = await host()
  const cardId = h.offer()
  finish(h)
  vi.spyOn(h.session, 'append').mockImplementationOnce(() => { throw new Error('Native log interrupted') })
  await expect(h.confirm(cardId)).rejects.toThrow('Native log interrupted')
  const [confirmed] = h.handoffs.list()
  expect(confirmed).toMatchObject({ status: 'confirmed' })
  expect(h.decision(cardId)).toBeUndefined()
  await h.runPlanning()
  expect(h.planned.mock.calls).toEqual([[confirmed!.id]])
  const seed = h.session.snapshotEvents()
  await dispose!()
  h = await host({ seed })
  expect(await h.dismiss(cardId)).toEqual({ status: 'settled', decision: {
    action: HANDOFF_CARD, cardId, phase: 'confirmed', data: { handoffId: confirmed!.id },
  } })
  expect(h.handoffs.list()).toEqual([confirmed])
  await h.runPlanning()
  expect(h.planned).not.toHaveBeenCalled()
})
