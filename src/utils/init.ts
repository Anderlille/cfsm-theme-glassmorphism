/**
 * Startup, realtime and polling orchestration for CF-Server-Monitor.
 *
 * Home page:   GET /api/servers  +  WS /api/ws?subscribe=all (ids sent after open)
 * Detail page: GET /api/server?id=  +  WS /api/ws?subscribe=<id>
 *
 * REST polling is only used when WebSocket is disabled in the theme settings or the
 * socket cannot be kept open. The page closes its socket while hidden and refreshes
 * once via REST when it becomes visible again, as the CFSM theme guide recommends.
 */

import type { Client, KomariRpc, NodeStatus } from '@/utils/rpc'
import type { RealtimeScope } from '@/utils/cfsmRealtime'
import { toast } from 'vue-sonner'
import { t } from '@/i18n'
import { useAppStore } from '@/stores/app'
import { useNodesStore } from '@/stores/nodes'
import { getSharedApi } from '@/utils/api'
import { CfsmError, ensureTurnstile, getCachedConfig, getConfig, getRawServer, serverToStatus } from '@/utils/cfsm'
import { CfsmRealtime } from '@/utils/cfsmRealtime'
import { getSharedRpc, RpcError } from '@/utils/rpc'

const LIST_REFRESH_WITH_WS_MS = 5 * 60 * 1000
const ONLINE_RECHECK_MS = 30 * 1000
const POLL_FAILURE_THRESHOLD = 3

type PageFocus = { kind: 'home' } | { kind: 'detail', id: string } | { kind: 'other' }

