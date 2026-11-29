/** Installation-level reads shared by the hub shell: GitHub onboarding, the project catalog and the runtime. */
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { ApiError, usePoll, type Call } from './api.ts'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText, type T } from './text.ts'

export interface HubSnapshot {
  onboarding: ApiResponse<'GET onboarding'>
  projects: ApiResponse<'GET projects'>
  runtime: ApiResponse<'GET runtime'>
}
export interface Hub {
  /** The installation views, once all three reads have answered. */
  data: HubSnapshot | undefined
  error: Error | undefined
  reload: () => Promise<void>
  /** The host answers `installationUnavailable`, so the panel keeps its original pages. */
  legacy: boolean
}
const HubContext = createContext<Hub | undefined>(undefined)
export function useHub(): Hub {
  const value = useContext(HubContext)
  if (!value) throw new Error('A hub view rendered outside its hub')
  return value
}
/** Read the installation views together, so a partial answer never mixes two installations. */
const read = async (install: Call): Promise<HubSnapshot> => {
  const [onboarding, projects, runtime] = await Promise.all([
    install('GET onboarding'), install('GET projects'), install('GET runtime')])
  return { onboarding, projects, runtime }
}
export function HubProvider({ children }: { children: ReactNode }) {
  const { install } = usePanel()
  const { restarts } = usePanelData()
  // `usePoll` keeps the last successful views across a restart, so a switch never blanks the rail.
  const { data, error, reload } = usePoll(() => read(install), [install, restarts])
  const hub = useMemo<Hub>(() => ({ data, error, reload,
    legacy: error instanceof ApiError && error.status === 404 && error.details.code === 'installationUnavailable' }), [data, error, reload])
  return <HubContext.Provider value={hub}>{children}</HubContext.Provider>
}

/** Installation refusals the panel words itself; every other failure keeps the host's own message. */
const WORDED = ['githubSetupRequired', 'developmentModelsRequired', 'invalidProject', 'invalidRequest', 'projectConflict',
  'projectBindingImmutable', 'legacyProjectRequired', 'legacyProjectMismatch', 'projectNotFound', 'switching', 'noProject',
  'projectSetupRequired', 'projectScopeRequired', 'staleProject', 'installationUnavailable'] as const
/**
 * Word a failed installation or project request for the operator.
 * A settings conflict carries no code: the block revision moved under the draft, so the panel asks for a refresh instead of
 * retrying a body the host already refused.
 */
export function hubError(t: T, failure: unknown): string {
  const details = failure instanceof ApiError ? failure.details : undefined
  const code = details?.code
  if (code && (WORDED as readonly string[]).includes(code)) return t(`hubError.${code}` as DshSuperagentKey)
  if (failure instanceof ApiError && failure.status === 409 && !details?.user) return t('hubError.settingsConflict')
  return errorText(failure)
}
