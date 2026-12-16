/**
 * Theme setting layers on CF-Server-Monitor:
 *
 *   theme defaults (in code)  ->  CFSM backend `theme_options`  ->  this browser's overrides
 *
 * Backend options are shared by every visitor and need an admin login to save.
 * Browser overrides only affect the current browser (handy for visitors who want a
 * different card size or palette without touching the site configuration).
 */

import type { CfsmConfig } from '@/utils/cfsm'

const OVERRIDES_KEY = 'cfsm-glass:theme-overrides:v1'

export function readBrowserOverrides(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(OVERRIDES_KEY)
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  }
  catch {
    return {}
  }
}

export function writeBrowserOverrides(overrides: Record<string, unknown>): void {
  try {
    if (Object.keys(overrides).length)
      localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides))
    else
      localStorage.removeItem(OVERRIDES_KEY)
  }
  catch {
    // storage may be unavailable (private mode); ignore
  }
}

export function clearBrowserOverrides(): void {
  writeBrowserOverrides({})
}

/** Backend theme_options, with CFSM site defaults filled in for keys the theme has not saved yet. */
export function readBackendThemeOptions(config: CfsmConfig): Record<string, unknown> {
  const options = config.theme_options && typeof config.theme_options === 'object' && !Array.isArray(config.theme_options)
    ? { ...config.theme_options }
    : {}

  if (options.themeMode === undefined) {
    if (config.preferred_theme === 'dark' || config.preferred_theme === 'light')
      options.themeMode = config.preferred_theme
  }
  if (options.statusPageLanguage === undefined) {
    if (config.default_language === 'en')
      options.statusPageLanguage = 'en-US'
    else if (config.default_language === 'zh')
      options.statusPageLanguage = 'zh-CN'
  }
  return options
}

/** Effective settings: backend options overlaid with this browser's overrides. */
export function resolveThemeSettings(config: CfsmConfig): Record<string, unknown> {
  return { ...readBackendThemeOptions(config), ...readBrowserOverrides() }
}
