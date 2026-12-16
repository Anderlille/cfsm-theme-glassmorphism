import type { CfsmConfig, CfsmServer } from '@/utils/cfsm'
import {
  CfsmError,
  fetchHistory,
  fetchServer,
  fetchServers,
  getConfig,
  getPingTasks,
  getRawServers,
  getRecentRecords,
  GUEST_HISTORY_MAX_HOURS,
  HISTORY_HOURS_OPTIONS,
  historyRowsToPing,
  historyRowsToStatusRecords,
  mapLimit,
  MAX_HISTORY_HOURS,
  seedRecentRecords,
  serverToClient,
  serverToStatus,
  windowPingRecords,
} from '@/utils/cfsm'

/**
 * Komari-compatible data facade backed by CF-Server-Monitor.
 *
 * The UI layer was written against Komari's RPC types. This file keeps those
 * types and the `KomariRpc` method surface, but every call is served by the
 * CFSM public API through `utils/cfsm.ts`. Komari-only features (Metric Store,
 * audit logs, visitor audit) report "method not found" so the UI falls back to
 * its legacy history path or hides the feature.
 */

// ==================== 类型定义 ====================

/** RPC 方法元数据 */
export interface MethodMeta {
  name: string
  summary: string
  description: string
  params: ParamMeta[]
  returns: string
}

/** 参数元数据 */
export interface ParamMeta {
  name: string
  type: string
  description: string
}

/** 节点客户端信息 */
export interface Client {
  uuid: string
  token?: string
  name: string
  cpu_name: string
  virtualization: string
  arch: string
  cpu_cores: number
  cpu_physical_cores?: number
  os: string
  kernel_version: string
  gpu_name?: string
  ipv4?: string
  ipv6?: string
  region: string
  remark?: string
  public_remark: string
  mem_total: number
  swap_total: number
  disk_total: number
  version?: string
  weight: number
  price: number
  billing_cycle: number
  auto_renewal: boolean
  currency: string
  expired_at: string
  group: string
  tags: string
  hidden: boolean
  traffic_limit: number
  traffic_limit_type: string
  created_at: string
  updated_at: string
}

/** 公开站点信息 */
export interface PublicInfo {
  allow_cors: boolean
  custom_body: string
  custom_head: string
  description: string
  disable_password_login: boolean
  oauth_enable: boolean
  oauth_provider: string
  ping_record_preserve_time?: number
  private_site: boolean
  record_enabled?: boolean
  record_preserve_time?: number
  sitename: string
  theme: string
  theme_settings: Record<string, unknown>
  visitor_audit_enabled?: boolean
}

/** 版本信息 */
export interface VersionInfo {
  version: string
  hash: string
}

/**
 * 单个 Ping 任务的最新探测汇总
 * 注意：该字段在 getNodesLatestStatus 响应中实际存在，但官方文档与旧类型定义遗漏，键为 task_id 字符串
 */
export interface NodeStatusPing {
  name: string
  /** 最新探测延迟（毫秒）；<0 表示丢包，与 PingRecord.value === -1 同义 */
  latest: number
  avg: number
  tail: number
  /** 丢包率（%） */
  loss: number
  min: number
  max: number
}

export interface GpuDetailedInfo {
  name?: string
  device_name?: string
  device_index?: number
  memory_total?: number
  memory_used?: number
  utilization?: number
  usage?: number
  temperature?: number
}

/** 节点状态 */
export interface NodeStatus {
  client: string
  time: string
  cpu: number
  gpu: number
  gpu_count?: number
  gpu_average_usage?: number
  gpu_detailed_info?: GpuDetailedInfo[]
  ram: number
  ram_total: number
  swap: number
  swap_total: number
  load: number
  load5: number
  load15: number
  temp: number
  disk: number
  disk_total: number
  net_in: number
  net_out: number
  net_total_up: number
  net_total_down: number
  traffic_up?: number
  traffic_down?: number
  process: number
  connections: number
  connections_udp: number
  online: boolean
  uptime: number
  message?: string
  updated_at?: string
  /** 各 Ping 任务最新探测汇总，键为 task_id 字符串 */
  ping?: Record<string, NodeStatusPing>
}

