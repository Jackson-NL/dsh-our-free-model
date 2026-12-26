/**
 * WorkBuddy / CodeBuddy 积分协议客户端（签到 + 余额）。
 *
 * 由 v2.5.8 的 credits.ts 整体移植而来：v2.6.0 起本项目把 credits.ts 重构为
 * 纯类型与格式化工具（`credits.js`），网络协议下放给各渠道，WorkBuddy 渠道随之
 * 移除、其协议实现一并消失。本文件把那部分协议原样带回，仅供 buddy 系两个产品
 * 使用；共享类型与 `roundCredits` 仍从 `credits.js` 导入，不在此重复声明。
 *
 * 端点与格式来自对 WorkBuddy 5.5.6 的逆向与真实请求实测（2026-09-14）：
 *   状态查询  POST /v2/billing/meter/checkin-activity-status   body {}
 *   领取      POST /v2/billing/meter/daily-checkin             body {}
 *   余额      POST /v2/billing/meter/get-user-resource         body {}
 */

import {
  BUDDY_DEPLOYMENT_TYPE,
  HTTP_HEADER_DOMAIN,
  HTTP_HEADER_PRODUCT,
  HTTP_HEADER_PRODUCT_CODE,
} from './buddy.js'
import type { BuddyCredential } from './buddy.js'
import {
  roundCredits,
  type CheckinStatus,
  type ClaimOutcome,
  type CreditBalance,
  type CreditPackage,
} from './credits.js'
import type { BuddyProduct } from './buddy-product.js'

/** 签到状态查询端点（权威状态源）。 */
export const CHECKIN_ACTIVITY_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
/** 每日签到领取端点。 */
export const DAILY_CHECKIN_PATH = '/v2/billing/meter/daily-checkin'
/**
 * 积分余额查询端点。
 *
 * **两个产品通用**（2026-09-15 实测）：CodeBuddy 中国版
 * （copilot.tencent.com）与 WorkBuddy 国际版（www.workbuddy.ai）都实现该端点，
 * 请求头与响应结构完全一致，只有 baseURL 不同（随 `product.endpoint` 切换）。
 *
 * 这与签到能力形成对比 —— **签到**只有中国版有（国际版内核里连
 * `checkin-status` / `daily-checkin` 的字面量都不存在），但**积分余额查询
 * 两边都有**。两者是彼此独立的能力，不要因为"国际版没有签到"就推断
 * 它也查不到余额。
 *
 * 该端点不在 CLI 内核里（内核只硬编码了 `get-dosage-notify` 用量通知），
 * 是 IDE 前端直接调用的，故静态搜索内核找不到，只能用真实凭据实测发现。
 */
export const USER_RESOURCE_PATH = '/v2/billing/meter/get-user-resource'

/** 签到请求超时（毫秒）。 */
const REQUEST_TIMEOUT_MS = 30_000

/** 服务端返回的 "今日已签到" 业务码（实测值）。 */
const CODE_ALREADY_CLAIMED = 10001
/** 静态分析列出的备选码表：1001=已领取 1002=无资格 1003=活动结束。 */
const CODE_ALREADY_CLAIMED_ALT = 1001
const CODE_NO_QUALIFICATION = 1002
const CODE_ACTIVITY_ENDED = 1003

/** 签到活动状态（字段名已转为 camelCase）。 */

