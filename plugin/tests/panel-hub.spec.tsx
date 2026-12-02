// @vitest-environment jsdom
// The multi-project workspace: the rail, switching, per-role progress, and the old-host fallback.
import { act } from 'react'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, settle, all, find, click, text, field } from './fixtures/panel.tsx'
import { server, installationState, planGraph, projectView, refusal } from './fixtures/panel-server.ts'

usePanel()

const twoProjects = () => installationState({ projects: { activeProjectId: 'p1', projects: [
  projectView(), projectView({ id: 'p2', repository: 'acme/api', workspace: '/work/api' })] } })
const row = (name: string) => {
  const found = all('.dt-hub-project').find(item => item.textContent?.includes(name))
  if (!found) throw new Error(`No project row ${name}`)
  return found as HTMLButtonElement
}
const stats = () => all('.dt-stat').map(item => item.textContent)
/** Asks every polling view to read again, the way a tab becoming visible does. */
const refresh = async () => {
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
}

it('lists every project, marks the mounted one, and leaves the others unmounted rather than zero', async () => {
  server.installation = twoProjects()
  await mount()
  expect(all('.dt-hub-project')).toHaveLength(2)
  expect(row('acme/widgets').getAttribute('aria-current')).toBe('true')
  expect(row('acme/api').getAttribute('aria-current')).toBeNull()
  expect(row('acme/api').textContent).toContain(zh.projectInactive)
  // The mounted project answers its own counts; another project's store is not read at all.
  expect(row('acme/widgets').textContent).toContain(zh.projectAwaiting)
  expect(row('acme/widgets').textContent).toContain(zh.projectRunning)
  expect(server.requests.some(request => request.path === 'attention/summary')).toBe(true)
  // The native tabs carry the sub-views.
  expect(all('[role="tab"]').map(item => item.textContent)).toEqual([zh['tab.overview'], zh['tab.plan'], zh['tab.source'], zh['tab.trigger'],
    zh['tab.eval'], zh['tab.execution'], zh['tab.settings']])
  await click(zh.projectNew)
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(field<HTMLInputElement>(zh.projectRepository).value).toBe('')
})

it('waits for the runtime to mount the target before calling a switch done', async () => {
  server.installation = twoProjects()
  server.selectProject = id => ({ project: server.installation!.projects.projects.find(item => item.id === id)!, restarting: true })
  await mount()
  await click(row('acme/api'))
  expect(server.requests.find(request => request.path === 'projects/p2/select')).toMatchObject({ method: 'POST' })
  expect(text()).toContain(zh.projectSwitchingTo.replace('{repository}', 'acme/api'))
  // A selection response is not a mount: rows stay disabled and the old project stays current.
  expect(row('acme/widgets').getAttribute('aria-current')).toBe('true')
  expect(row('acme/api').disabled).toBe(true)
  server.installation!.runtime = { ...server.installation!.runtime, projectId: 'p2', reason: null }
  await refresh()
  expect(row('acme/api').getAttribute('aria-current')).toBe('true')
  expect(text()).not.toContain(zh.projectSwitchingTo.replace('{repository}', 'acme/api'))
})

it('sums each plan’s own stats per role and never reads a status into them', async () => {
  server.installation = installationState()
  server.plans = [planGraph({ backend: { total: 3, delivered: 2 }, frontend: { total: 2, delivered: 1 }, running: 1, awaitingHuman: 1 })]
  await mount()
  expect(stats()).toContain(`${zh.progressBackend}2 / 3`)
  expect(stats()).toContain(`${zh.progressFrontend}1 / 2`)
  expect(stats()).toContain(`${zh.executingLabel}1`)
  expect(stats()).toContain(`${zh.projectAwaiting}1`)
  expect(stats()).toContain(`${zh.progressPlans}1`)
  // A plan still in progress with someone to answer is shown as running work, not as stopped or complete.
  expect(text()).not.toContain('completed')
})

it('shows the plans it could not read instead of filling zeros, and still counts the rest', async () => {
  server.installation = installationState()
  server.plans = [planGraph({ id: 'plan-a', backend: { total: 2, delivered: 1 } }), planGraph({ id: 'plan-b' })]
  server.failPlans = ['plan-b']
  await mount()
  expect(stats()).toContain(`${zh.progressBackend}1 / 2`)
  expect(stats()).toContain(`${zh.progressPlans}1`)
  expect(text()).toContain(zh.progressPartial.replace('{count}', '1'))
})

it('keeps the original six tabs when the host has no installation management', async () => {
  await mount()
  expect(document.querySelector('.dt-hub')).toBeNull()
  expect(all('[role="tab"]')).toHaveLength(6)
  expect(text()).toContain(zh.pendingTickets)
})

it('keeps a switch refusal on the rail and leaves the row ready for a retry', async () => {
  server.installation = twoProjects()
  server.selectProject = () => refusal(409, 'Wait for the project transition to finish.', { code: 'switching' })
  await mount()
  await click(row('acme/api'))
  expect(text()).toContain(zh['hubError.switching'])
  expect(server.requests.filter(request => request.path === 'projects/p2/select')).toHaveLength(1)
  expect(row('acme/api').disabled).toBe(false)
})

it('disables new projects while the installation is incomplete and names what is missing', async () => {
  server.settings.executor = { ...server.settings.executor, backendModel: null }
  server.installation = installationState()
  await mount()
  expect(text()).toContain(zh.hubNoticeModels.replace('{roles}', zh.modelBackend))
  expect((find(zh.projectNew) as HTMLButtonElement).disabled).toBe(true)
})
