/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

const initialSelections = new WeakMap<Agent, Promise<void>>()

/** Seed the initial Session choice consumed by the host before step preparation. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null | (() => RoleModel | null),
  authorize?: () => void): Promise<void> {
  authorize?.()
  const { session } = agent
  if (session.requestHeader()) return
  const initialized = initialSelections.get(agent)
  if (initialized) return initialized
  if (!session.snapshotEvents().findLast(event => event.type === 'model/selection')) {
    const configured = typeof model === 'function' ? model() : model
    if (!configured) return
    const resolved = await resolveRoleModel(ctx, configured)
    authorize?.()
    if (session.requestHeader()) return
    const concurrent = initialSelections.get(agent)
    if (concurrent) return concurrent
    // The native model projection consumes this Session-local event, without updating the host default.
    if (!session.snapshotEvents().findLast(event => event.type === 'model/selection')) session.append('model/selection', resolved)
  }
  const ready = ctx.sessionPersistence.flush().catch((error: unknown) => {
    initialSelections.delete(agent)
    throw error
  })
  initialSelections.set(agent, ready)
  await ready
}