/**
 * 一次领取的结果。
 *
 * ## `actionRequired`：把「需要用户操作」变成**显式语义**，而不是藏在文案里
 *
 * **真实缺陷（用户报障，2026-09-26）**：用本插件经 GitHub 授权**新注册**的
 * Qoder 账号尚未在 Qoder 侧开通每日领取，一键签到只说「当前没有可领取的活动」，
 * 用户不知道该怎么办。后端其实已给出可操作文案，但汇总行只显示计数
 * 「N 个活动未开启」，**用户看不到那条提示**。
 *
 * 修法不仅是在 UI 里多显示一句 message —— 那会让「这条 inactive 需要用户操作」
 * 这一语义**只存在于中文文案里**，前端（纯 JS，无类型检查）只能靠
 * 「有没有 message」去猜。故补一个**显式可选字段**：
 *
 * - 置 `true` 时，调用方应在结果里**单独、醒目地**展示该 message
 *   （它是给用户的行动指引，混在计数行里会被读漏）；
 * - 不置或 `false` 时按普通 `inactive` 处理（如「今天活动暂未开始」）；
 * - **可选**字段，故另外五个 provider（与所有既有调用方）无需改动，
 *   与 `src/trae-credits.ts` 用 `ClaimOutcome & { … }` 追加字段的先例同型。
 *
 * ⚠️ 与 `checkin-all.js`/`channel-pack.js` 的约定：前端判 `actionRequired === true`
 * **而不是**判 message 是否非空、更不是判文案内容 —— 后者会随措辞变化而失效。
 *
 * ## ⚠️ `coversToday`：把「这次的结果算不算**今天这一轮**」变成显式语义
 *
 * **真实缺陷（2026-10-02 审查 PR !33 定位）**：`already-claimed` 这个 kind
 * **天然有歧义** —— 它只说明「服务端认为没有可领的了」，而「没有可领的」在某些
 * 渠道里**不等于**「今天这条已领」。典型是 Qoder：活动**每日 10:00（UTC+8）
 * 才刷新**（服务端原文：「每日 10:00（UTC+8）刷新，领取后 30 天有效」）。
 * 于是上午 9 点那次查询看到的是**昨天**那条 `CLAIMED`，返回
 * `already-claimed`；上层若拿它当「今天已处理」的凭证记档，当天 10 点刷新后
 * 就再也不会去领 —— **每天静默漏掉 100 积分**。
 *
 * 修法不靠给每个渠道配一张「刷新时刻表」（那必然漂移），而是让**产出方自己
 * 回答**「我这条结果覆盖的是不是今天这一轮」：
 * - `coversToday` 缺省视为 `true` ⇒ 绝大多数渠道（每日签到语义）一行不用改；
 * - 观察到的是「刷新前的那一轮」时置 `false`。
 * 于是记账方（`auto-checkin.ts` 的 `shouldMarkToday`）根本不需要知道任何渠道的
 * 日界细节，只要数「有几条能证明今天已被处理」。
 *
 * ⚠️ 判据只能由**看得见该渠道刷新语义的那一层**给出（当前是 `qoder-credits.ts`），
 * 不要在汇总层用猜测补 —— 那正是本缺陷的成因。
 */
export interface ClaimOutcomeCommon {
  /**
   * 本次结果是否**覆盖「今天」这一轮**（缺省 `true`）。
   *
   * 置 `false` 表示「看到的是刷新前/上一轮的痕迹」，据此**不得**认定今天
   * 已处理（见上方缺陷说明）。
   */
  coversToday?: boolean
}



/** 账号的积分余额汇总。 */

/**
 * 构造签到/余额请求头。不含 X-Device-Token（实测非必需）。
 *
 * `X-Domain` **以产品配置为准**，而不是优先用凭据里的 `credential.domain`：
 * 凭据的 domain 是"登录时用的域名"的快照，若它系从另一个产品遗留/迁移而来
 * （典型场景：早期 workbuddy 指向中国版，改造成国际版后旧凭据仍写着
 * copilot.tencent.com），跟着凭据走就会把请求的身份标识发错区域。请求的
 * baseURL 来自 `product.endpoint`，X-Domain 必须与之一致，否则前后矛盾。
 *
 * 保留凭据 domain 仅作为产品未声明 apiDomain 时的兜底。
 */
