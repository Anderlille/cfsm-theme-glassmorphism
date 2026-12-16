/**
 * CF-Server-Monitor (CFSM) client and data adapters.
 *
 * The Glassmorphism UI was written against Komari's data model (Client / NodeStatus /
 * StatusRecord / PingRecord). Instead of rewriting every component, this module talks to
 * the public CFSM theme API and converts its payloads into those shapes:
 *
 * - GET  /api/config         site config, login state, theme_options, Turnstile
 * - GET  /api/servers        server list + latest metrics (home page)
 * - GET  /api/server?id=     single server (detail page)
 * - GET  /api/history/all    history rows (load + ping/loss)
 * - POST /api/theme_options  save this theme's settings (needs admin login)
 * - WS   /api/ws             realtime batchUpdate push (see utils/cfsmRealtime.ts)
 *
 * @see https://github.com/huilang-me/CF-Server-Monitor/blob/main/theme-develop.md
 */

import type { Client, GpuDetailedInfo, NodeStatus, NodeStatusPing, PingRecord, PingTaskInfo, StatusRecord } from '@/utils/rpc'

// ==================== Constants ====================

const MB = 1024 * 1024
const GB = 1024 * 1024 * 1024
export const ONLINE_THRESHOLD_MS = 5 * 60 * 1000
/** CFSM only accepts these `hours` values for /api/history/all. */
export const HISTORY_HOURS_OPTIONS = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168] as const
/** Guests can read at most 24h of history. */
export const GUEST_HISTORY_MAX_HOURS = 24
export const MAX_HISTORY_HOURS = 168
const REQUEST_TIMEOUT_MS = 30_000
const CONFIG_TTL_MS = 60_000
const LIST_TTL_MS = 2_000
const HISTORY_TTL_MS = 60_000
const RECENT_MAX_POINTS = 300
const RECENT_MAX_AGE_MS = 15 * 60 * 1000
const JWT_STORAGE_KEY = 'jwt_token'
const TURNSTILE_STORAGE_KEY = 'cfsm-glass:turnstile-verified:v1'
const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

// ==================== Types ====================

type ProbeValue = number | null | false

export interface CfsmDiskIo {
  read_bps?: number
  write_bps?: number
  read_iops?: number
  write_iops?: number
  await_ms?: number
  util?: number
}

export interface CfsmLatencyPoint {
  ts: number
  [key: string]: ProbeValue | undefined
}

export interface CfsmServer {
  id: string
  name?: string
  server_group?: string
  tags?: string
  price?: string | number
  billing_cycle?: string
  auto_renewal?: string | number | boolean
  currency?: string
  expire_date?: string
  traffic_limit?: string | number
  traffic_calc_type?: string
  reset_day?: number
  report_interval?: number
  wss_report_interval?: number
  is_hidden?: string | number | boolean
  sort_order?: number
  cpu?: number
  load_avg?: string
  net_in_speed?: number
  net_out_speed?: number
  net_rx?: number
  net_tx?: number
  net_rx_monthly?: number
  net_tx_monthly?: number
  processes?: number
  tcp_conn?: number
  udp_conn?: number
  ram_total?: number
  ram_used?: number
  swap_total?: number
  swap_used?: number
  disk_total?: number
  disk_used?: number
  disk?: CfsmDiskIo
  cpu_cores?: number
  cpu_info?: string
  gpu_info?: unknown
  arch?: string
  os?: string
  kernel_version?: string
  region?: string
  ip_v4?: string
  ip_v6?: string
  boot_time?: string | number
  agent_version?: string
  last_updated?: number
  timestamp?: number
  is_online?: boolean
  ping?: CfsmLatencyPoint[]
  loss?: CfsmLatencyPoint[]
  latestReportUpdates?: CfsmReportUpdate[]
  [key: string]: unknown
}

export interface CfsmSample {
  ts: number
  data?: Partial<CfsmServer>
  payload?: Partial<CfsmServer>
  metrics?: Partial<CfsmServer>
}

export interface CfsmReportUpdate {
  serverId: string
  reportTs?: number
  reportAgeMs?: number
  samples?: CfsmSample[]
}

export interface CfsmSysConfig {
  show_price?: boolean
  show_expire?: boolean
  show_tf?: boolean
  show_three_net_details?: boolean
  long_history_points?: number
  [key: string]: unknown
}

export interface CfsmServersResponse {
  servers: CfsmServer[]
  latestReportUpdates?: CfsmReportUpdate[]
  stats?: Record<string, number>
  regionStats?: Record<string, number>
  sysConfig?: CfsmSysConfig
}