function focusFromHash(): PageFocus {
  const hash = typeof location === 'undefined' ? '' : location.hash.replace(/^#/, '')
  const match = hash.match(/^\/(?:server|instance)\/([^/?#]+)/)
  if (match?.[1])
    return { kind: 'detail', id: decodeURIComponent(match[1]) }
  if (hash.startsWith('/settings'))
    return { kind: 'other' }
  return { kind: 'home' }
}

function isAuthError(error: unknown): boolean {
  return (error instanceof RpcError && error.code === 401) || (error instanceof CfsmError && error.status === 401)
}

class InitManager {
  private rpc: KomariRpc
  private appStore: ReturnType<typeof useAppStore>
  private nodesStore: ReturnType<typeof useNodesStore>
  private realtime: CfsmRealtime
  private focus: PageFocus = focusFromHash()
  private listLoaded = false
  private lastListAt = 0
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private onlineTimer: ReturnType<typeof setInterval> | null = null
  private visibilityListener: (() => void) | null = null
  private isPolling = false
  private pollFailures = 0
  private destroyed = false
  private isInitialized = false
  private realtimeGaveUp = false
  private pausedByTimeout = false

  constructor() {
    this.rpc = getSharedRpc()
    this.appStore = useAppStore()
    this.nodesStore = useNodesStore()
    this.realtime = new CfsmRealtime({
      onUpdate: ids => this.applyRealtimeUpdate(ids),
      onStateChange: (state, attempts) => {
        this.nodesStore.updateWsState(state, attempts)
        if (state === 'connected') {
          this.appStore.connectionError = false
          this.pollFailures = 0
        }
        this.scheduleNextPoll()
      },
      onTimeout: () => this.handleRealtimeTimeout(),
      onGiveUp: () => {
        this.realtimeGaveUp = true
        window.$message?.warning(t('cfsm.realtimeFallback'))
        this.scheduleNextPoll()
      },
    })
  }

  private get useWebSocket(): boolean {
    return this.appStore.rpcTransportMode !== 'http' && !this.realtimeGaveUp
  }

  /** REST fallback interval (seconds → ms). */
  private get pollIntervalMs(): number {
    return this.appStore.restPollInterval * 1000
  }

  async init(): Promise<void> {
    this.destroyed = false
    if (this.isInitialized)
      return
    try {
      await this.runStartupRequests()
      if (this.destroyed)
        return
      this.startRealtimeAndPolling()
      this.isInitialized = true
    }
    catch (error) {
      console.error('[InitManager] Initialization failed:', error)
      this.appStore.connectionError = true
      throw error
    }
    finally {
      this.appStore.loading = false
    }
  }

  async retry(): Promise<boolean> {
    if (this.destroyed)
      return false
    const recovered = await this.runStartupRequests()
    if (!this.isInitialized && !this.destroyed) {
      this.startRealtimeAndPolling()
      this.isInitialized = true
    }
    else if (recovered && this.useWebSocket && !this.realtime.running) {
      this.startRealtime()
    }
    return recovered
  }

  private async runStartupRequests(): Promise<boolean> {
    // Public config first: it tells us whether Turnstile is needed before data calls.
    await getConfig(true).catch(() => null)
    await ensureTurnstile().catch(() => false)

    const [, , nodesResult] = await Promise.allSettled([
      this.fetchPublicSettings(),
      this.fetchUserInfo(),
      this.fetchNodesData(),
    ])

    if (this.destroyed)
      return false

    const ok = nodesResult.status === 'fulfilled'
    const authRequired = !ok && isAuthError(nodesResult.reason)
    this.appStore.authRequired = authRequired
    this.appStore.connectionError = !ok && !authRequired
    if (ok)
      this.pollFailures = 0
    return ok
  }

  private async fetchPublicSettings(): Promise<void> {
    try {
      this.appStore.publicSettings = await getSharedApi().getPublicSettings()
    }
    catch (error) {
      console.error('[InitManager] Failed to fetch site config:', error)
    }
  }

  private async fetchUserInfo(): Promise<void> {
    try {
      const userInfo = await getSharedApi().getMe()
      this.appStore.updateLoginState(userInfo.logged_in, userInfo)
    }
    catch (error) {
      this.appStore.updateLoginState(false)
      console.error('[InitManager] Failed to fetch login state:', error)
    }
  }

  /** Initial data for the current page. Detail pages only load their own server. */
  private async fetchNodesData(): Promise<void> {
    if (this.focus.kind === 'detail' && !this.listLoaded) {
      await this.refreshDetail(this.focus.id, true)
      return
    }
    await this.refreshList(true)
  }

  private async refreshList(initial = false): Promise<void> {
    const [clients, statuses] = await Promise.all([
      this.rpc.getNodes() as Promise<Record<string, Client>>,
      this.rpc.getNodesLatestStatus() as Promise<Record<string, NodeStatus>>,
    ])
    if (initial || !this.listLoaded)
      this.nodesStore.initNodes(clients, statuses)
    else {
      this.nodesStore.updateNodeClients(clients)
      this.nodesStore.updateNodeStatuses(statuses)
    }
    this.listLoaded = true
    this.lastListAt = Date.now()
    // New / removed servers: refresh the WebSocket id filter.
    if (this.focus.kind === 'home' && this.realtime.running)
      this.startRealtime()
  }

  private async refreshDetail(id: string, initial = false): Promise<void> {
    const { client, status } = await this.rpc.getNode(id)
    const exists = this.nodesStore.nodesByUuid.has(id)
    if (!exists && (initial || !this.listLoaded))
      this.nodesStore.initNodes({ [id]: client }, { [id]: status })
    else if (!exists)
      this.nodesStore.updateNodeClients({ ...this.currentClients(), [id]: client })
    this.nodesStore.updateNodeStatuses({ [id]: status })
  }

  /** Clients currently known to the store, rebuilt from raw CFSM data. */
  private currentClients(): Record<string, Client> {
    const result: Record<string, Client> = {}
    for (const node of this.nodesStore.nodes)
      result[node.uuid] = node as unknown as Client
    return result
  }

  // ==================== Realtime ====================

  private realtimeScope(): RealtimeScope | null {
    if (this.focus.kind === 'detail')
      return { kind: 'server', id: this.focus.id }
    if (this.focus.kind === 'home')
      return { kind: 'all', ids: this.nodesStore.nodes.map(node => node.uuid) }
    return null
  }

  private startRealtime(): void {
    if (!this.useWebSocket || this.pausedByTimeout || this.isDocumentHidden())
      return
    const scope = this.realtimeScope()
    if (!scope) {
      this.realtime.stop()
      return
    }
    this.realtime.setTimeoutMinutes(getCachedConfig()?.frontend_ws_timeout_minutes)
    if (this.realtime.running)
      this.realtime.setScope(scope)
    else
      this.realtime.start(scope)
  }

  private startRealtimeAndPolling(): void {
    this.bindVisibilityListener()
    this.startOnlineRecheck()
    if (this.useWebSocket)
      this.startRealtime()
    else
      this.nodesStore.updateWsState('disconnected', 0)
    this.scheduleNextPoll()
  }

  private applyRealtimeUpdate(ids: string[]): void {
    const now = Date.now()
    const statuses: Record<string, NodeStatus> = {}
    for (const id of ids) {
      const raw = getRawServer(id)
      if (raw && this.nodesStore.nodesByUuid.has(id))
        statuses[id] = serverToStatus(raw, now)
    }
    if (Object.keys(statuses).length)
      this.nodesStore.updateNodeStatuses(statuses)
    this.appStore.connectionError = false
  }

  private handleRealtimeTimeout(): void {
    this.pausedByTimeout = true
    this.scheduleNextPoll()
    toast(t('cfsm.wsTimeoutTitle'), {
      description: t('cfsm.wsTimeoutHint'),
      duration: Number.POSITIVE_INFINITY,
      action: {
        label: t('cfsm.wsContinue'),
        onClick: () => {
          this.pausedByTimeout = false
          void this.poll().finally(() => this.startRealtime())
        },
      },
    })
  }

  /** Called on every route change. */
  setFocus(next: PageFocus): void {
    const previous = this.focus
    this.focus = next
    if (!this.isInitialized || this.destroyed)
      return
    if (next.kind === 'home' && (!this.listLoaded || Date.now() - this.lastListAt > LIST_REFRESH_WITH_WS_MS))
      void this.refreshList().catch(error => console.error('[InitManager] List refresh failed:', error)).finally(() => this.startRealtime())
    else if (next.kind === 'detail' && (previous.kind !== 'detail' || previous.id !== next.id))
      void this.refreshDetail(next.id).catch(error => console.error('[InitManager] Detail refresh failed:', error)).finally(() => this.startRealtime())
    else
      this.startRealtime()
    this.scheduleNextPoll()
  }

  // ==================== Online state ====================

  private startOnlineRecheck(): void {
    if (this.onlineTimer)
      return
    this.onlineTimer = setInterval(() => {
      const now = Date.now()
      const statuses: Record<string, NodeStatus> = {}
      for (const node of this.nodesStore.nodes) {
        const raw = getRawServer(node.uuid)
        if (raw)
          statuses[node.uuid] = serverToStatus(raw, now)
      }
      this.nodesStore.updateNodeStatuses(statuses)
    }, ONLINE_RECHECK_MS)
  }

  // ==================== Polling ====================

  private isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  }

  private bindVisibilityListener(): void {
    if (typeof document === 'undefined' || this.visibilityListener)
      return
    this.visibilityListener = () => {
      if (this.destroyed)
        return
      if (this.isDocumentHidden()) {
        this.stopPolling()
        this.realtime.stop()
        return
      }
      // Back to foreground: one REST refresh, then resume realtime/polling.
      this.realtimeGaveUp = false
      void this.poll(true).finally(() => {
        if (this.destroyed || this.isDocumentHidden())
          return
        this.startRealtime()
        this.scheduleNextPoll()
      })
    }
    document.addEventListener('visibilitychange', this.visibilityListener)
  }

  private unbindVisibilityListener(): void {
    if (typeof document !== 'undefined' && this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener)
      this.visibilityListener = null
    }
  }

  /** Next REST refresh: frequent without WebSocket, occasional list refresh with it. */
  private nextPollDelay(): number | null {
    if (this.focus.kind === 'other')
      return null
    const wsLive = this.useWebSocket && !this.pausedByTimeout && this.nodesStore.wsConnectionState === 'connected'
    if (!wsLive)
      return this.pollIntervalMs
    // Detail page with a live socket needs no REST polling.
    return this.focus.kind === 'home' ? LIST_REFRESH_WITH_WS_MS : null
  }

  private scheduleNextPoll(): void {
    this.stopPolling()
    if (this.destroyed || this.isDocumentHidden())
      return
    const delay = this.nextPollDelay()
    if (delay === null)
      return
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null
      if (this.destroyed || this.isDocumentHidden())
        return
      await this.poll()
      this.scheduleNextPoll()
    }, delay)
  }

  private async poll(force = false): Promise<void> {
    if (this.isPolling && !force)
      return
    this.isPolling = true
    try {
      if (this.focus.kind === 'detail')
        await this.refreshDetail(this.focus.id)
      else if (this.focus.kind === 'home')
        await this.refreshList()
      this.pollFailures = 0
      this.appStore.connectionError = false
      this.appStore.authRequired = false
    }
    catch (error) {
      if (isAuthError(error)) {
        this.appStore.authRequired = true
      }
      else {
        this.pollFailures += 1
        this.appStore.connectionError = this.pollFailures >= POLL_FAILURE_THRESHOLD
      }
      console.error('[InitManager] Poll error:', error)
    }
    finally {
      this.isPolling = false
    }
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  destroy(): void {
    this.destroyed = true
    this.unbindVisibilityListener()
    this.stopPolling()
    if (this.onlineTimer) {
      clearInterval(this.onlineTimer)
      this.onlineTimer = null
    }
    this.realtime.stop()
    this.nodesStore.clearNodes()
    this.isInitialized = false
  }
}

// ==================== Singleton ====================

let initManager: InitManager | null = null

export async function initApp(): Promise<void> {
  if (!initManager)
    initManager = new InitManager()
  await initManager.init()
}

export async function retryInitApp(): Promise<boolean> {
  if (!initManager)
    initManager = new InitManager()
  return initManager.retry()
}

export function getInitManager(): InitManager | null {
  return initManager
}

/** Router hook: keep REST + WebSocket scoped to the visible page. */
export function notifyRouteChange(name: string | symbol | null | undefined, params: Record<string, unknown>): void {
  const id = typeof params.id === 'string' ? params.id : Array.isArray(params.id) ? String(params.id[0] ?? '') : ''
  const focus: PageFocus = name === 'instance-detail' && id
    ? { kind: 'detail', id }
    : name === 'home'
      ? { kind: 'home' }
      : { kind: 'other' }
  initManager?.setFocus(focus)
}

export function destroyInitManager(): void {
  if (initManager) {
    initManager.destroy()
    initManager = null
  }
}
