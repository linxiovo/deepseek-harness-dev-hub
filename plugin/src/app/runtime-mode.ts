import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import { runtimeModeOf, type Machine, type RuntimeMode } from '../deployment.ts'
import { InstallationError } from './installation-api.ts'

export interface RuntimeModeView { mode: RuntimeMode; revision: string | null; writable: boolean }
export interface RuntimeModeSave { mode: RuntimeMode; revision: string }

type NativeModeView = Omit<RuntimeModeView, 'revision'> & { revision: number | null }

const entryId = 'dsh-superagent'

interface ProfileEntryLookup {
  readonly documentPath: string
  entries(): readonly { options: { id: string }; fiber?: Context['fiber'] }[]
}

function describeMode(ctx: Context, machine: Machine, settings: SettingsForms | undefined): NativeModeView {
  const mode = runtimeModeOf(machine)
  const readOnly = { mode, revision: null, writable: false }
  if (!settings) return readOnly
  const editor: ProfileEntryLookup | undefined = ctx.get('configEditor')
  // Use the same profile entry lookup as SettingsForms, and never edit another mounted instance.
  if (!editor || editor.documentPath !== settings.documentPath ||
      editor.entries().find(entry => entry.options.id === entryId)?.fiber !== ctx.fiber) return readOnly
  const descriptor = settings.describe({ redactSecrets: true }).find(({ ns }) => ns === entryId)
  const value = descriptor?.value
  if (descriptor?.applies !== 'live' || !Number.isSafeInteger(descriptor.revision) || descriptor.revision < 0 ||
      !value || typeof value !== 'object' || !('runtimeMode' in value) || value.runtimeMode !== mode) return readOnly
  return { mode, revision: descriptor.revision, writable: settings.writable === true && typeof settings.mutate === 'function' }
}

function publicMode(mode: NativeModeView, mount: string, document: string | undefined): RuntimeModeView {
  // Native form revisions can restart at zero; a delayed request must not address a new mount.
  const revision = mode.revision === null ? null : createHash('sha256')
    .update(`${mount}\0${document}\0${mode.mode}\0${mode.revision}`).digest('hex')
  return { ...mode, revision }
}

export function runtimeModeView(ctx: Context, machine: Machine, mount: string): RuntimeModeView {
  const settings = ctx.get('settings')
  return publicMode(describeMode(ctx, machine, settings), mount, settings?.documentPath)
}

export async function saveRuntimeMode(ctx: Context, machine: Machine, mount: string, input: RuntimeModeSave): Promise<RuntimeModeView> {
  const settings = ctx.get('settings')
  const current = describeMode(ctx, machine, settings)
  if (!settings || !current.writable || current.revision === null) throw new InstallationError(409, 'runtimeModeReadOnly')
  const document = settings.documentPath
  if (input.revision !== publicMode(current, mount, document).revision) throw new InstallationError(409, 'runtimeModeConflict')
  try {
    // The native write rechecks the captured Loader entry and revision inside its profile lock.
    await settings.mutate(entryId, [{ op: 'set', path: ['runtimeMode'], value: input.mode }], current.revision)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT') {
      throw new InstallationError(409, 'runtimeModeConflict')
    }
    throw error
  }
  // Cordis may wrap the same service anew on each lookup; bind readback to the profile document and running entry.
  const active = ctx.get('settings')
  const saved = describeMode(ctx, machine, active)
  if (active?.documentPath !== document || saved.revision === null || saved.mode !== input.mode) {
    throw new Error('The saved runtime mode is not active in the current profile.')
  }
  return publicMode(saved, mount, document)
}
