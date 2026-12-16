/**
 * REST facade with the Komari API surface used by the theme, served by CF-Server-Monitor.
 *
 * Only the handful of calls the UI still needs are implemented:
 * login state, public settings / theme options, backend version and load history.
 */

import type { StatusRecord } from '@/utils/rpc'
import { resolveThemeSettings } from '@/services/theme-overrides.service'
import { CfsmError, fetchHistory, getConfig, historyRowsToStatusRecords, saveThemeOptions } from '@/utils/cfsm'
import { buildPublicInfo } from '@/utils/rpc'

// ==================== Types ====================

/** 用户信息 */
export interface MeInfo {
  'logged_in': boolean
  'username': string
  '2fa_enabled'?: boolean
  'sso_id'?: string
  'sso_type'?: string
  'uuid'?: string
}

/** 公开站点属性 */
export interface PublicSettings {
  allow_cors: boolean
  custom_body: string
  custom_head: string
  description: string
  disable_password_login: boolean
  oauth_enable: boolean
  oauth_provider: string | null
  ping_record_preserve_time?: number
  private_site: boolean
  record_enabled?: boolean
  record_preserve_time?: number
  sitename: string
  theme: string
  theme_settings?: Record<string, unknown> | null
  visitor_audit_enabled?: boolean
  /** 数据更新间隔（秒），主题配置项 */
  dataUpdateInterval?: number
}

/** 版本信息 */
export interface VersionInfo {
  hash: string
  version: string
}

/** 负载历史记录（扁平结构） */
export type LoadRecord = StatusRecord

/** 负载历史记录响应 */
export interface LoadRecordsResponse {
  count: number
  records: LoadRecord[]
}

/** API 错误 */
export class ApiError extends Error {
  status: string
  code?: number

  constructor(message: string, status: string = 'error', code?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError)
    return error
  if (error instanceof CfsmError)
    return new ApiError(error.message, 'error', error.status)
  return new ApiError(error instanceof Error ? error.message : String(error))
}

// ==================== Client ====================

export class KomariApi {
  /** Current login state: CFSM reports `authorization: true` for a valid admin session. */
  async getMe(): Promise<MeInfo> {
    try {
      const config = await getConfig(true)
      return { logged_in: config.authorization === true, username: config.authorization ? 'admin' : '' }
    }
    catch (error) {
      throw toApiError(error)
    }
  }

  /** Site config mapped to Komari's public settings, with theme_options as theme_settings. */
  async getPublicSettings(signal?: AbortSignal, force = false): Promise<PublicSettings> {
    try {
      const config = await getConfig(force, signal)
      return buildPublicInfo(config, resolveThemeSettings(config))
    }
    catch (error) {
      throw toApiError(error)
    }
  }

  /** Save this theme's options to CFSM (POST /api/theme_options, admin login required). */
  async saveThemeSettings(_theme: string, settings: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    try {
      await saveThemeOptions(settings, signal)
    }
    catch (error) {
      throw toApiError(error)
    }
  }

  async getVersion(): Promise<VersionInfo> {
    try {
      const config = await getConfig()
      return { version: config.version ?? '', hash: '' }
    }
    catch (error) {
      throw toApiError(error)
    }
  }

  async getLoadRecords(uuid: string, hours: number, _maxCount?: number, signal?: AbortSignal): Promise<LoadRecordsResponse> {
    try {
      const records = historyRowsToStatusRecords(uuid, await fetchHistory(uuid, hours, signal))
      return { count: records.length, records }
    }
    catch (error) {
      throw toApiError(error)
    }
  }
}

// ==================== Singleton ====================

let sharedApiInstance: KomariApi | null = null

export function getSharedApi(): KomariApi {
  if (!sharedApiInstance)
    sharedApiInstance = new KomariApi()
  return sharedApiInstance
}

export function resetSharedApi(): void {
  sharedApiInstance = null
}

export default KomariApi
