/**
 * CF-Server-Monitor realtime push (WS /api/ws).
 *
 * - Home page:  `?subscribe=all`, then `{ type: 'subscribe', scope: 'all', ids }` after open.
 * - Detail page: `?subscribe=<serverId>` (no ids message needed).
 * - Cross-origin / private sites: JWT via `token=` query parameter (same origin uses the cookie).
 * - Honors `frontend_ws_timeout_minutes`: closes after N minutes and asks the visitor to continue.
 */

import type { CfsmReportUpdate } from '@/utils/cfsm'
import { apiBase, getStoredJwt, ingestReportUpdates, isSameOriginApi } from '@/utils/cfsm'

export type RealtimeScope
  = | { kind: 'all', ids: string[] }
    | { kind: 'server', id: string }

export type RealtimeState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'

export interface RealtimeHandlers {
  /** Server ids whose raw data changed (already merged into the cfsm store). */
  onUpdate: (ids: string[]) => void
  onStateChange: (state: RealtimeState, attempts: number) => void
  /** Connection closed because the site's frontend WS timeout elapsed. */
  onTimeout: () => void
  /** Reconnect attempts exhausted: caller should rely on REST polling. */
  onGiveUp: () => void
}

const KEEPALIVE_MS = 30_000
const MAX_RECONNECT_ATTEMPTS = 6
const BASE_RECONNECT_MS = 2_000
const MAX_RECONNECT_MS = 30_000
const MAX_SUBSCRIBE_IDS = 500
const VALID_ID = /^[\w.:-]{1,64}$/

interface WsMessage {
  type?: string
  ts?: number
  updates?: CfsmReportUpdate[]
}

export class CfsmRealtime {
  private ws: WebSocket | null = null
  private scope: RealtimeScope | null = null
  private attempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private sessionTimer: ReturnType<typeof setTimeout> | null = null
  private active = false
  private timeoutMinutes = 0
  private readonly handlers: RealtimeHandlers

  constructor(handlers: RealtimeHandlers) {
    this.handlers = handlers
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  get running(): boolean {
    return this.active
  }

  setTimeoutMinutes(minutes: number | undefined): void {
    const value = Number(minutes)
    this.timeoutMinutes = Number.isFinite(value) && value > 0 ? Math.min(value, 1440) : 0
  }

  start(scope: RealtimeScope): void {
    this.active = true
    this.attempts = 0
    this.scope = normalizeScope(scope)
    this.open()
  }

  /** Switch subscription. Re-uses the socket for `all` → `all`, reconnects otherwise. */
  setScope(scope: RealtimeScope): void {
    const next = normalizeScope(scope)
    const previous = this.scope
    this.scope = next
    if (!this.active)
      return
    if (previous?.kind === 'all' && next.kind === 'all' && this.connected) {
      this.sendSubscribe()
      return
    }
    if (previous?.kind === 'server' && next.kind === 'server' && previous.id === next.id && this.connected)
      return
    this.attempts = 0
    this.open()
  }

  stop(): void {
    this.active = false
    this.clearTimers()
    this.closeSocket()
    this.handlers.onStateChange('disconnected', 0)
  }

  private buildUrl(scope: RealtimeScope): string {
    const url = new URL('/api/ws', apiBase || window.location.origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('subscribe', scope.kind === 'all' ? 'all' : scope.id)
    if (!isSameOriginApi()) {
      const token = getStoredJwt()
      if (token)
        url.searchParams.set('token', token)
    }
    return url.toString()
  }

  private open(): void {
    if (!this.scope)
      return
    this.clearTimers()
    this.closeSocket()
    this.handlers.onStateChange(this.attempts > 0 ? 'reconnecting' : 'connecting', this.attempts)

    let socket: WebSocket
    try {
      socket = new WebSocket(this.buildUrl(this.scope))
    }
    catch {
      this.scheduleReconnect()
      return
    }
    this.ws = socket

    socket.onopen = () => {
      if (this.ws !== socket)
        return
      this.attempts = 0
      this.handlers.onStateChange('connected', 0)
      this.sendSubscribe()
      this.keepaliveTimer = setInterval(() => this.send({ type: 'ping', ts: Date.now() }), KEEPALIVE_MS)
      if (this.timeoutMinutes > 0) {
        this.sessionTimer = setTimeout(() => {
          this.active = false
          this.clearTimers()
          this.closeSocket()
          this.handlers.onStateChange('disconnected', 0)
          this.handlers.onTimeout()
        }, this.timeoutMinutes * 60_000)
      }
    }

    socket.onmessage = (event) => {
      if (this.ws !== socket)
        return
      let message: WsMessage
      try {
        message = JSON.parse(String(event.data)) as WsMessage
      }
      catch {
        return
      }
      if (message.type === 'ping') {
        this.send({ type: 'pong', ts: Date.now() })
        return
      }
      if (message.type === 'batchUpdate' && Array.isArray(message.updates)) {
        const ids = ingestReportUpdates(message.updates, false)
        if (ids.length)
          this.handlers.onUpdate(ids)
      }
    }

    socket.onclose = (event) => {
      if (this.ws !== socket)
        return
      this.ws = null
      this.clearTimers()
      if (!this.active)
        return
      // 1008: invalid scope / ids, retrying will not help.
      if (event.code === 1008) {
        this.active = false
        this.handlers.onStateChange('disconnected', MAX_RECONNECT_ATTEMPTS)
        this.handlers.onGiveUp()
        return
      }
      this.scheduleReconnect()
    }

    socket.onerror = () => {
      // onclose follows; reconnect is handled there.
    }
  }

  private scheduleReconnect(): void {
    if (!this.active || this.reconnectTimer)
      return
    if (this.attempts >= MAX_RECONNECT_ATTEMPTS) {
      this.active = false
      this.handlers.onStateChange('disconnected', this.attempts)
      this.handlers.onGiveUp()
      return
    }
    this.attempts += 1
    this.handlers.onStateChange('reconnecting', this.attempts)
    const delay = Math.min(BASE_RECONNECT_MS * 2 ** (this.attempts - 1), MAX_RECONNECT_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.active)
        this.open()
    }, delay)
  }

  private sendSubscribe(): void {
    if (this.scope?.kind !== 'all')
      return
    this.send({ type: 'subscribe', scope: 'all', ids: this.scope.ids })
  }

  private send(payload: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN)
      return
    try {
      this.ws.send(JSON.stringify(payload))
    }
    catch {
      // ignore; onclose handles recovery
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    if (this.sessionTimer) {
      clearTimeout(this.sessionTimer)
      this.sessionTimer = null
    }
  }

  private closeSocket(): void {
    const socket = this.ws
    this.ws = null
    if (!socket)
      return
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
    try {
      socket.close()
    }
    catch {
      // ignore
    }
  }
}

function normalizeScope(scope: RealtimeScope): RealtimeScope {
  if (scope.kind === 'server')
    return scope
  return { kind: 'all', ids: [...new Set(scope.ids.filter(id => VALID_ID.test(id)))].slice(0, MAX_SUBSCRIBE_IDS) }
}
