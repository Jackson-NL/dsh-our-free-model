/**
 * ZCode 模型请求的「会话归属」材料（2026-12-05 起；上游 issue #959 / #994 实测的现行准入形态）。
 *
 * 官方客户端（`resources/glm/zcode.cjs`）每个模型请求都带：
 *
 * | 头 | 取值 | 变化规律 |
 * |---|---|---|
 * | `X-Session-Id` | 会话 id（去掉 `sess_` / `subagent_agent_` 前缀） | **会话内固定** |
 * | `X-Zcode-Session-Type` | `main`（主会话；子代理另有取值） | 固定 |
 * | `X-Request-Id` | UUID | 逐请求 |
 * | `X-Query-Id` | UUID | 逐请求 |
 * | `X-Zcode-Trace-Id` | UUID | 逐请求 |
 *
 * 以及请求体的 `metadata.user_id`（一个 **JSON 字符串**，不是对象）：
 * `{"device_id": <device_mid>, "account_uuid": "", "session_id": <与 X-Session-Id 相同>}`。
 *
 * ## 本插件怎么派生会话号
 *
 * DSH 不把「会话 id」交给适配器（`GenerateOptions` 里只有 messages / system），故按
 * **「账号的 `device_mid` + 首条 user 消息的文本」** 稳定派生一个 UUID：同一会话的多轮请求
 * 得到同一个值（首条消息在历史里的位置不变），不同会话、不同账号各不相同。
 *
 * ⚠ 只用**文本**，且必须在插日期块**之前**取：
 * - 日期块（`<system-reminder>`）按天变，算进去会话号每天都会变；
 * - 图片是 base64，既大又与「这是哪个会话」无关。
 *
 * ⚠ 三个逐请求 id **必须每次调用都新生成**（`buildZcodeAttributionHeaders` 不缓存）：
 * 沿用旧值等于告诉上游「这是同一个请求」，与官方客户端的行为不符。
 *
 * ⚠ 上游对会话头校验到什么程度**未经独立实测**（依据只有 issue 作者的抓包与实测）；
 * 这里逐项照官方形态发，不自行增删。
 */
import { createHash, randomUUID } from 'node:crypto'

/** 官方主会话的类型标记。 */
const SESSION_TYPE_MAIN = 'main'

/**
 * 会话号的种子：**首条 user 消息**的文本。
 *
 * 文本块用 `\n` 连接；首条 user 消息没有文本（如纯图片）或根本没有 user 消息时返回空串
 * （此时会话号只由 `device_mid` 决定，仍然稳定）。
 *
 * @param messages - 已转成 Anthropic 形态、**尚未**插日期块的消息。
 */
export function firstUserText(messages: readonly { role: string; content: unknown }[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    const parts: string[] = []
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const record = block as { type?: unknown; text?: unknown }
      if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
    }
    return parts.join('\n')
  }
  return ''
}

/**
 * 派生会话号：小写 UUID（v4 形态），由「`device_mid` + 种子」的 SHA-256 决定。
 *
 * 同样输入必得同样输出；输入只差一个字符也会得到完全不同的号。
 */
export function zcodeSessionId(deviceMid: string | undefined, seed: string): string {
  const device = typeof deviceMid === 'string' ? deviceMid : ''
  const hex = createHash('sha256').update(`${device}\n${seed}`, 'utf8').digest('hex')
  // 第 13 位固定为版本号 4，第 17 位高两位固定为 `10`（RFC 4122 的 v4 形态）。
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * 会话归属头。**每次调用都新建**对象与三个逐请求 id。
 *
 * @param sessionId - {@link zcodeSessionId} 派生的会话号。
 */
export function buildZcodeAttributionHeaders(sessionId: string): Record<string, string> {
  return {
    'X-Session-Id': sessionId,
    'X-Zcode-Session-Type': SESSION_TYPE_MAIN,
    'X-Request-Id': randomUUID(),
    'X-Query-Id': randomUUID(),
    'X-Zcode-Trace-Id': randomUUID(),
  }
}

/**
 * 请求体的 `metadata`（Anthropic Messages 的 `metadata.user_id`）。
 * `session_id` 与同一请求的 `X-Session-Id` 相同，`account_uuid` 官方恒为空串。
 */
export function zcodeRequestMetadata(deviceMid: string | undefined, sessionId: string): { user_id: string } {
  return {
    user_id: JSON.stringify({
      device_id: typeof deviceMid === 'string' ? deviceMid : '',
      account_uuid: '',
      session_id: sessionId,
    }),
  }
}