/** 状态记录 */
export interface StatusRecord {
  client: string
  time: string
  cpu: number
  gpu: number
  gpu_count?: number
  gpu_average_usage?: number
  gpu_detailed_info?: GpuDetailedInfo[]
  ram: number
  ram_total: number
  swap: number
  swap_total: number
  load: number
  load5: number
  load15: number
  temp: number
  disk: number
  disk_total: number
  net_in: number
  net_out: number
  net_total_up: number
  net_total_down: number
  traffic_up?: number
  traffic_down?: number
  process: number
  connections: number
  connections_udp: number
}

/** Ping 记录 */
export interface PingRecord {
  client: string
  task_id: number
  time: string
  value: number
}

/** Ping 任务摘要 */
export interface PingTaskInfo {
  id: number
  weight?: number
  name: string
  interval: number
  loss: number
  default_on?: boolean
  clients?: string[]
  p99?: number
  p50?: number
  p99_p50_ratio?: number
  min?: number
  max?: number
  avg?: number
  latest?: number
  total?: number
  valid?: number
  stddev?: number
  loss_approximate?: boolean
  type?: string
}

export interface AuditLogEntry {
  id: number
  ip: string
  uuid: string
  message: string
  msg_type: string
  time: string
}

export interface AuditLogsResponse {
  logs: AuditLogEntry[]
  total: number
}

export interface VisitorAuditEventParams extends Record<string, unknown> {
  event: string
  path?: string
  route?: string
  target?: string
  detail?: Record<string, unknown>
}

export interface VisitorAuditEventResponse {
  status: 'success' | 'disabled' | 'rate_limited' | string
}

export interface MetricDefinition {
  name: string
  description: string | Record<string, string>
  type: string
  unit?: string
  retention_days: number
  metadata?: Record<string, string>
  created_at?: string
  updated_at?: string
}

export interface MetricPoint {
  time: string
  value: number | null
  count?: number
  /** @deprecated Komari 1.2.x compatibility alias; prefer tags. */
  tag?: Record<string, unknown>
  tags?: Record<string, unknown>
  labels?: Record<string, unknown>
}

export interface MetricSeries {
  metric_key: string
  entity_id: string
  type?: string
  unit?: string
  retention_days?: number
  /** @deprecated Komari 1.2.x compatibility alias; prefer tags. */
  tag?: Record<string, unknown>
  tags?: Record<string, unknown>
  downsampled: boolean
  downsample_algorithm?: string
  fill_empty?: boolean
  max_points?: number
  interval_seconds?: number
  count: number
  points: MetricPoint[]
}

export interface MetricQueryParams {
  [key: string]: unknown
  metric_key?: string
  metric_keys?: string[]
  metrics?: string[]
  entity_id?: string
  entity_ids?: string[]
  start?: string | number
  start_time?: string | number
  end?: string | number
  end_time?: string | number
  hours?: number
  tags?: Record<string, unknown>
  downsample?: boolean
  server_downsample?: boolean
  downsample_by_metric?: Record<string, boolean>
  server_downsample_by_metric?: Record<string, boolean>
  fill_empty?: boolean
  max_points?: number
  downsample_points?: number
  max_points_by_metric?: Record<string, number>
  points_by_metric?: Record<string, number>
  aggregation?: string
  downsample_algorithm?: string
  algorithm?: string
  aggregation_by_metric?: Record<string, string>
  downsample_algorithm_by_metric?: Record<string, string>
  algorithm_by_metric?: Record<string, string>
}

export interface MetricQueryResponse {
  start: string
  end: string
  server_downsample_default?: boolean
  default_points?: number
  series: MetricSeries[]
  count: number
}

