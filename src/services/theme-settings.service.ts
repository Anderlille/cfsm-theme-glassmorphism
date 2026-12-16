import type { PublicSettings } from '@/utils/api'
import { t } from '@/i18n'
import { requirePermission } from '@/services/auth.service'
import { requestManager } from '@/services/request.service'
import { readBackendThemeOptions } from '@/services/theme-overrides.service'
import { getSharedApi } from '@/utils/api'
import { getConfig, saveThemeOptions } from '@/utils/cfsm'
import { parseNodePingBindings, parsePingTaskIds } from '@/utils/threeNetSettings'

export interface ThreeNetDisplaySettings {
  threeNetPingEnabled?: boolean
  threeNetPingSparkline?: boolean
}

export class ThemeSettingsError extends Error {
  readonly translate: () => string

  constructor(translate: () => string) {
    super(translate())
    this.translate = translate
  }
}

/** Fresh backend theme_options (never includes this browser's local overrides). */
export async function loadBackendThemeOptions(signal?: AbortSignal): Promise<Record<string, unknown>> {
  const config = await getConfig(true, signal)
  return readBackendThemeOptions(config)
}

/**
 * Save the full theme option object to CF-Server-Monitor.
 * POST /api/theme_options only replaces this theme's options, never other site settings.
 */
export async function saveBackendThemeOptions(options: Record<string, unknown>): Promise<PublicSettings> {
  const permission = await requirePermission('advancedTools', { force: true })
  if (!permission.granted)
    throw new ThemeSettingsError(() => t('ping.sessionExpired'))
  return requestManager.run('theme-settings:save', async (signal) => {
    await saveThemeOptions(options, signal)
    return getSharedApi().getPublicSettings(signal, true)
  }, { retryAttempts: 0 })
}

// Adapted from towersip. Patch only edited nodes into freshly fetched settings,
// retaining hidden nodes and settings changed elsewhere since the editor opened.
export async function saveThreeNetPingBindings(changes: Record<string, number[]>, globalIds?: number[], display: ThreeNetDisplaySettings = {}): Promise<PublicSettings> {
  const permission = await requirePermission('advancedTools', { force: true })
  if (!permission.granted)
    throw new ThemeSettingsError(() => t('ping.sessionExpired'))
  return requestManager.run('theme-settings:three-net-save', async (signal) => {
    const settings = await loadBackendThemeOptions(signal)
    const bindings = parseNodePingBindings(settings.threeNetPingNodeTaskBindings)
    for (const [uuid, ids] of Object.entries(parseNodePingBindings(changes))) {
      if (ids.length)
        bindings[uuid] = ids
      else
        delete bindings[uuid]
    }
    settings.threeNetPingTaskIds = JSON.stringify(parsePingTaskIds(globalIds ?? settings.threeNetPingTaskIds))
    settings.threeNetPingNodeTaskBindings = JSON.stringify(bindings)
    if (typeof display.threeNetPingEnabled === 'boolean')
      settings.threeNetPingEnabled = display.threeNetPingEnabled
    if (typeof display.threeNetPingSparkline === 'boolean')
      settings.threeNetPingSparkline = display.threeNetPingSparkline
    await saveThemeOptions(settings, signal)
    return getSharedApi().getPublicSettings(signal, true)
  }, { retryAttempts: 0 })
}