export interface CfsmConfig {
  version?: string
  last_workers_version?: string | null
  last_agent_version?: string | null
  is_public?: boolean
  authorization?: boolean
  turnstile_enabled?: boolean
  turnstile_login_enabled?: boolean
  turnstile_site_key?: string
  site_title?: string
  preferred_theme?: string
  default_language?: string
  theme_options?: Record<string, unknown>
  verified?: boolean
  turnstile_verified?: string | null
  frontend_ws_timeout_minutes?: number
  long_history_points?: number
  latency_window?: { points?: number, hours?: number }
  [key: string]: unknown
}

export interface CfsmHistoryRow extends Partial<CfsmServer> {
  timestamp: number
}

export class CfsmError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'CfsmError'
    this.status = status
  }
}

// ==================== API base / credentials ====================

function readApiBase(): string {
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="apiBase"]')?.getAttribute('content') ?? ''
    const first = meta.split(',').map(item => item.trim()).find(Boolean)
    if (first)
      return first.replace(/\/+$/, '')
  }
  const envBase = (import.meta.env.VITE_CFSM_API_BASE as string | undefined)?.trim()
  if (envBase)
    return envBase.replace(/\/+$/, '')
  return typeof window !== 'undefined' ? window.location.origin : ''
}

export const apiBase = readApiBase()

export function isSameOriginApi(): boolean {
  try {
    return new URL(apiBase, window.location.href).origin === window.location.origin
  }
  catch {
    return true
  }
}

/** JWT stored by the CFSM admin panel (same origin). The cfsm_auth cookie is sent automatically as well. */
export function getStoredJwt(): string {
  try {
    return localStorage.getItem(JWT_STORAGE_KEY) || ''
  }
  catch {
    return ''
  }
}

function getTurnstileVerified(): string {
  try {
    const raw = sessionStorage.getItem(TURNSTILE_STORAGE_KEY)
    if (!raw)
      return ''
    const parsed = JSON.parse(raw) as { value?: string, expires?: number }
    if (!parsed.value || !parsed.expires || parsed.expires < Date.now()) {
      sessionStorage.removeItem(TURNSTILE_STORAGE_KEY)
      return ''
    }
    return parsed.value
  }
  catch {
    return ''
  }
}

function storeTurnstileVerified(value: string): void {
  try {
    // The backend credential lives 1 hour; refresh a little earlier.
    sessionStorage.setItem(TURNSTILE_STORAGE_KEY, JSON.stringify({ value, expires: Date.now() + 55 * 60 * 1000 }))
  }
  catch {
    // ignore storage errors
  }
}

function clearTurnstileVerified(): void {
  try {
    sessionStorage.removeItem(TURNSTILE_STORAGE_KEY)
  }
  catch {
    // ignore
  }
}

function buildHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra }
  const jwt = getStoredJwt()
  if (jwt)
    headers.Authorization = `Bearer ${jwt}`
  const verified = getTurnstileVerified()
  if (verified && !headers['X-Turnstile-Token'])
    headers['X-Turnstile-Verified'] = verified
  return headers
}

function linkAbortSignal(controller: AbortController, signal?: AbortSignal): () => void {
  if (!signal)
    return () => {}
  const abort = () => controller.abort()
  if (signal.aborted) {
    abort()
    return () => {}
  }
  signal.addEventListener('abort', abort, { once: true })
  return () => signal.removeEventListener('abort', abort)
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
  /** Internal: whether a Turnstile retry is still allowed. */
  allowTurnstile?: boolean
}

async function rawRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const controller = new AbortController()
  const unlink = linkAbortSignal(controller, options.signal)
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const headers = buildHeaders(options.headers)
  if (options.body !== undefined)
    headers['Content-Type'] = 'application/json'

  let response: Response
  try {
    response = await fetch(`${apiBase}${path}`, {
      method: options.method ?? 'GET',
      headers,
      credentials: isSameOriginApi() ? 'same-origin' : 'omit',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    })
  }
  catch (error) {
    throw new CfsmError(`Network error: ${error instanceof Error ? error.message : String(error)}`, 0)
  }
  finally {
    clearTimeout(timer)
    unlink()
  }

  let payload: unknown = null
  try {
    payload = await response.json()
  }
  catch {
    payload = null
  }

  if (!response.ok) {
    const message = payload && typeof payload === 'object'
      ? String((payload as Record<string, unknown>).error ?? (payload as Record<string, unknown>).message ?? `HTTP ${response.status}`)
      : `HTTP ${response.status}`

    // Turnstile verification required or expired: solve it once, then retry.
    if (response.status === 403 && options.allowTurnstile !== false) {
      clearTurnstileVerified()
      const solved = await ensureTurnstile(true).catch(() => false)
      if (solved)
        return rawRequest<T>(path, { ...options, allowTurnstile: false })
    }
    throw new CfsmError(message, response.status)
  }

  if (payload === null)
    throw new CfsmError('Invalid JSON response', response.status)
  return payload as T
}