export interface PingMetricStatsParams {
  [key: string]: unknown
  uuid?: string
  entity_id?: string
  entity_ids?: string[]
  task_id?: string | number
  task_ids?: Array<string | number>
  start?: string | number
  start_time?: string | number
  end?: string | number
  end_time?: string | number
  hours?: number
  max_points?: number
  downsample_points?: number
}

export interface PingMetricTaskStats {
  entity_id: string
  task_id: string
  name?: string
  type?: string
  interval?: number
  tags: Record<string, unknown>
  total: number
  valid: number
  loss: number
  loss_approximate: boolean
  min?: number
  max?: number
  avg?: number
  latest?: number
  p50?: number
  p99?: number
  stddev?: number
  p99_p50_ratio?: number
}

export interface PingMetricStatsResponse {
  start: string
  end: string
  interval_seconds: number
  stats: PingMetricTaskStats[]
  count: number
}

/** RPC 错误 */
export class RpcError extends Error {
  code: number
  data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.data = data
  }
}


type LoadRecordsPayload = StatusRecord[] | Record<string, StatusRecord[]>

const METHOD_NOT_FOUND = -32601
/** Requests at or below this point count are card summaries (see PING_SUMMARY_MAX_COUNT). */
const SUMMARY_MAX_POINTS = 200

function toRpcError(error: unknown): RpcError {
  if (error instanceof RpcError)
    return error
  if (error instanceof CfsmError)
    return new RpcError(error.status || -32000, error.message)
  return new RpcError(-32000, error instanceof Error ? error.message : String(error))
}

async function wrap<T>(job: () => Promise<T>): Promise<T> {
  try {
    return await job()
  }
  catch (error) {
    throw toRpcError(error)
  }
}

function unsupported(method: string): never {
  throw new RpcError(METHOD_NOT_FOUND, `${method} is not available on CF-Server-Monitor`)
}

function clientsFromServers(servers: CfsmServer[]): Record<string, Client> {
  const result: Record<string, Client> = {}
  for (const server of servers)
    result[server.id] = serverToClient(server)
  return result
}

function statusesFromServers(servers: CfsmServer[]): Record<string, NodeStatus> {
  const now = Date.now()
  const result: Record<string, NodeStatus> = {}
  for (const server of servers)
    result[server.id] = serverToStatus(server, now)
  return result
}

/** Ids to use when a caller asks for "all nodes" history. */
function historyTargetIds(): string[] {
  return getRawServers().map(server => server.id)
}

export function buildPublicInfo(config: CfsmConfig, themeSettings: Record<string, unknown>): PublicInfo {
  const authorized = config.authorization === true
  const preserve = authorized ? MAX_HISTORY_HOURS : GUEST_HISTORY_MAX_HOURS
  return {
    allow_cors: false,
    custom_body: '',
    custom_head: '',
    description: '',
    disable_password_login: false,
    oauth_enable: false,
    oauth_provider: '',
    ping_record_preserve_time: preserve,
    private_site: config.is_public === false,
    record_enabled: true,
    record_preserve_time: preserve,
    sitename: config.site_title || 'CF Server Monitor',
    theme: 'Glassmorphism',
    theme_settings: themeSettings,
  }
}

/**
 * Komari RPC compatible facade (served by CF-Server-Monitor).
 */
export class KomariRpc {
  // ==================== Built-in ====================

  async getMethods(): Promise<string[]> {
    return []
  }

  async getHelp(): Promise<MethodMeta[]> {
    return []
  }

  /** Health check: CFSM has no ping endpoint, /api/config is the cheapest call. */
  async ping(signal?: AbortSignal): Promise<string> {
    return wrap(async () => {
      await getConfig(true, signal)
      return 'pong'
    })
  }

  async getVersion(): Promise<VersionInfo> {
    return wrap(async () => ({ version: (await getConfig()).version ?? '', hash: '' }))
  }

  // ==================== Nodes ====================

  async getNodes(signal?: AbortSignal): Promise<Record<string, Client>> {
    return wrap(async () => clientsFromServers((await fetchServers(signal)).servers))
  }

