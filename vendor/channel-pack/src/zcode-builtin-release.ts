/**
 * ZCode 官方「内置模型 release」的只读解析：各套餐承载哪些模型、每个模型的能力。
 *
 * ## 为什么需要它
 *
 * `GET /api/v1/client/configs` 的 `data.builtinModels` 只是**模型池**（实测只有
 * `GLM-5.3` / `GLM-5.3-Flash` 两条），而官方客户端按套餐展示的清单来自另一份配置：
 * 同一响应里的 `data.configs.builtin_provider_config_json` 指向的 CDN JSON
 * （官方安装目录 `resources/config/provider/zcode-builtin.json` 是它的离线副本）。
 * `GLM-5.4` 只在后者的 Start Plan / Coding Plan 清单里 —— 只读 `builtinModels`
 * 的目录永远没有它。
 *
 * ## 用到的字段（2026-12-04，release revision 52 实测）
 *
 * - `config.providerConfigRules.providerRules[].config`
 *   - `access.mode`：`start-plan` / `individual-coding-plan` / `team-coding-plan`
 *     / `off-peak` / `highspeed`
 *   - `builtinModelIds`：该套餐的模型清单（**即官方展示顺序**）
 * - `config.modelConfigRules.modelRules[]`：`{ modelMatch, config }`
 * - `config.modelConfigRules.modelApiRules[]`：`{ modelMatch, apiTypeMatch, config }`
 * - `config.modelConfigRules.builtinProviderModelRules[]`：
 *   `{ providerId, modelId, config: { enabled } }`
 *
 * 叠加的顺序与判据照官方 `ModelConfigStore.resolve()`（`resources/glm/zcode.cjs`）：
 * `modelMatch` 是**忽略大小写的锚定正则**（`^(?:…)$`），**每条命中的规则都参与**，
 * 依次是 `modelRules` → `modelApiRules`（另按接口类型过滤）→ 精确规则，
 * 字段**逐层覆盖**而不是整段替换 —— `modelApiRules` 只带请求模板 `map`，
 * 整段替换会把前面规则给的 `values` / `max` 冲掉。
 *
 * ⚠ **只读、不猜**：能力字段照抄上游；缺的字段给保守值，不按「同族应该一样」推断。
 */
import type { ZcodeRemoteModelLike } from './zcode-product.js'
import type { ZcodeChannel } from './zcode-transport.js'

/** release 的 `access.mode` → 本插件会路由的通道；其余（闲时、高速）不路由，不进目录。 */
const CHANNEL_BY_MODE: ReadonlyMap<string, ZcodeChannel> = new Map([
  ['start-plan', 'start-plan'],
  ['individual-coding-plan', 'coding-plan'],
  ['team-coding-plan', 'coding-plan'],
])

/** 本插件两条通道用的接口类型（`modelApiRules[].apiTypeMatch` 的匹配目标）。 */
const API_TYPE = 'anthropic-messages'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 逐层取对象字段；任何一层不是对象即视为没有。 */
function field(value: unknown, ...path: readonly string[]): unknown {
  let current = value
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

/** 数组里的对象项；形状不对的项直接丢弃。 */
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** 官方匹配：忽略大小写的锚定正则；非法正则按「不命中」处理，不抛错。 */
function matcher(pattern: unknown): (value: string) => boolean {
  if (typeof pattern !== 'string' || pattern.length === 0) return () => false
  let regex: RegExp
  try {
    regex = new RegExp(`^(?:${pattern})$`, 'i')
  } catch {
    return () => false
  }
  return (value) => regex.test(value)
}

/**
 * 把 `patch` 逐字段叠到 `target` 上并返回它（官方 `overlay` 的语义）：
 * 两边都是对象则下钻，其余（含数组）整体替换；`undefined` 不覆盖。
 */
function overlay(target: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (!isRecord(patch)) return target
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const current = target[key]
    if (isRecord(current) && isRecord(value)) overlay(current, value)
    else if (isRecord(value)) target[key] = overlay({}, value)
    else target[key] = value
  }
  return target
}