// ==================== Turnstile ====================

interface TurnstileApi {
  render: (element: HTMLElement, options: Record<string, unknown>) => string
  remove?: (widgetId: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

let turnstileScriptPromise: Promise<void> | null = null
let turnstilePromise: Promise<boolean> | null = null

function loadTurnstileScript(): Promise<void> {
  if (window.turnstile)
    return Promise.resolve()
  if (turnstileScriptPromise)
    return turnstileScriptPromise
  turnstileScriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = TURNSTILE_SCRIPT
    script.async = true
    script.defer = true
    script.onload = () => resolve()
    script.onerror = () => {
      turnstileScriptPromise = null
      reject(new CfsmError('Turnstile script failed to load', 0))
    }
    document.head.appendChild(script)
  })
  return turnstileScriptPromise
}

function solveTurnstile(siteKey: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    loadTurnstileScript().then(() => {
      const overlay = document.createElement('div')
      overlay.setAttribute('data-cfsm-turnstile', '')
      overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.35);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);'
      const box = document.createElement('div')
      box.style.cssText = 'padding:16px;border-radius:14px;background:rgba(255,255,255,.75);box-shadow:0 10px 40px rgba(0,0,0,.2);'
      overlay.appendChild(box)
      document.body.appendChild(overlay)

      let widgetId = ''
      const finish = (ok: boolean) => {
        try {
          if (widgetId)
            window.turnstile?.remove?.(widgetId)
        }
        catch {
          // ignore
        }
        overlay.remove()
        resolve(ok)
      }

      widgetId = window.turnstile!.render(box, {
        'sitekey': siteKey,
        'callback': async (token: string) => {
          try {
            const result = await rawRequest<CfsmConfig>('/api/config', {
              headers: { 'X-Turnstile-Token': token },
              allowTurnstile: false,
            })
            if (result.turnstile_verified)
              storeTurnstileVerified(result.turnstile_verified)
            configCache = { value: result, at: Date.now() }
            finish(result.verified !== false)
          }
          catch {
            finish(false)
          }
        },
        'error-callback': () => finish(false),
        'expired-callback': () => finish(false),
      })
    }).catch(() => resolve(false))
  })
}

/**
 * Make sure the visitor passed Turnstile when the site enables it.
 * Returns true when no verification is required or it succeeded.
 */
export async function ensureTurnstile(force = false): Promise<boolean> {
  const config = await getConfig(force).catch(() => null)
  if (!config?.turnstile_enabled || !config.turnstile_site_key)
    return true
  if (!force && (config.verified || getTurnstileVerified()))
    return true
  if (!turnstilePromise) {
    turnstilePromise = solveTurnstile(config.turnstile_site_key).finally(() => {
      turnstilePromise = null
    })
  }
  return turnstilePromise
}

// ==================== Endpoint wrappers ====================

let configCache: { value: CfsmConfig, at: number } | null = null
let configPromise: Promise<CfsmConfig> | null = null

export async function getConfig(force = false, signal?: AbortSignal): Promise<CfsmConfig> {
  if (!force && configCache && Date.now() - configCache.at < CONFIG_TTL_MS)
    return configCache.value
  if (!force && configPromise)
    return configPromise
  const promise = rawRequest<CfsmConfig>('/api/config', { signal, allowTurnstile: false }).then((config) => {
    if (config.turnstile_verified)
      storeTurnstileVerified(config.turnstile_verified)
    configCache = { value: config, at: Date.now() }
    updateProbeNames(config)
    return config
  }).finally(() => {
    if (configPromise === promise)
      configPromise = null
  })
  configPromise = promise
  return promise
}

export function getCachedConfig(): CfsmConfig | null {
  return configCache?.value ?? null
}

export function invalidateConfig(): void {
  configCache = null
}

export function isAuthorized(): boolean {
  return configCache?.value.authorization === true
}

let listCache: { value: CfsmServersResponse, at: number } | null = null
let listPromise: Promise<CfsmServersResponse> | null = null
let lastSysConfig: CfsmSysConfig = {}

export function getLastSysConfig(): CfsmSysConfig {
  return lastSysConfig
}

export async function fetchServers(signal?: AbortSignal, force = false): Promise<CfsmServersResponse> {
  if (!force && listCache && Date.now() - listCache.at < LIST_TTL_MS)
    return listCache.value
  if (listPromise)
    return listPromise
  const promise = rawRequest<CfsmServersResponse>('/api/servers', { signal }).then((data) => {
    const servers = Array.isArray(data?.servers) ? data.servers.filter(server => server && typeof server.id === 'string') : []
    const result: CfsmServersResponse = { ...data, servers }
    lastSysConfig = data?.sysConfig ?? {}
    updateProbeNames(lastSysConfig)
    replaceRawServers(servers)
    ingestReportUpdates(data?.latestReportUpdates)
    listCache = { value: result, at: Date.now() }
    return result
  }).finally(() => {
    if (listPromise === promise)
      listPromise = null
  })
  listPromise = promise
  return promise
}