function checkinHeaders(credential: BuddyCredential, product: BuddyProduct): Headers {
  const headers = new Headers()
  headers.set('Authorization', `Bearer ${credential.access_token}`)
  headers.set('Accept', 'application/json')
  headers.set('Content-Type', 'application/json')
  headers.set(HTTP_HEADER_DOMAIN, product.apiDomain || credential.domain || '')
  headers.set(HTTP_HEADER_PRODUCT, BUDDY_DEPLOYMENT_TYPE)
  headers.set(HTTP_HEADER_PRODUCT_CODE, product.productCode)
  if (credential.user_id !== undefined && credential.user_id.length > 0) {
    headers.set('X-User-Id', credential.user_id)
  }
  if (credential.enterprise_id !== undefined && credential.enterprise_id.length > 0) {
    headers.set('X-Enterprise-Id', credential.enterprise_id)
    headers.set('X-Tenant-Id', credential.enterprise_id)
  }
  headers.set('User-Agent', product.userAgent)
  return headers
}

/** 从 JSON 安全读取布尔值。 */
function readBool(source: Record<string, unknown>, key: string): boolean {
  return source[key] === true
}

/** 从 JSON 安全读取数字。 */
function readNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 从 JSON 安全读取字符串。 */
function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  return typeof value === 'string' ? value : ''
}

/** 从 JSON 安全读取字符串数组。 */
function readStringArray(source: Record<string, unknown>, key: string): string[] {
  const value = source[key]
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/**
 * 一次计费请求的原始结果。
 *
 * 失败时保留**原因说明**而不是笼统的 undefined：网络异常时带上底层错误消息
 * （如 "socket hang up"），便于上层如实呈现失败原因，也便于排查。
 * `rejected` 标出网关是否以 HTTP 401/403 拒绝了这份凭据 —— 这一种换一枚新令牌
 * 可能恢复，其余失败（网络、网关 5xx）换令牌没有意义。
 */
type PostResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: string; rejected: boolean }

/**
 * 腾讯计费接口一次调用的公共部分：失败时带原因，并标出网关是否拒绝了凭据。
 * 三个「带原因」的查询都以此为底，`withCredentialRenewal` 只认这两个字段。
 */
export interface BuddyBillingAttempt {
  /** 失败原因；成功时缺省。 */
  error?: string
  /** 网关以 HTTP 401/403 拒绝了这份凭据（令牌过期，或被服务端提前作废）。 */
  rejected?: boolean
}

/** HTTP 401/403 即凭据被拒；其余状态如实上报，不做推断。 */
const isRejectedStatus = (status: number): boolean => status === 401 || status === 403

/**
 * 业务码非 0 的原因说明。响应体以 401/403 作业务码时同样算凭据被拒。
 * 原因里保留业务码与上游原文，界面与日志据此才能分清「凭据问题」和其它拒绝。
 */
function businessFailure(body: Record<string, unknown>, fallback: string): BuddyBillingAttempt {
  const code = typeof body.code === 'number' ? body.code : -1
  const message = readString(body, 'msg') || readString(body, 'message')
  return {
    error: message.length > 0 ? `${fallback}（业务码 ${code}）：${message}` : `${fallback}（业务码 ${code}）`,
    ...isRejectedStatus(code) ? { rejected: true } : {},
  }
}

/** 响应体可解析为对象、但缺少必要字段时的统一失败说明。 */
const UNPARSABLE_RESPONSE_MESSAGE = '请求失败或响应无法解析'

/**
 * 发起一次签到请求并解析 JSON 响应体。
 * 网络失败或响应无法解析为对象时返回失败原因（由调用方决定如何呈现）。
 *
 * ⚠️ **不要用 `response.json()`**：凭据过期/失效时，腾讯网关返回的是
 * **HTML 错误页**而不是 JSON，`json()` 会抛
 * `Unexpected token '<', "<html> <h"... is not valid JSON` —— 这条消息对
 * 用户毫无意义，也看不出真正原因是「凭据过期」。故先取文本、再尝试解析，
 * 非 JSON 时带上 HTTP 状态码与响应片段（真实缺陷：用户看到的就是上面那句）。
 */