/** 该套餐里这个模型的最终配置（`modelRules` → `modelApiRules` → 精确规则）。 */
function resolveModelConfig(
  source: Readonly<{ modelRules: readonly Record<string, unknown>[]; modelApiRules: readonly Record<string, unknown>[]; builtinProviderModelRules: readonly Record<string, unknown>[] }>,
  providerId: unknown,
  modelId: string,
): Record<string, unknown> {
  const config: Record<string, unknown> = {}
  for (const rule of source.modelRules) {
    if (matcher(rule.modelMatch)(modelId)) overlay(config, rule.config)
  }
  for (const rule of source.modelApiRules) {
    const byApi = rule.apiTypeMatch === undefined || matcher(rule.apiTypeMatch)(API_TYPE)
    if (byApi && matcher(rule.modelMatch)(modelId)) overlay(config, rule.config)
  }
  for (const rule of source.builtinProviderModelRules) {
    if (rule.providerId === providerId && rule.modelId === modelId) overlay(config, rule.config)
  }
  return config
}

/**
 * 这几条通道在 release 里能看到的模型（**保持官方清单顺序**）。
 *
 * 同一模型被多个套餐规则列出时只占一个位置（取第一条没被禁用的）；
 * 最终 `enabled === false` 的模型不返回。
 *
 * ⚠ 默认档位取 `reasoningLevel.values` 的**末项** —— 官方
 * `createModelCatalogPort` 就是这么给 `defaultReasoningLevel` 的。
 */
export function releaseModelCatalog(
  release: unknown,
  channels: readonly ZcodeChannel[],
): ZcodeRemoteModelLike[] {
  if (!isRecord(release) || channels.length === 0) return []
  const modelConfig = field(release, 'config', 'modelConfigRules')
  const source = {
    modelRules: records(field(modelConfig, 'modelRules')),
    modelApiRules: records(field(modelConfig, 'modelApiRules')),
    builtinProviderModelRules: records(field(modelConfig, 'builtinProviderModelRules')),
  }
  const models: ZcodeRemoteModelLike[] = []
  const seen = new Set<string>()
  for (const rule of records(field(release, 'config', 'providerConfigRules', 'providerRules'))) {
    const mode = field(rule, 'config', 'access', 'mode')
    const channel = typeof mode === 'string' ? CHANNEL_BY_MODE.get(mode) : undefined
    if (channel === undefined || !channels.includes(channel)) continue
    const ids = field(rule, 'config', 'builtinModelIds')
    if (!Array.isArray(ids)) continue
    for (const id of ids) {
      if (typeof id !== 'string' || id.trim().length === 0) continue
      const key = id.toLowerCase()
      if (seen.has(key)) continue
      const config = resolveModelConfig(source, rule.providerId, id)
      if (config.enabled === false) continue
      seen.add(key)
      const values = field(config, 'optionSpecs', 'reasoningLevel', 'values')
      const reasoningLevels = Array.isArray(values)
        ? values.filter((level): level is string => typeof level === 'string' && level.length > 0)
        : []
      models.push({
        id,
        name: id,
        // 缺字段时给保守值（0 会让 DSH 认为无窗口），与 builtinModels 的缺省一致。
        contextWindow: positive(field(config, 'properties', 'contextWindow')) ?? 200_000,
        maxTokens: positive(field(config, 'optionSpecs', 'maxOutputTokens', 'max')) ?? 32_768,
        supportsImage: field(config, 'properties', 'inputFormat', 'supportsImage') === true,
        ...reasoningLevels.length > 0
          ? { reasoningLevels, defaultReasoningLevel: reasoningLevels[reasoningLevels.length - 1] }
          : {},
      })
    }
  }
  return models
}