export async function fetchServer(id: string, signal?: AbortSignal): Promise<CfsmServer> {
  const server = await rawRequest<CfsmServer>(`/api/server?id=${encodeURIComponent(id)}`, { signal })
  if (!server || typeof server.id !== 'string')
    throw new CfsmError('Server not found', 404)
  if (server.sysConfig && typeof server.sysConfig === 'object')
    updateProbeNames(server.sysConfig as Record<string, unknown>)
  mergeRawServer(server.id, server, true)
  ingestReportUpdates(server.latestReportUpdates)
  return getRawServer(server.id) ?? server
}

export function snapHistoryHours(hours: number): number {
  const limit = isAuthorized() ? MAX_HISTORY_HOURS : GUEST_HISTORY_MAX_HOURS
  const wanted = Math.min(Math.max(hours, HISTORY_HOURS_OPTIONS[0]), limit)
  return HISTORY_HOURS_OPTIONS.find(option => option >= wanted - 1e-6) ?? limit
}

const historyCache = new Map<string, { at: number, promise: Promise<CfsmHistoryRow[]> }>()

export async function fetchHistory(id: string, hours: number, signal?: AbortSignal): Promise<CfsmHistoryRow[]> {
  const safeHours = snapHistoryHours(hours)
  const key = `${id}:${safeHours}`
  const cached = historyCache.get(key)
  if (cached && Date.now() - cached.at < HISTORY_TTL_MS)
    return cached.promise

  const promise = rawRequest<unknown>(`/api/history/all?id=${encodeURIComponent(id)}&hours=${safeHours}`, { signal })
    .then(rows => (Array.isArray(rows) ? rows : []) as CfsmHistoryRow[])
  historyCache.set(key, { at: Date.now(), promise })
  promise.catch(() => historyCache.delete(key))
  return promise
}

export async function saveThemeOptions(themeOptions: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const result = await rawRequest<{ success?: boolean, theme_options?: Record<string, unknown> }>('/api/theme_options', {
    method: 'POST',
    body: { theme_options: themeOptions },
    signal,
  })
  invalidateConfig()
  return result.theme_options ?? themeOptions
}

/** Run async jobs with a small concurrency cap (used for multi-node history). */
export async function mapLimit<T, R>(items: T[], limit: number, job: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await job(items[index] as T)
    }
  })
  await Promise.all(workers)
  return results
}

// ==================== Raw server store ====================

const rawServers = new Map<string, CfsmServer>()

export function getRawServer(id: string): CfsmServer | undefined {
  return rawServers.get(id)
}

export function getRawServers(): CfsmServer[] {
  return [...rawServers.values()]
}

function replaceRawServers(servers: CfsmServer[]): void {
  const ids = new Set(servers.map(server => server.id))
  for (const id of [...rawServers.keys()]) {
    if (!ids.has(id))
      rawServers.delete(id)
  }
  for (const server of servers)
    mergeRawServer(server.id, server, true)
}

/** Merge a (partial) CFSM server payload into the local store. */
export function mergeRawServer(id: string, patch: Partial<CfsmServer>, fromRest = false): CfsmServer {
  const current = rawServers.get(id) ?? { id }
  const next: CfsmServer = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || key === 'latestReportUpdates' || key === 'sysConfig')
      continue
    // REST keeps latency windows; WS samples never carry them.
    if (!fromRest && (key === 'ping' || key === 'loss'))
      continue
    next[key] = value
  }
  next.id = id
  rawServers.set(id, next)
  return next
}

export function clearRawServers(): void {
  rawServers.clear()
  recentBuffers.clear()
  listCache = null
}

// ==================== Realtime sample buffer (detail "live" chart) ====================

const recentBuffers = new Map<string, StatusRecord[]>()

export function pushRecentRecord(id: string, record: StatusRecord): void {
  const buffer = recentBuffers.get(id) ?? []
  const ts = Date.parse(record.time)
  const last = buffer.at(-1)
  if (last && Date.parse(last.time) === ts)
    buffer[buffer.length - 1] = record
  else if (!last || Date.parse(last.time) < ts)
    buffer.push(record)
  else
    return
  const minTs = Date.now() - RECENT_MAX_AGE_MS
  while (buffer.length > RECENT_MAX_POINTS || (buffer.length > 1 && Date.parse(buffer[0]!.time) < minTs))
    buffer.shift()
  recentBuffers.set(id, buffer)
}

export function getRecentRecords(id: string): StatusRecord[] {
  return [...(recentBuffers.get(id) ?? [])]
}