  async getNodesLatestStatus(signal?: AbortSignal): Promise<Record<string, NodeStatus>> {
    return wrap(async () => statusesFromServers((await fetchServers(signal)).servers))
  }

  /** Single server (detail page): GET /api/server?id= */
  async getNode(uuid: string, signal?: AbortSignal): Promise<{ client: Client, status: NodeStatus }> {
    return wrap(async () => {
      const server = await fetchServer(uuid, signal)
      return { client: serverToClient(server), status: serverToStatus(server) }
    })
  }

  /** Live chart buffer: realtime samples received over WebSocket / REST replay. */
  async getNodeRecentStatus(uuid: string, _limit?: number): Promise<{ count: number, records: StatusRecord[] }> {
    return wrap(async () => {
      let records = getRecentRecords(uuid)
      if (records.length < 2) {
        await fetchServer(uuid).catch(() => null)
        records = getRecentRecords(uuid)
      }
      if (records.length < 2) {
        const rows = await fetchHistory(uuid, HISTORY_HOURS_OPTIONS[0])
        seedRecentRecords(uuid, historyRowsToStatusRecords(uuid, rows))
        records = getRecentRecords(uuid)
      }
      return { count: records.length, records }
    })
  }

  async getPublicInfo(): Promise<PublicInfo> {
    return wrap(async () => {
      const config = await getConfig()
      return buildPublicInfo(config, config.theme_options ?? {})
    })
  }

  async getBackendVersion(): Promise<VersionInfo> {
    return this.getVersion()
  }

  // ==================== History ====================

  async getRecords(params: {
    type: 'load' | 'ping'
    uuid?: string
    hours?: number
    task_id?: number
    load_type?: string
    maxCount?: number
    max_count?: number
  }): Promise<unknown> {
    return params.type === 'ping'
      ? this.getPingRecords(params.task_id, params.hours, params.maxCount ?? params.max_count, undefined, params.uuid)
      : this.getLoadRecords(params.uuid, params.hours, params.load_type, params.maxCount ?? params.max_count)
  }

  async getLoadRecords(uuid?: string, hours = 1, _loadType?: string, _maxCount?: number, signal?: AbortSignal): Promise<{ records: LoadRecordsPayload }> {
    return wrap(async () => {
      if (uuid) {
        const rows = await fetchHistory(uuid, hours, signal)
        return { records: historyRowsToStatusRecords(uuid, rows) }
      }
      const ids = historyTargetIds()
      const entries = await mapLimit(ids, 3, async (id) => {
        const rows = await fetchHistory(id, hours, signal).catch(() => [])
        return [id, historyRowsToStatusRecords(id, rows)] as const
      })
      return { records: Object.fromEntries(entries) as Record<string, StatusRecord[]> }
    })
  }

  async getPingRecords(taskId?: number, hours = 1, maxCount?: number, signal?: AbortSignal, uuid?: string): Promise<{ records: PingRecord[], tasks?: PingTaskInfo[], basic_info?: Array<{ client: string, loss: number, min: number, max: number }> }> {
    return wrap(async () => {
      // Node-card summaries (short window, few points): use the latency window from
      // /api/servers instead of one history request per card.
      if (uuid && hours <= 2 && typeof maxCount === 'number' && maxCount <= SUMMARY_MAX_POINTS) {
        const windowed = windowPingRecords(uuid)
        if (windowed.records.length) {
          const records = typeof taskId === 'number' && taskId >= 0 ? windowed.records.filter(record => record.task_id === taskId) : windowed.records
          return { records, tasks: windowed.tasks.length ? windowed.tasks : getPingTasks() }
        }
      }
      const ids = uuid ? [uuid] : historyTargetIds()
      const results = await mapLimit(ids, 3, async (id) => {
        const rows = await fetchHistory(id, hours, signal).catch((error) => {
          if (uuid)
            throw error
          return []
        })
        return historyRowsToPing(id, rows)
      })
      let records = results.flatMap(result => result.records)
      if (typeof taskId === 'number' && taskId >= 0)
        records = records.filter(record => record.task_id === taskId)
      const taskMap = new Map<number, PingTaskInfo>()
      for (const result of results) {
        for (const task of result.tasks) {
          if (!taskMap.has(task.id))
            taskMap.set(task.id, task)
        }
      }
      const tasks = taskMap.size ? [...taskMap.values()].sort((a, b) => a.id - b.id) : getPingTasks()
      return { records, tasks }
    })
  }

