import type { Context } from '@deepseek-ai/cordis'
import type { ActionCardDecision, ActionCardId, ActionCardProposal, ActionCardResult } from '@deepseek-ai/dsh-action-cards'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { HANDOFF_CARD, HandoffBriefSchema, isDirectHandoffAuthorization } from '../handoff-brief.ts'
import { KV } from '../kv.ts'
import { HandoffConflict, type Handoffs } from './handoffs.ts'
import { InstallationError } from './installation-api.ts'
import type { Store } from './store.ts'

interface Host {
  projectId: string
  store: Pick<Store, 'get' | 'blockRevision'>
  handoffs: Pick<Handoffs, 'confirm'>
  currentHub(sessionId: string): boolean
  verifyProjectBinding(): Promise<void>
}

const PayloadSchema = z.strictObject({ projectId: z.string().min(1), revision: z.int().nonnegative() })
const messageId = (cardId: ActionCardId) => `action-card:${cardId}`
const refused = (reason: 'stale-handoff' | 'invalid-handoff' | 'preset-changed' | 'handoff-unavailable' | 'access-denied'): ActionCardResult =>
  ({ status: 'refused', reason })

/** Native offers may come from the first assistant message of a turn, including a non-final step. */
function isLatestAnswer(agent: Agent, { cardId, turn }: Pick<ActionCardProposal, 'cardId' | 'turn'>): boolean {
  if (agent.status !== 'idle' || agent.inbox.nextTurn.some(message => message.source.kind === 'user')
    || agent.inbox.nextStep.some(message => message.source.kind === 'user')) return false
  const { session } = agent
  let completed = false
  // Read the exact durable tail synchronously at the write boundary, not a pre-verification snapshot.
  for (let i = session.seq - 1; i >= session.inheritedEventCount; i--) {
    const event = session.eventAt(SessionSeq(i))!
    switch (event.type) {
      case 'turn/start': return false
      case 'turn/end':
        if (event.data.turn !== turn || event.data.reason.kind !== 'completed') return false
        completed = true
        break
      case 'user/message':
        if (event.data.source.kind === 'user') return false
        break
      case 'agent/inbox/spliced':
        if (event.data.inserted.some(message => message.source.kind === 'user')) return false
        break
      case 'assistant/message':
        return completed && event.data.turn === turn && event.data.message.id === String(cardId) && !event.data.interrupted
          && !event.data.message.content.some(block => block.type === 'tool-call')
    }
  }
  return false
}

/** Register the native operator action; only the mounted Hub can turn its current offer into durable work. */
export function registerHandoffCard(cards: Context['actionCards'], host: Host): () => void {
  const currentHub = (agent: Agent) => host.currentHub(agent.id) && agent.ctx.get('agents')?.get(agent.id) === agent
  const decisionOf = (agent: Agent, cardId: ActionCardId) => {
    const decisions = cards.view(agent.session).decisions
    return Object.hasOwn(decisions, cardId) ? decisions[cardId] : undefined
  }
  const recordConfirmed = (agent: Agent, cardId: ActionCardId, handoffId: string) => {
    const decision: ActionCardDecision = { action: HANDOFF_CARD, cardId, phase: 'confirmed', data: { handoffId } }
    cards.record(agent, decision)
    return decision
  }
  return cards.register({
    action: HANDOFF_CARD,
    details: HandoffBriefSchema,
    verbs: { confirm: { global: true } },
    async reconcile(agent, { cardId }) {
      if (!currentHub(agent) || decisionOf(agent, cardId)) return
      const receipt = host.store.get(KV.handoffs.confirmationReceipt(agent.id, messageId(cardId)))
      if (receipt) recordConfirmed(agent, cardId, receipt.handoffId)
    },
    async act(agent, proposal, _verb, payload) {
      if (!currentHub(agent)) return refused('handoff-unavailable')
      const parsed = PayloadSchema.safeParse(payload)
      const { cardId, details } = proposal
      const { authorization } = details
      if (!parsed.success || !isDirectHandoffAuthorization(authorization)) return refused('invalid-handoff')
      if (parsed.data.projectId !== host.projectId) return refused('handoff-unavailable')
      const previous = decisionOf(agent, cardId)
      if (previous) return { status: 'settled', decision: previous }
      if (!isLatestAnswer(agent, proposal)) return refused('stale-handoff')
      if (host.store.blockRevision('executor') !== parsed.data.revision) return refused('preset-changed')
      try { await host.verifyProjectBinding() }
      catch (error) {
        if (error instanceof InstallationError) return refused('handoff-unavailable')
        throw error
      }
      if (agent.ctx.get('remoteAccess')?.allows({ kind: 'global' }) !== true) return refused('access-denied')
      if (!currentHub(agent)) return refused('handoff-unavailable')
      if (!isLatestAnswer(agent, proposal)) return refused('stale-handoff')
      if (host.store.blockRevision('executor') !== parsed.data.revision) return refused('preset-changed')
      let handoffId: string
      try {
        const { handoff } = host.handoffs.confirm({ ...details, authorization, confirmedBy: {
          sessionId: agent.id, messageId: messageId(cardId), source: 'action-card',
          text: JSON.stringify({ confirmed: true, brief: details }),
        } })
        handoffId = handoff.id
      } catch (error) {
        if (error instanceof InstallationError || error instanceof HandoffConflict) return refused('handoff-unavailable')
        throw error
      }
      return { status: 'settled', decision: recordConfirmed(agent, cardId, handoffId) }
    },
  })
}