export function seedRecentRecords(id: string, records: StatusRecord[]): void {
  for (const record of [...records].sort((a, b) => Date.parse(a.time) - Date.parse(b.time)))
    pushRecentRecord(id, record)
}

export function sampleMetrics(sample: CfsmSample): Partial<CfsmServer> {
  return sample.data || sample.payload || sample.metrics || {}
}

/** Apply REST/WS report updates. Returns the ids that changed. */
export function ingestReportUpdates(updates: CfsmReportUpdate[] | undefined, fromRest = true): string[] {
  const changed = new Set<string>()
  if (!Array.isArray(updates))
    return []
  for (const update of updates) {
    if (!update?.serverId)
      continue
    const samples = [...(update.samples ?? [])].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
    for (const sample of samples) {
      const metrics = sampleMetrics(sample)
      const ts = toMs(sample.ts) || Date.now()
      // REST replay can be older than the list snapshot: only fill the realtime buffer.
      const current = rawServers.get(update.serverId)
      const currentTs = current ? latestTimestamp(current) : 0
      const merged = fromRest && currentTs > ts
        ? { ...(current ?? { id: update.serverId }), ...metrics }
        : mergeRawServer(update.serverId, { ...metrics, timestamp: ts, last_updated: ts })
      pushRecentRecord(update.serverId, serverToStatusRecord(merged as CfsmServer, ts))
      changed.add(update.serverId)
    }
  }
  return [...changed]
}

// ==================== Probe targets (CT / CU / CM / BGP / Node 1-4) ====================

interface ProbeTarget {
  id: number
  key: string
  nameKey: string
  fallback: string
}

export const PROBE_TARGETS: ProbeTarget[] = [
  { id: 1, key: 'ct', nameKey: 'custom_ct_name', fallback: '电信' },
  { id: 2, key: 'cu', nameKey: 'custom_cu_name', fallback: '联通' },
  { id: 3, key: 'cm', nameKey: 'custom_cm_name', fallback: '移动' },
  { id: 4, key: 'bd', nameKey: 'custom_bd_name', fallback: 'BGP' },
  { id: 5, key: 'node_1', nameKey: 'node_1_name', fallback: 'Node 1' },
  { id: 6, key: 'node_2', nameKey: 'node_2_name', fallback: 'Node 2' },
  { id: 7, key: 'node_3', nameKey: 'node_3_name', fallback: 'Node 3' },
  { id: 8, key: 'node_4', nameKey: 'node_4_name', fallback: 'Node 4' },
]

const probeNames = new Map<string, string>()

function updateProbeNames(source: Record<string, unknown> | undefined): void {
  if (!source)
    return
  for (const target of PROBE_TARGETS) {
    const value = source[target.nameKey]
    if (typeof value === 'string' && value.trim())
      probeNames.set(target.key, value.trim())
  }
}

export function probeName(target: ProbeTarget): string {
  return probeNames.get(target.key) || target.fallback
}