  // ==================== Komari admin (not available) ====================

  async getAuditLogs(_limit?: string, _page?: string, _msgType?: string, _signal?: AbortSignal): Promise<AuditLogsResponse> {
    return unsupported('admin:getLogs')
  }

  async updateAdminSettings(_settings: Record<string, unknown>, _signal?: AbortSignal): Promise<void> {
    return unsupported('admin:editSettings')
  }

  // ==================== Public helpers ====================

  async getPublicMe(): Promise<unknown> {
    return wrap(async () => ({ logged_in: (await getConfig(true)).authorization === true }))
  }

  async getPublicNodesInformation(): Promise<Client[]> {
    return Object.values(await this.getNodes())
  }

  async getPublicSettings(): Promise<PublicInfo> {
    return this.getPublicInfo()
  }

  async recordPublicVisitorEvent(_params: VisitorAuditEventParams, _signal?: AbortSignal): Promise<VisitorAuditEventResponse> {
    return { status: 'disabled' }
  }

  async getPublicVersion(): Promise<VersionInfo> {
    return this.getVersion()
  }

  async getPublicClientRecentRecords(uuid: string, _signal?: AbortSignal): Promise<StatusRecord[]> {
    return (await this.getNodeRecentStatus(uuid)).records
  }

  async getPublicRecordsByUUID(params: { uuid: string, load_type?: string, hours?: number | string }, signal?: AbortSignal): Promise<{ count: number, records: Array<Partial<StatusRecord>>, load_type?: string, has_gpu_data?: boolean, gpu_devices?: Record<string, unknown> }> {
    const result = await this.getLoadRecords(params.uuid, Number(params.hours) || 1, params.load_type, undefined, signal)
    const records = Array.isArray(result.records) ? result.records : Object.values(result.records).flat()
    return { count: records.length, records, load_type: params.load_type }
  }

  async getPublicPingRecords(params: { uuid?: string, task_id?: string | number, hours?: number | string }, signal?: AbortSignal): Promise<{ count: number, records: PingRecord[], tasks?: PingTaskInfo[], basic_info?: Array<{ client: string, loss: number, min: number, max: number }> }> {
    const taskId = params.task_id === undefined ? undefined : Number(params.task_id)
    const result = await this.getPingRecords(taskId, Number(params.hours) || 1, undefined, signal, params.uuid)
    return { count: result.records.length, ...result }
  }

  async getPublicPingTasks(): Promise<PingTaskInfo[]> {
    return getPingTasks()
  }

  // Komari Metric Store: not available on CFSM. Callers fall back to history records.
  async listPublicMetricDefinitions(): Promise<MetricDefinition[]> {
    return unsupported('public:listMetricDefinitions')
  }

  async queryPublicMetrics(_params: MetricQueryParams, _signal?: AbortSignal): Promise<MetricQueryResponse> {
    return unsupported('public:queryMetrics')
  }

  async getPublicPingMetricStats(_params: PingMetricStatsParams, _signal?: AbortSignal): Promise<PingMetricStatsResponse> {
    return unsupported('public:getPingMetricStats')
  }

  /** Kept for API compatibility; realtime is owned by utils/cfsmRealtime.ts. */
  close(): void {}
}

// ==================== Singleton ====================

let sharedRpc: KomariRpc | null = null

export function getSharedRpc(): KomariRpc {
  if (!sharedRpc)
    sharedRpc = new KomariRpc()
  return sharedRpc
}

export function resetSharedRpc(): void {
  sharedRpc = null
}
