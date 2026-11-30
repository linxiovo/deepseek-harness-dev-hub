// @vitest-environment jsdom
// First-run guide: GitHub verification, development models, presets, and the first project.
import { act } from 'react'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, settle, all, find, click, type, text, field } from './fixtures/panel.tsx'
import { server, installationState, problemOf, refusal } from './fixtures/panel-server.ts'

usePanel()

const firstRun = (overrides: Parameters<typeof installationState>[0] = {}) => installationState({
  projects: { activeProjectId: null, projects: [] },
  runtime: { mode: 'desktop', status: 'paused', reason: 'noProject', projectId: null, resumedFrom: null },
  ...overrides,
})
const unconfigured = () => firstRun({ onboarding: { status: 'unconfigured' } })
const roles = (...names: string[]) => names.join(zh.listSeparator)
const modelGroup = (label: string) => {
  const group = [...document.querySelectorAll<HTMLElement>('[role="group"]')].find(item => item.getAttribute('aria-label') === label)
  if (!group) throw new Error(`No model group ${label}`)
  return group
}
const modelInputs = (label: string) => [...modelGroup(label).querySelectorAll('input')]
const fillModel = async (label: string, provider: string, model: string) => {
  await type(modelInputs(label)[0]!, provider)
  await type(modelInputs(label)[1]!, model)
}
async function fillFirstProject() {
  await act(async () => { document.querySelector<HTMLInputElement>('.dt-check input')!.click() })
  await settle()
  await type(field<HTMLInputElement>(zh.projectRepository), 'acme/widgets')
  await type(field<HTMLInputElement>(zh.projectWorkspace), '/work/widgets')
  await type(field<HTMLInputElement>(zh.projectBaseRef), 'main')
}

it('opens a fresh installation at GitHub and keeps project creation unreachable', async () => {
  server.installation = unconfigured()
  await mount()
  expect(text()).toContain(zh.onboardingTitle)
  expect(text()).toContain(zh.onboardingStepGithub)
  expect(document.querySelector('.dt-tabs')).toBeNull()
  const verify = () => find(zh.githubVerify) as HTMLButtonElement
  expect(verify().disabled).toBe(true)
  await type(field<HTMLInputElement>(zh.githubCliLabel), 'gh')
  expect(verify().disabled).toBe(false)
  expect(server.requests.every(request => request.method === 'GET')).toBe(true)
})

it('shows a refused GitHub check as the result of that attempt, not as a connection', async () => {
  server.installation = unconfigured()
  server.verifyGithub = () => ({ status: 'blocked', problem: problemOf('agentCliSignedOut') })
  await mount()
  await type(field<HTMLInputElement>(zh.githubCliLabel), 'gh')
  await click(zh.githubVerify)
  expect(text()).toContain(zh.githubBlocked)
  expect(text()).toContain(zh['setup.agentCliSignedOut'])
  expect(server.requests.find(request => request.path === 'onboarding/github/verify'))
    .toMatchObject({ method: 'POST', body: { cli: 'gh' } })
  // A refused candidate never replaces the saved installation, and never unlocks the next step.
  expect(server.installation!.onboarding.status).toBe('unconfigured')
  expect((find(zh.githubVerify) as HTMLButtonElement).disabled).toBe(false)
  expect(document.querySelector('.dt-check')).toBeNull()
})

it('saves the whole Executor block so untouched fields survive, and never resends a conflicting revision', async () => {
  const executor = server.settings.executor
  server.settings.executor = { ...executor, backendModel: null, frontendModel: null }
  server.installation = firstRun()
  await mount()
  expect(text()).toContain(zh.modelsMissing.replace('{roles}', roles(zh.modelBackend, zh.modelFrontend)))
  expect((find(zh.saveModels) as HTMLButtonElement).disabled).toBe(true)
  await fillModel(zh.modelBackend, 'fixture', 'backend')
  expect((find(zh.saveModels) as HTMLButtonElement).disabled).toBe(true)
  await fillModel(zh.modelFrontend, 'fixture', 'frontend')
  // The revision moved under the draft: ask for a refresh instead of silently sending the old body again.
  server.revisions.executor = 7
  await click(zh.saveModels)
  expect(text()).toContain(zh['hubError.settingsConflict'])
  expect(server.requests.filter(request => request.path === 'settings/executor')).toHaveLength(1)
  expect(server.settings.executor.backendModel).toBeNull()
  server.revisions.executor = 0
  await click(zh.saveModels)
  const saved = server.requests.filter(request => request.path === 'settings/executor').at(-1)!
  expect(saved.body).toMatchObject({ revision: 0, value: {
    backendModel: { provider: 'fixture', model: 'backend' }, frontendModel: { provider: 'fixture', model: 'frontend' },
    maxWorkers: executor.maxWorkers, prepare: executor.prepare, directory: executor.directory,
    blockedCommands: executor.blockedCommands } })
  // The stored models satisfy onboarding, so the guide moves to its last step.
  expect(text()).toContain(zh.presetTitle)
})

it('states the effective presets and the desktop window, then creates the first project after confirmation', async () => {
  server.installation = firstRun()
  await mount()
  expect(all('.dt-kv dd').map(item => item.textContent)).toEqual(['3', zh.noCap, zh.noCap, '3 次无进展 / 900 秒空闲'])
  expect(text()).toContain(zh.runtimeDesktopNotice)
  const create = () => find(zh.firstProjectCreate) as HTMLButtonElement
  expect(create().disabled).toBe(true)
  await fillFirstProject()
  expect(create().disabled).toBe(false)
  await click(create())
  expect(server.requests.find(request => request.path === 'projects' && request.method === 'POST'))
    .toMatchObject({ body: { repository: 'acme/widgets', workspace: '/work/widgets', baseRef: 'main' } })
  // The first project ends the guide and opens the workspace around it.
  expect(text()).toContain(zh['tab.overview'])
  expect(document.querySelector('.dt-hub')).not.toBeNull()
})

it('keeps the legacy binding instructions in front of the operator instead of a bare conflict', async () => {
  server.installation = firstRun()
  server.createProject = () => refusal(409, 'Register the existing installation repository and workspace before adding another project.',
    { code: 'legacyProjectRequired' })
  await mount()
  await fillFirstProject()
  await click(zh.firstProjectCreate)
  expect(text()).toContain(zh['hubError.legacyProjectRequired'])
  expect(server.installation!.projects.projects).toHaveLength(0)
  // The guide stays open with the submitted values, so the operator can follow the instruction.
  expect((field<HTMLInputElement>(zh.projectRepository)).value).toBe('acme/widgets')
})