function readProbe(value: unknown): ProbeValue | undefined {
  if (value === undefined)
    return undefined
  if (value === false || value === '' || value === 'false')
    return false
  if (value === null)
    return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** Probe targets that any loaded server reports (falls back to CT/CU/CM/BGP). */
export function activeProbeTargets(): ProbeTarget[] {
  const servers = getRawServers()
  const active = PROBE_TARGETS.filter(target => servers.some((server) => {
    const ping = readProbe(server[`ping_${target.key}`])
    const loss = readProbe(server[`loss_${target.key}`])
    return (ping !== undefined && ping !== false) || (loss !== undefined && loss !== false)
  }))
  return active.length ? active : PROBE_TARGETS.slice(0, 4)
}

export function getPingTasks(): PingTaskInfo[] {
  return activeProbeTargets().map((target, index) => ({
    id: target.id,
    weight: index,
    name: probeName(target),
    interval: 60,
    loss: 0,
    default_on: true,
    type: 'icmp',
  }))
}

// ==================== Value helpers ====================

function num(value: unknown): number {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : 0
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

export function toMs(value: unknown): number {
  const n = num(value)
  if (n <= 0)
    return 0
  return n < 1e12 ? n * 1000 : n
}

function latestTimestamp(server: Partial<CfsmServer>): number {
  return Math.max(toMs(server.timestamp), toMs(server.last_updated))
}

function toIso(ms: number): string {
  return new Date(ms > 0 ? ms : Date.now()).toISOString()
}

function parseLoad(value: unknown): [number, number, number] {
  if (typeof value === 'number')
    return [value, value, value]
  const parts = String(value ?? '').split(/[\s,]+/).map(Number).filter(Number.isFinite)
  return [parts[0] ?? 0, parts[1] ?? parts[0] ?? 0, parts[2] ?? parts[1] ?? parts[0] ?? 0]
}

interface CfsmGpu { id?: string, name?: string, info?: number | null }

function parseGpu(value: unknown): CfsmGpu[] {
  let list: unknown = value
  if (typeof value === 'string') {
    if (!value.trim())
      return []
    try {
      list = JSON.parse(value)
    }
    catch {
      return []
    }
  }
  return Array.isArray(list) ? list.filter(item => item && typeof item === 'object') as CfsmGpu[] : []
}

function gpuDetails(value: unknown): { usage: number, details: GpuDetailedInfo[] | undefined, names: string } {
  const gpus = parseGpu(value)
  if (!gpus.length)
    return { usage: 0, details: undefined, names: '' }
  const details: GpuDetailedInfo[] = gpus.map((gpu, index) => ({
    name: gpu.name,
    device_name: gpu.name,
    device_index: Number.isFinite(Number(gpu.id)) ? Number(gpu.id) : index,
    utilization: typeof gpu.info === 'number' ? gpu.info : undefined,
    usage: typeof gpu.info === 'number' ? gpu.info : undefined,
  }))
  const usages = details.map(item => item.utilization).filter((v): v is number => typeof v === 'number')
  const usage = usages.length ? usages.reduce((sum, v) => sum + v, 0) / usages.length : 0
  return { usage, details, names: gpus.map(gpu => gpu.name).filter(Boolean).join(' / ') }
}

const BILLING_CYCLE_DAYS: Record<string, number> = {
  month: 30,
  monthly: 30,
  mo: 30,
  月: 30,
  quarter: 90,
  quarterly: 90,
  季: 90,
  季度: 90,
  half_year: 180,
  halfyear: 180,
  semiannual: 180,
  半年: 180,
  year: 365,
  yearly: 365,
  annual: 365,
  年: 365,
  two_years: 730,
  three_years: 1095,
  four_years: 1460,
  five_years: 1825,
}

function billingDays(value: unknown): number {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!raw)
    return 30
  if (raw in BILLING_CYCLE_DAYS)
    return BILLING_CYCLE_DAYS[raw]!
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : 30
}

/** Komari convention: 0 = not set, -1 = free. CFSM: '' = not set, '0' / '-1' = free. */
function priceOf(value: unknown): number {
  const raw = String(value ?? '').trim()
  if (!raw)
    return 0
  const n = Number(raw.replace(/[^\d.-]/g, ''))
  if (!Number.isFinite(n))
    return 0
  return n <= 0 ? -1 : n
}

function trafficLimitBytes(value: unknown): number {
  const raw = String(value ?? '').trim().toUpperCase()
  if (!raw)
    return 0
  const match = raw.match(/^([\d.]+)\s*([KMGTP]?)I?B?$/)
  if (!match)
    return 0
  const n = Number(match[1])
  if (!Number.isFinite(n) || n <= 0)
    return 0
  const unit = match[2] || 'G'
  return n * (UNIT_FACTORS[unit] ?? GB)
}

const UNIT_FACTORS: Record<string, number> = { K: 1024, M: MB, G: GB, T: GB * 1024, P: GB * 1024 * 1024 }

function trafficType(value: unknown): Client['traffic_limit_type'] {
  switch (String(value ?? '').trim()) {
    case 'ul':
    case 'up':
      return 'up'
    case 'dl':
    case 'down':
      return 'down'
    case 'max':
      return 'max'
    case 'min':
      return 'min'
    default:
      return 'sum'
  }
}

function tagsOf(value: unknown): string {
  return String(value ?? '').split(/[,;，；\n]/).map(tag => tag.trim()).filter(Boolean).join(';')
}

function expireOf(value: unknown): string {
  const raw = String(value ?? '').trim()
  if (!raw || raw.startsWith('0000') || raw.startsWith('0001'))
    return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw))
    return `${raw}T23:59:59`
  return Number.isFinite(Date.parse(raw)) ? raw : ''
}

function truthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

// ==================== Mappers ====================

export function serverToClient(server: CfsmServer): Client {
  const gpu = gpuDetails(server.gpu_info)
  return {
    uuid: server.id,
    name: server.name || server.id,
    cpu_name: server.cpu_info || '',
    virtualization: '',
    arch: server.arch || '',
    cpu_cores: num(server.cpu_cores),
    os: server.os || '',
    kernel_version: server.kernel_version || '',
    gpu_name: gpu.names || undefined,
    region: String(server.region || '').trim().toUpperCase(),
    public_remark: '',
    mem_total: num(server.ram_total) * MB,
    swap_total: num(server.swap_total) * MB,
    disk_total: num(server.disk_total) * MB,
    version: server.agent_version || undefined,
    weight: num(server.sort_order),
    price: priceOf(server.price),
    billing_cycle: billingDays(server.billing_cycle),
    auto_renewal: truthyFlag(server.auto_renewal),
    currency: server.currency || '',
    expired_at: expireOf(server.expire_date),
    group: server.server_group || '',
    tags: tagsOf(server.tags),
    hidden: truthyFlag(server.is_hidden),
    traffic_limit: trafficLimitBytes(server.traffic_limit),
    traffic_limit_type: trafficType(server.traffic_calc_type),
    created_at: '',
    updated_at: '',
  }
}

