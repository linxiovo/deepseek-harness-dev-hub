import { z } from 'zod'
import { releaseNamePattern, releaseScopePattern, type ReleaseTarget } from './core/handoff.ts'

export const HANDOFF_CARD = 'dsh-superagent-handoff'

const AuthorizationSchema = z.strictObject({
  scope: z.string().trim().min(1), release: z.enum(['authorized', 'not-authorized']),
  releaseTarget: z.strictObject({ environment: z.string(), target: z.string(), scope: z.string() }).optional(),
})

/** The exact product brief displayed before either native or direct-message approval. */
export const HandoffBriefSchema = z.strictObject({
  project: z.strictObject({ repository: z.string().trim().min(1), workspace: z.string().trim().min(1) }),
  goal: z.string().trim().min(1),
  constraints: z.array(z.string().trim().min(1)),
  acceptanceScope: z.array(z.string().trim().min(1)).min(1),
  ['authorization']: AuthorizationSchema,
})

type DirectHandoffAuthorization = { scope: string; release: 'not-authorized' }
  | { scope: string; release: 'authorized'; releaseTarget: ReleaseTarget }

export function isDirectHandoffAuthorization(authorization: z.infer<typeof AuthorizationSchema>): authorization is DirectHandoffAuthorization {
  if (authorization.release === 'not-authorized') return authorization.releaseTarget === undefined
  const target = authorization.releaseTarget
  return !!target && releaseNamePattern.test(target.environment) && releaseNamePattern.test(target.target)
    && releaseScopePattern.test(target.scope)
}