async function postJson(
  path: string,
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
): Promise<PostResult> {
  try {
    const response = await fetcher(`${product.endpoint}${path}`, {
      method: 'POST',
      headers: checkinHeaders(credential, product),
      body: '{}',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      // 非 JSON：多半是网关 HTML 错误页（凭据失效的典型表现）。
      // 如实带上状态码，让「HTTP 401/403 → 凭据问题」这条线索浮出来。
      return { ok: false, message: describeNonJsonResponse(response.status, text), rejected: isRejectedStatus(response.status) }
    }
    if (typeof parsed !== 'object' || parsed === null) {
      return { ok: false, message: UNPARSABLE_RESPONSE_MESSAGE, rejected: false }
    }
    return { ok: true, body: parsed as Record<string, unknown> }
  } catch (error) {
    // 保留原始错误消息（含超时/连接被重置等信号），不吞掉诊断信息。
    return { ok: false, message: error instanceof Error ? error.message : String(error), rejected: false }
  }
}

/**
 * 把「响应不是 JSON」整理成可读原因。
 *
 * 凭据过期时腾讯网关返回 HTML 错误页，原始报错是
 * `Unexpected token '<', "<html> <h"... is not valid JSON` —— 用户既不知道
 * 发生了什么，也看不出该重新登录。这里改为明确指向凭据问题并附状态码。
 */
function describeNonJsonResponse(status: number, text: string): string {
  // 401/403 基本就是凭据失效；其余状态也一并如实给出，不做过度推断。
  if (status === 401 || status === 403) {
    return `凭据已失效（HTTP ${status}），请重新登录该账号`
  }
  const snippet = text.trim().slice(0, 80).replace(/\s+/g, ' ')
  return `服务端返回了非 JSON 响应（HTTP ${status}）：${snippet}`
}

/**
 * 网络层失败的公共落点：请求没发出去、超时，或网关回了非 JSON（凭据失效时是 HTML 错误页）。
 */
const transportFailure = (result: Extract<PostResult, { ok: false }>): BuddyBillingAttempt =>
  ({ error: result.message, ...result.rejected ? { rejected: true } : {} })

/**
 * 查询签到活动状态（带原因）。
 * 使用 checkin-activity-status（权威源，非 checkin-status）。
 */
export async function fetchCheckinStatusDetailed(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<BuddyBillingAttempt & { status: CheckinStatus | null }> {
  const result = await postJson(CHECKIN_ACTIVITY_STATUS_PATH, credential, product, fetcher)
  if (!result.ok) return { status: null, ...transportFailure(result) }
  const body = result.body
  if (body.code !== 0) return { status: null, ...businessFailure(body, '签到活动状态查询失败') }
  const data = body.data
  if (typeof data !== 'object' || data === null) {
    return { status: null, error: '签到活动状态响应缺少 data 字段' }
  }
  const record = data as Record<string, unknown>
  return {
    status: {
      active: readBool(record, 'active'),
      todayCheckedIn: readBool(record, 'today_checked_in'),
      streakDays: readNumber(record, 'streak_days'),
      dailyCredit: readNumber(record, 'daily_credit'),
      todayCredit: readNumber(record, 'today_credit'),
      isStreakDay: readBool(record, 'is_streak_day'),
      totalCredits: readNumber(record, 'total_credits'),
      checkinDates: readStringArray(record, 'checkin_dates'),
      activityName: readString(record, 'activity_name'),
      themeName: readString(record, 'theme_name'),
      endTime: readString(record, 'end_time'),
    },
  }
}

/**
 * 查询签到活动状态。
 * 网络失败、响应非法或业务码非 0 时返回 null。
 */
export async function fetchCheckinStatus(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<CheckinStatus | null> {
  return (await fetchCheckinStatusDetailed(credential, product, fetcher)).status
}

/**
 * 执行每日签到领取（带原因）。
 *
 * 判定顺序：先看业务码是否属于「已领取 / 无资格 / 活动结束」这些非致命类别，
 * 再看是否成功，最后归为 failed。判定以响应体 code 为准（重复领取是 HTTP 400，
 * 只看状态码会把幂等情况误报为失败）。
 *
 * 失败时 `error` 与 `outcome.message` 同文：前者供 `withCredentialRenewal` 改写，
 * 调用方再把改写后的原因放回 `outcome.message`。
 */
export async function claimDailyCheckinDetailed(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<BuddyBillingAttempt & { outcome: ClaimOutcome }> {
  const failed = (code: number, message: string, rejected?: boolean): BuddyBillingAttempt & { outcome: ClaimOutcome } =>
    ({ outcome: { kind: 'failed', code, message }, error: message, ...rejected ? { rejected: true } : {} })
  const result = await postJson(DAILY_CHECKIN_PATH, credential, product, fetcher)
  if (!result.ok) return failed(-1, result.message, result.rejected)
  const body = result.body
  const code = typeof body.code === 'number' ? body.code : -1
  const message = readString(body, 'msg')

  if (code === CODE_ALREADY_CLAIMED || code === CODE_ALREADY_CLAIMED_ALT) {
    return { outcome: { kind: 'already-claimed', message: message.length > 0 ? message : '今天已签到' } }
  }
  if (code === CODE_NO_QUALIFICATION || code === CODE_ACTIVITY_ENDED) {
    return { outcome: { kind: 'inactive', message: message.length > 0 ? message : '当前无领取资格' } }
  }
  if (code !== 0) {
    const failure = businessFailure(body, '领取失败')
    return failed(code, failure.error ?? '领取失败', failure.rejected)
  }
  const data = body.data
  if (typeof data !== 'object' || data === null) {
    return failed(code, '领取响应缺少 data 字段')
  }
  const record = data as Record<string, unknown>
  const delayed = readString(record, 'message')
  return {
    outcome: {
      kind: 'claimed',
      credit: readNumber(record, 'credit'),
      streakDays: readNumber(record, 'streak_days'),
      isStreakDay: readBool(record, 'is_streak_day'),
      ...delayed.length > 0 ? { delayedMessage: delayed } : {},
    },
  }
}

/** 执行每日签到领取。 */
export async function claimDailyCheckin(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<ClaimOutcome> {
  return (await claimDailyCheckinDetailed(credential, product, fetcher)).outcome
}

/**
 * 读取一个数值字段，优先取带 `Precise` 后缀的精确版本。
 *
 * 实测：`CapacityRemain` = 247（整数、截断），`CapacityRemainPrecise` = "247.87"
 * （字符串、两位小数）。IDE 显示的是后者，因此精确值优先；精确值缺失或无法
 * 解析时回退到整数版，保证老响应格式仍能读出数字。
 */
function readPreciseNumber(source: Record<string, unknown>, baseKey: string): number {
  const precise = source[`${baseKey}Precise`]
  if (typeof precise === 'string') {
    const parsed = Number.parseFloat(precise)
    if (Number.isFinite(parsed)) return parsed
  }
  if (typeof precise === 'number' && Number.isFinite(precise)) return precise
  return readNumber(source, baseKey)
}

/**
 * 服务端标记「该资源包已过期」的 Status 值（实测）。
 *
 * 实测某 CodeBuddy 账号的 5 个包里，两个带 `ExpiredTime`（2026-06-02 /
 * 2026-06-06）的条目 Status 均为 3，三个有效条目为 0。故把 3 视为失效；
 * 其他未知取值一律当成有效（宁可多显示一个额度，也不要把能用的额度藏起来）。
 */
const PACKAGE_STATUS_EXPIRED = 3

/**
 * 从 `get-user-resource` 的一个 Account 条目解析资源包。
 *
 * 包名回退链：`PackageName` → `SubProductName` → `PackageCode`。实测两个产品
 * 都会下发 `PackageName`，但企业版等变体可能只有其中之一，故逐级回退而不是
 * 显示成空字符串。
 *
 * 余额取 **`CycleCapacityRemain`（本周期口径）** 而非 `CapacityRemain`
 * （终身口径）—— 理由见 {@link CreditPackage} 的字段对照表。
 */
function parseCreditPackage(entry: Record<string, unknown>): CreditPackage {
  const name = readString(entry, 'PackageName')
    || readString(entry, 'SubProductName')
    || readString(entry, 'PackageCode')
  const unit = readString(entry, 'CapacityUnit') || readString(entry, 'OriginUnit')
  const status = entry.Status
  const expiredTime = readString(entry, 'ExpiredTime')
  // 扣费截止时间（毫秒）。0 / 缺失 = 服务端未下发，按「未知」处理而非「已过期」。
  const deductionEndTime = readNumber(entry, 'DeductionEndTime')
  // 失效判定：Status 显式为已过期，或存在已过去的 ExpiredTime，
  // 或扣费截止已过（实测有效包的该字段都在未来，故这条只会捞出真正作废的包）。
  const expiredAt = expiredTime.length > 0 ? Date.parse(expiredTime.replace(' ', 'T')) : Number.NaN
  const active = status !== PACKAGE_STATUS_EXPIRED
    && !(Number.isFinite(expiredAt) && Date.now() >= expiredAt)
    && !(deductionEndTime > 0 && Date.now() >= deductionEndTime)
  return {
    name,
    unit,
    remaining: readPreciseNumber(entry, 'CycleCapacityRemain'),
    total: readPreciseNumber(entry, 'CycleCapacitySize'),
    used: readPreciseNumber(entry, 'CycleCapacityUsed'),
    active,
    cycleStartTime: readString(entry, 'CycleStartTime'),
    cycleEndTime: readString(entry, 'CycleEndTime'),
    expiredTime,
    ...deductionEndTime > 0 ? { deductionEndTime } : {},
  }
}

/**
 * 查询账号的积分余额（带原因）。
 *
 * 两个产品通用（见 {@link USER_RESOURCE_PATH} 的说明）。
 *
 * 注意 `data` 是**双层嵌套**：`data.Response.Data.Accounts[]`。这与签到端点的
 * 单层 `data` 结构不同，是本接口最容易解析错的地方。
 */
export async function fetchCreditBalanceDetailed(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<BuddyBillingAttempt & { balance: CreditBalance | null }> {
  const result = await postJson(USER_RESOURCE_PATH, credential, product, fetcher)
  if (!result.ok) return { balance: null, ...transportFailure(result) }
  const body = result.body
  if (body.code !== 0) return { balance: null, ...businessFailure(body, '余额查询失败') }
  // data.Response.Data —— 两层嵌套，逐层校验，任一层缺失即视为不可解析
  const outer = body.data
  if (typeof outer !== 'object' || outer === null) return { balance: null, error: '余额响应缺少 data 字段' }
  const response = (outer as Record<string, unknown>).Response
  if (typeof response !== 'object' || response === null) return { balance: null, error: '余额响应缺少 Response 字段' }
  const inner = (response as Record<string, unknown>).Data
  if (typeof inner !== 'object' || inner === null) return { balance: null, error: '余额响应缺少 Response.Data 字段' }
  const accounts = (inner as Record<string, unknown>).Accounts
  if (!Array.isArray(accounts)) return { balance: null, error: '余额响应缺少 Response.Data.Accounts 字段' }

  const packages: CreditPackage[] = []
  for (const item of accounts) {
    if (typeof item !== 'object' || item === null) continue
    packages.push(parseCreditPackage(item as Record<string, unknown>))
  }
  // 只累加**有效**包的本周期余额：失效包里的额度服务端仍会返回，但不能用于
  // 扣费，并进总额会让数字虚高（实测某账号因此从 155.67 变成 655.67）。
  //
  // 累加后按两位小数规整：服务端精确值本身带浮点表示（如 55.67000031），
  // 多包相加会把尾数噪声显式化——金额展示到分即可。
  const total = roundCredits(
    packages.reduce((sum, pkg) => sum + (pkg.active ? pkg.remaining : 0), 0),
  )
  // 失效包的余额单独汇总，供 UI 提示「另有 N 已失效」——既不误导也不丢信息
  const expiredTotal = roundCredits(
    packages.reduce((sum, pkg) => sum + (pkg.active ? 0 : pkg.remaining), 0),
  )
  return { balance: { total, packages, expiredTotal } }
}

/**
 * 查询账号的积分余额（剩余 credits）。
 * 网络失败、响应非法或业务码非 0 时返回 null —— 让调用方能把「查不到」与
 * 「余额为 0」区分开，不要把网络故障显示成 0 积分。需要原因时用
 * {@link fetchCreditBalanceDetailed}。
 */
export async function fetchCreditBalance(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<CreditBalance | null> {
  return (await fetchCreditBalanceDetailed(credential, product, fetcher)).balance
}

/**
 * 凭据被拒时的自愈：网关以 HTTP 401/403 拒绝令牌时，换一枚新令牌把同一个请求重试一次。
 *
 * ## 为什么需要
 *
 * 账号池里的 access_token 会被服务端**提前作废**（同一账号在别处重新登录、令牌被吊销），
 * 而它的 `exp` 与账号池里的有效期都还在未来 —— 于是卡片显示「22 天后」才到期，
 * 积分接口却一律失败。对话路径早就如此处理（401 → 续期 → 重试），积分路径没有：
 * 用户只能自己对每个账号点「续期」再「刷新余额」。
 *
 * ## 边界
 *
 * - 只在 `attempt` **明确报告 `rejected`** 时才续期。网络失败、网关 5xx、业务码非 0
 *   换令牌没有意义，不做无谓的令牌轮换。
 * - 续期不成时保留首次结果，并把原因写进 `error`：refresh token 已失效的账号由此
 *   得到「请重新登录」的明确提示，而不是一句查不出所以然的「余额查询失败」。
 * - 续期成功但重试仍被拒，如实说明「已续期仍被拒」—— 这说明问题不在令牌新旧。
 *
 * @param credential 本次调用解析出的凭据。
 * @param attempt 用给定凭据发一次请求；结果需带 `rejected` / `error`。
 * @param renew 续期该账号并返回新凭据；失败时抛错，读不到新凭据时返回 undefined。
 */
export async function withCredentialRenewal<T extends BuddyBillingAttempt>(
  credential: BuddyCredential,
  attempt: (credential: BuddyCredential) => Promise<T>,
  renew: () => Promise<BuddyCredential | undefined>,
): Promise<T> {
  const first = await attempt(credential)
  if (first.rejected !== true) return first
  let renewal: string
  try {
    const renewed = await renew()
    if (renewed !== undefined) {
      const second = await attempt(renewed)
      return second.rejected === true
        ? { ...second, error: `已自动续期，但仍被服务端拒绝：${second.error ?? ''}` }
        : second
    }
    renewal = '续期后读不到新凭据'
  } catch (error) {
    renewal = error instanceof Error && error.name === 'RefreshTokenExpiredError'
      ? 'refresh token 已失效'
      : error instanceof Error ? error.message : String(error)
  }
  return { ...first, error: `令牌已被服务端拒绝，自动续期未成功（${renewal}）。请在 Channel Pack 重新登录该账号` }
}


/**
 * 单位归一化与「数值 + 单位」的渲染以 `credits.ts` 为权威实现（上游 2026-10-21
 * 把这套工具提取成了共享模块）。本模块曾自带一份同文实现；为免两处漂移，这里
 * 只做转发 —— 既有的 `from './buddy-credits.js'` 导入方无需改动。
 */
export {
  claimUnitLabel,
  claimUnitOf,
  formatClaimGains,
  formatCreditAmount,
  formatTokenAmount,
  formatUnitAmount,
  normalizeCreditUnit,
} from './credits.js'
export type { ClaimTotalsByUnit, ClaimUnit } from './credits.js'