function windowStats(points: CfsmLatencyPoint[] | undefined, key: string): { avg?: number, min?: number, max?: number } {
  const values = (points ?? [])
    .map(point => point?.[key])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
  if (!values.length)
    return {}
  return {
    avg: values.reduce((sum, v) => sum + v, 0) / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
  }
}

function windowLoss(points: CfsmLatencyPoint[] | undefined, key: string): number | undefined {
  const values = (points ?? [])
    .map(point => point?.[key])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : undefined
}

function serverPing(server: CfsmServer): Record<string, NodeStatusPing> | undefined {
  const result: Record<string, NodeStatusPing> = {}
  for (const target of PROBE_TARGETS) {
    const ping = readProbe(server[`ping_${target.key}`])
    const loss = readProbe(server[`loss_${target.key}`])
    if ((ping === undefined || ping === false) && (loss === undefined || loss === false))
      continue
    const latest = typeof ping === 'number' && ping > 0 ? ping : -1
    const stats = windowStats(server.ping, target.key)
    const lossValue = typeof loss === 'number' ? loss : (latest < 0 ? 100 : 0)
    result[String(target.id)] = {
      name: probeName(target),
      latest,
      tail: latest,
      avg: stats.avg ?? Math.max(latest, 0),
      min: stats.min ?? Math.max(latest, 0),
      max: stats.max ?? Math.max(latest, 0),
      loss: windowLoss(server.loss, target.key) ?? lossValue,
    }
  }
  return Object.keys(result).length ? result : undefined
}

export function serverToStatus(server: CfsmServer, now = Date.now()): NodeStatus {
  const ts = latestTimestamp(server)
  const online = ts > 0 && now - ts < ONLINE_THRESHOLD_MS
  const [load1, load5, load15] = parseLoad(server.load_avg)
  const gpu = gpuDetails(server.gpu_info)
  const boot = toMs(server.boot_time)
  return {
    client: server.id,
    time: toIso(ts),
    cpu: num(server.cpu),
    gpu: gpu.usage,
    gpu_count: gpu.details?.length,
    gpu_average_usage: gpu.usage,
    gpu_detailed_info: gpu.details,
    ram: num(server.ram_used) * MB,
    ram_total: num(server.ram_total) * MB,
    swap: num(server.swap_used) * MB,
    swap_total: num(server.swap_total) * MB,
    load: load1,
    load5,
    load15,
    temp: 0,
    disk: num(server.disk_used) * MB,
    disk_total: num(server.disk_total) * MB,
    net_in: num(server.net_in_speed),
    net_out: num(server.net_out_speed),
    // CFSM traffic accounting is monthly (with a reset day); use it for limits and totals.
    net_total_up: num(server.net_tx_monthly),
    net_total_down: num(server.net_rx_monthly),
    traffic_up: num(server.net_tx_monthly),
    traffic_down: num(server.net_rx_monthly),
    process: num(server.processes),
    connections: num(server.tcp_conn),
    connections_udp: num(server.udp_conn),
    online,
    uptime: boot > 0 && boot < now ? Math.floor((now - boot) / 1000) : 0,
    updated_at: toIso(ts),
    ping: serverPing(server),
  }
}

export function serverToStatusRecord(server: Partial<CfsmServer> & { id?: string }, ts: number): StatusRecord {
  const [load1, load5, load15] = parseLoad(server.load_avg)
  const gpu = gpuDetails(server.gpu_info)
  return {
    client: server.id ?? '',
    time: toIso(ts),
    cpu: num(server.cpu),
    gpu: gpu.usage,
    gpu_count: gpu.details?.length,
    gpu_average_usage: gpu.usage,
    gpu_detailed_info: gpu.details,
    ram: num(server.ram_used) * MB,
    ram_total: num(server.ram_total) * MB,
    swap: num(server.swap_used) * MB,
    swap_total: num(server.swap_total) * MB,
    load: load1,
    load5,
    load15,
    temp: 0,
    disk: num(server.disk_used) * MB,
    disk_total: num(server.disk_total) * MB,
    net_in: num(server.net_in_speed),
    net_out: num(server.net_out_speed),
    net_total_up: 0,
    net_total_down: 0,
    process: num(server.processes),
    connections: num(server.tcp_conn),
    connections_udp: num(server.udp_conn),
  }
}

