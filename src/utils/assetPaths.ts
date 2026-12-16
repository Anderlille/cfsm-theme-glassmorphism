/**
 * Runtime asset locations on CF-Server-Monitor.
 *
 * CFSM only serves a theme's `index.html` and `assets/` directory, so bundled images live
 * under `/assets/images/`. Flags are shared with the built-in skin at `/flags/<code>.svg`
 * (lowercase ISO code), as the CFSM theme guide asks themes not to bundle them.
 */

export const IMAGE_BASE = '/assets/images'

export function flagUrl(code: string | null | undefined): string {
  const normalized = String(code ?? '').trim().toLowerCase()
  return normalized ? `/flags/${normalized}.svg` : '/flags/un.svg'
}