export function historyRowsToStatusRecords(id: string, rows: CfsmHistoryRow[]): StatusRecord[] {
  const fallback = getRawServer(id)
  return rows
    .filter(row => toMs(row.timestamp) > 0)
    .map((row) => {
      const record = serverToStatusRecord({ ...row, id }, toMs(row.timestamp))
      // Some sampled rows omit totals; reuse the latest known capacity.
      if (!record.ram_total && fallback)
        record.ram_total = num(fallback.ram_total) * MB
      if (!record.disk_total && fallback)
        record.disk_total = num(fallback.disk_total) * MB
      if (!record.swap_total && fallback)
        record.swap_total = num(fallback.swap_total) * MB
      return record
    })
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
}

export function historyRowsToPing(id: string, rows: CfsmHistoryRow[]): { records: PingRecord[], tasks: PingTaskInfo[] } {
  const records: PingRecord[] = []
  const lossSum = new Map<number, { sum: number, count: number, total: number, valid: number, values: number[] }>()

  for (const row of rows) {
    const ts = toMs(row.timestamp)
    if (!ts)
      continue
    const time = toIso(ts)
    for (const target of PROBE_TARGETS) {
      const ping = readProbe(row[`ping_${target.key}`])
      const loss = readProbe(row[`loss_${target.key}`])
      if ((ping === undefined || ping === false) && (loss === undefined || loss === false))
        continue
      const lossValue = typeof loss === 'number' ? loss : undefined
      const valid = typeof ping === 'number' && ping > 0 && (lossValue === undefined || lossValue < 100)
      const value = valid ? ping as number : -1
      records.push({ client: id, task_id: target.id, time, value })
      const acc = lossSum.get(target.id) ?? { sum: 0, count: 0, total: 0, valid: 0, values: [] }
      acc.total += 1
      if (valid) {
        acc.valid += 1
        acc.values.push(value)
      }
      if (lossValue !== undefined) {
        acc.sum += lossValue
        acc.count += 1
      }
      else if (!valid) {
        acc.sum += 100
        acc.count += 1
      }
      lossSum.set(target.id, acc)
    }
  }

  const tasks: PingTaskInfo[] = PROBE_TARGETS
    .filter(target => lossSum.has(target.id))
    .map((target, index) => {
      const acc = lossSum.get(target.id)!
      const values = [...acc.values].sort((a, b) => a - b)
      const avg = values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : undefined
      const percentile = (p: number) => values.length ? values[Math.min(values.length - 1, Math.floor(values.length * p))] : undefined
      const p50 = percentile(0.5)
      const p99 = percentile(0.99)
      return {
        id: target.id,
        weight: index,
        name: probeName(target),
        interval: 60,
        loss: acc.count ? acc.sum / acc.count : 0,
        min: values[0],
        max: values.at(-1),
        avg,
        latest: values.at(-1),
        p50,
        p99,
        p99_p50_ratio: p50 && p99 ? p99 / p50 : undefined,
        total: acc.total,
        valid: acc.valid,
        loss_approximate: false,
        type: 'icmp',
      }
    })

  return { records: records.sort((a, b) => Date.parse(a.time) - Date.parse(b.time)), tasks }
}

/**
 * Latency records for node cards, built from the 2h window CFSM attaches to /api/servers
 * (`servers[].ping` / `servers[].loss`, needs "three-network details" enabled) plus the
 * latest pushed sample. Avoids one /api/history call per card per minute.
 */
export function windowPingRecords(id: string): { records: PingRecord[], tasks: PingTaskInfo[] } {
  const server = rawServers.get(id)
  if (!server)
    return { records: [], tasks: [] }
  const rows = new Map<number, CfsmHistoryRow>()
  const rowAt = (ts: number): CfsmHistoryRow => {
    const existing = rows.get(ts)
    if (existing)
      return existing
    const row: CfsmHistoryRow = { timestamp: ts }
    rows.set(ts, row)
    return row
  }
  for (const [kind, points] of [['ping', server.ping], ['loss', server.loss]] as const) {
    for (const point of points ?? []) {
      const ts = toMs(point?.ts)
      if (!ts)
        continue
      const row = rowAt(ts)
      for (const target of PROBE_TARGETS) {
        if (point[target.key] !== undefined)
          row[`${kind}_${target.key}`] = point[target.key]
      }
    }
  }
  const latest = latestTimestamp(server)
  if (latest) {
    const row = rowAt(latest)
    for (const target of PROBE_TARGETS) {
      for (const kind of ['ping', 'loss'] as const) {
        const value = server[`${kind}_${target.key}`]
        if (value !== undefined)
          row[`${kind}_${target.key}`] = value
      }
    }
  }
  return historyRowsToPing(id, [...rows.values()].sort((a, b) => a.timestamp - b.timestamp))
}
