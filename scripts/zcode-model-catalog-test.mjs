/**
 * ZCode 模型目录：`client/configs` 的 `builtinModels` 只是「模型池」，
 * 官方客户端按套餐展示的清单来自内置 release
 * （`data.configs.builtin_provider_config_json` → `providerRules[].config.builtinModelIds`）。
 * GLM-5.4 只出现在 release 里 —— 只读 `builtinModels` 的目录永远没有它。
 *
 *     node scripts/zcode-model-catalog-test.mjs            # 打包产物：真实挂载后的适配器
 *     node scripts/zcode-model-catalog-test.mjs --source   # TypeScript 源码（另含解析细节）
 *
 * 只用隔离凭据、临时状态目录和请求替身，不访问真实上游。
 * 夹具照抄官方 release revision 52（2026-12-04 取自 CDN）里与套餐模型相关的规则；
 * `map` 是官方客户端专用的请求模板，与目录无关，故省略。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const CONFIGS_URL = 'https://zcode.z.ai/api/v1/client/configs'
const RELEASE_URL = 'https://cdn.example.invalid/zcode-builtin-fixture.json'

/** `client/configs` 实测形状：`builtinModels` 是对象（键为序号），档位键序 low / max / high。 */
const BUILTIN_MODELS = {
  0: {
    modelId: 'GLM-5.3', contextWindow: 1000000, maxCompletionTokens: 128000, capabilities: {},
    reasoning: { levels: { low: {}, max: {}, high: {} }, defaultLevel: 'max' },
  },
  1: {
    modelId: 'GLM-5.3-Flash', contextWindow: 1000000, maxCompletionTokens: 128000, capabilities: { vision: true },
    reasoning: { levels: { low: {}, max: {}, high: {} }, defaultLevel: 'max' },
  },
}

/** 官方 `modelRules` 里命中套餐模型的规则（保持原顺序：后者覆盖前者）。 */
const MODEL_RULES = [
  { modelMatch: '.*', config: { enabled: true, properties: { contextWindow: 1000000, inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false } }, optionSpecs: { maxOutputTokens: { max: 128000 }, reasoningLevel: { values: ['disabled', 'enabled'] } } } },
  { modelMatch: '(?:.*/)?glm[^/]*', config: { properties: { contextWindow: 1000000, inputFormat: { supportsImage: true, supportsVideo: true, supportsPdf: true } }, optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] }, maxOutputTokens: { max: 128000 } } } },
  { modelMatch: '.*GLM-5\\.2.*', config: { properties: { contextWindow: 1000000, inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false } }, optionSpecs: { reasoningLevel: { values: ['disabled', 'high', 'max'] }, maxOutputTokens: { max: 128000 } } } },
  { modelMatch: '.*GLM-5-Turbo.*', config: { properties: { contextWindow: 200000, inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false } }, optionSpecs: { reasoningLevel: { values: ['disabled', 'enabled'] }, maxOutputTokens: { max: 64000 } } } },
  { modelMatch: '.*glm-5\\.3.*', config: { properties: { contextWindow: 1000000, inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false } }, optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] }, maxOutputTokens: { max: 128000 } } } },
  { modelMatch: '.*glm-5\\.3-flash.*', config: { properties: { inputFormat: { supportsImage: true, supportsVideo: true, supportsPdf: true } } } },
  { modelMatch: '.*glm-5\\.3', config: { properties: { contextWindow: 500000 } } },
  { modelMatch: '.*glm-5\\.4.*', config: { properties: { contextWindow: 500000 } } },
]

/** 官方 `modelApiRules` 只带请求模板（`map`）；它们不得把 `values` / `max` 冲掉。 */
const MODEL_API_RULES = [
  { modelMatch: '.*', apiTypeMatch: 'anthropic-messages', config: { optionSpecs: { reasoningLevel: { map: '<map>' }, maxOutputTokens: { map: '<map>' } } } },
  { modelMatch: '.*claude-(?:opus-(?:4[.-]8|5)|(?:fable|mythos)-5(?:[.-]1)?).*', apiTypeMatch: 'anthropic-messages', config: { properties: { supportsMidConversationSystem: true } } },
  { modelMatch: '.*(?:ox-alpha|glm-x-preview-f|x-preview-f-free).*', apiTypeMatch: 'anthropic-messages', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'], map: '<map>' } } } },
  { modelMatch: '.*glm-5.*', apiTypeMatch: 'anthropic-messages', config: { optionSpecs: { reasoningLevel: { map: '<map>' } } } },
]

const plan = (account, mode, builtinModelIds) => ({
  providerId: `account:${account}`, config: { access: { type: 'zhipu-account', mode, accountType: account.startsWith('zai') ? 'zai' : 'bigmodel' }, builtinModelIds },
})

/** 官方各套餐的 `builtinModelIds`；闲时 / 高速两条带一个夹具专用 id，用来证明它们不进目录。 */
const baseProviderRules = () => [
  plan('zai-individual-coding-plan', 'individual-coding-plan', ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash']),
  plan('zai-team-coding-plan', 'team-coding-plan', ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash']),
  plan('zai-start-plan', 'start-plan', ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo']),
  plan('bigmodel-individual-coding-plan', 'individual-coding-plan', ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash']),
  plan('bigmodel-team-coding-plan', 'team-coding-plan', ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash']),
  plan('bigmodel-start-plan', 'start-plan', ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo']),
  plan('zai-offpeak-idle-plan', 'off-peak', ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-Offpeak-Fixture']),
  plan('bigmodel-offpeak-idle-plan', 'off-peak', ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-Offpeak-Fixture']),
  plan('zai-highspeed-card', 'highspeed', ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-Highspeed-Fixture']),
]

const buildRelease = ({ providerRules = baseProviderRules(), modelRules = MODEL_RULES, modelApiRules = MODEL_API_RULES, builtinProviderModelRules = [] } = {}) => ({
  schemaVersion: 1,
  revision: 52,
  config: {
    providerConfigRules: { providerRules },
    modelConfigRules: { modelRules, modelApiRules, providerSiteRules: [], templateModelRules: [], builtinProviderModelRules },
  },
})

/** `releaseUrl` / `builtinModels` 传 `null` 表示响应里没有这一项。 */
const buildConfigs = ({ releaseUrl = RELEASE_URL, builtinModels = BUILTIN_MODELS } = {}) => ({
  code: 0,
  data: {
    ...(builtinModels === null ? {} : { builtinModels }),
    ...(releaseUrl === null ? {} : { configs: { builtin_provider_config_json: releaseUrl } }),
  },
})

const jwtOnly = { zcode_jwt: 'fixture-jwt', device_mid: 'fixture-device-mid' }
const codingOnly = { zcode_jwt: '', device_mid: 'fixture-device-mid', coding_plan_key_zai: 'fixture-coding-key' }
/** 目录断言用的投影（顺序即对象键序）。 */
const pick = model => [model.id, model.name, model.contextWindow, model.maxTokens, model.supportsImage,
  model.reasoningLevels, model.defaultReasoningLevel]

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-zcode-catalog-'))
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceMode = process.argv.includes('--source')
const ts = sourceMode ? (await import('typescript')).default : undefined
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (sourceMode && context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (sourceMode && url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const file = fileURLToPath(url)
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: file,
      }).outputText }
    }
    return nextLoad(url, context)
  },
})
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'

// 请求替身：目录相关的两个地址按下面的变量应答，其余上游调用（挂载时的额度、签到等）一律按故障处理。
let configsBody = JSON.stringify(buildConfigs())
let releaseBody = JSON.stringify(buildRelease())
let releaseStatus = 200
const requests = []
const fakeFetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
  requests.push({ url: url.href, method: init?.method ?? 'GET', headers: init?.headers })
  if (url.href.startsWith(CONFIGS_URL)) return new Response(configsBody, { status: 200 })
  if (url.href === RELEASE_URL) return new Response(releaseBody, { status: releaseStatus })
  return new Response('offline', { status: 500 })
}
const savedFetch = globalThis.fetch
globalThis.fetch = fakeFetch
const dispose = []
let checks = 0
async function check(name, run) { await run(); checks++; console.log(`ok  ${name}`) }

try {
  if (sourceMode) await verifySourceDetails()
  await verifyMountedCatalog()
} finally {
  for (const cleanup of dispose.reverse()) await cleanup()
  globalThis.fetch = savedFetch
  hooks.deregister()
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`zcode-model-catalog: ${checks} 项通过（${sourceMode ? '源码' : '打包产物'}）`)

/** 源码层：直接调目录解析与路由，覆盖挂载路径到不了的边界。 */
async function verifySourceDetails() {
  const { fetchZcodeModels } = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const { describeChannels, resolveChannelFor } = await import('../vendor/channel-pack/src/zcode-transport.ts')
  const BUILTIN_ONLY = ['GLM-5.3', 'GLM-5.3-Flash']

  await check('目录并入凭据可用套餐的 builtinModelIds，官方顺序在前、builtinModels 独有的排后', async () => {
    const models = await fetchZcodeModels(jwtOnly, fakeFetch)
    assert.deepEqual(models.map(model => model.id), ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo', 'GLM-5.3'])
    assert.deepEqual(requests.map(request => request.url.split('?')[0]), [CONFIGS_URL, RELEASE_URL],
      '先取 client/configs，再按其中的地址取 release，各一次')
    assert.equal(requests[1].headers?.authorization, undefined, 'release 是公开 CDN 资源，不带账号凭据')
  })

  await check('release 独有模型的能力字段按官方 modelRules 顺序叠加，默认档位取 values 末项', async () => {
    const models = await fetchZcodeModels(jwtOnly, fakeFetch)
    const byId = Object.fromEntries(models.map(model => [model.id, model]))
    assert.deepEqual(pick(byId['GLM-5.4']), ['GLM-5.4', 'GLM-5.4', 500_000, 128_000, true, ['low', 'high', 'max'], 'max'])
    assert.deepEqual(pick(byId['GLM-5-Turbo']), ['GLM-5-Turbo', 'GLM-5-Turbo', 200_000, 64_000, false, ['disabled', 'enabled'], 'enabled'])
    assert.deepEqual(pick(byId['GLM-5.2']), ['GLM-5.2', 'GLM-5.2', 1_000_000, 128_000, false, ['disabled', 'high', 'max'], 'max'])
  })

  await check('builtinModels 的条目保持上游逐模型下发的值，不被 release 覆盖', async () => {
    const models = await fetchZcodeModels(jwtOnly, fakeFetch)
    const byId = Object.fromEntries(models.map(model => [model.id, model]))
    assert.deepEqual(pick(byId['GLM-5.3']), ['GLM-5.3', 'GLM-5.3', 1_000_000, 128_000, false, ['low', 'high', 'max'], 'max'])
    assert.deepEqual(pick(byId['GLM-5.3-Flash']), ['GLM-5.3-Flash', 'GLM-5.3-Flash', 1_000_000, 128_000, true, ['low', 'high', 'max'], 'max'])
    assert.equal(models.filter(model => model.id.toLowerCase() === 'glm-5.3-flash').length, 1, 'release 与 builtinModels 里的同一模型只留一条')
  })

  await check('只并入这份凭据走得通的套餐：闲时与高速套餐的模型不进目录', async () => {
    let models = await fetchZcodeModels(codingOnly, fakeFetch)
    assert.deepEqual(models.map(model => model.id), ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'], '订阅凭据只有 coding-plan 的清单')
    assert.equal(models.some(model => /Fixture$/.test(model.id)), false)
    models = await fetchZcodeModels(jwtOnly, fakeFetch)
    assert.equal(models.some(model => /Fixture$/.test(model.id)), false)
  })

  await check('模型 id 大小写不同也按同一模型去重', async () => {
    releaseBody = JSON.stringify(buildRelease({ providerRules: baseProviderRules().map(rule => ({
      ...rule, config: { ...rule.config, builtinModelIds: rule.config.builtinModelIds.map(id => id.toLowerCase()) },
    })) }))
    try {
      const models = await fetchZcodeModels(jwtOnly, fakeFetch)
      assert.deepEqual(models.map(model => model.id), ['glm-5.4', 'GLM-5.3-Flash', 'glm-5.2', 'glm-5-turbo', 'GLM-5.3'])
    } finally {
      releaseBody = JSON.stringify(buildRelease())
    }
  })

  await check('官方把模型在某套餐禁用（builtinProviderModelRules enabled:false）时不再列出', async () => {
    releaseBody = JSON.stringify(buildRelease({ builtinProviderModelRules: [
      { providerId: 'account:zai-start-plan', modelId: 'GLM-5.4', config: { enabled: false } },
      { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5.4', config: { enabled: false } },
    ] }))
    try {
      let models = await fetchZcodeModels(jwtOnly, fakeFetch)
      assert.equal(models.some(model => model.id === 'GLM-5.4'), false)
      assert.deepEqual(models.map(model => model.id), ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo', 'GLM-5.3'])
      models = await fetchZcodeModels(codingOnly, fakeFetch)
      assert.equal(models.some(model => model.id === 'GLM-5.4'), true, '只在 start-plan 禁用，订阅清单不受影响')
    } finally {
      releaseBody = JSON.stringify(buildRelease())
    }
  })

  await check('release 里的坏正则与残缺规则只跳过该条，不让整个目录失败', async () => {
    releaseBody = JSON.stringify(buildRelease({ modelRules: [
      ...MODEL_RULES, { modelMatch: '(', config: { properties: { contextWindow: 1 } } }, null, { modelMatch: 42 },
    ], modelApiRules: [...MODEL_API_RULES, { modelMatch: '.*glm-5.*', apiTypeMatch: '(', config: { optionSpecs: { reasoningLevel: { values: ['bad'] } } } }] }))
    try {
      const models = await fetchZcodeModels(jwtOnly, fakeFetch)
      assert.deepEqual(pick(models.find(model => model.id === 'GLM-5.4')), ['GLM-5.4', 'GLM-5.4', 500_000, 128_000, true, ['low', 'high', 'max'], 'max'])
    } finally {
      releaseBody = JSON.stringify(buildRelease())
    }
  })

  await check('模型规则缺能力字段时给保守值，而不是 0 或编造', async () => {
    releaseBody = JSON.stringify(buildRelease({ modelRules: [], modelApiRules: [] }))
    try {
      const models = await fetchZcodeModels(jwtOnly, fakeFetch)
      assert.deepEqual(pick(models.find(model => model.id === 'GLM-5.4')), ['GLM-5.4', 'GLM-5.4', 200_000, 32_768, false, undefined, undefined])
    } finally {
      releaseBody = JSON.stringify(buildRelease())
    }
  })

  await check('没有 release 地址时不发第二个请求，目录与原先一致', async () => {
    const saved = configsBody
    configsBody = JSON.stringify(buildConfigs({ releaseUrl: null }))
    requests.length = 0
    try {
      assert.deepEqual((await fetchZcodeModels(jwtOnly, fakeFetch)).map(model => model.id), BUILTIN_ONLY)
      assert.deepEqual(requests.map(request => request.url.split('?')[0]), [CONFIGS_URL])
    } finally {
      configsBody = saved
    }
  })

  await check('release 拉取失败或内容损坏时退回 builtinModels，不抛错', async () => {
    for (const [body, status] of [['bad gateway', 502], ['{ not json', 200], ['{"config": "broken"}', 200], ['null', 200]]) {
      releaseBody = body
      releaseStatus = status
      try {
        assert.deepEqual((await fetchZcodeModels(jwtOnly, fakeFetch)).map(model => model.id), BUILTIN_ONLY, `release=${body} status=${status}`)
      } finally {
        releaseBody = JSON.stringify(buildRelease())
        releaseStatus = 200
      }
    }
  })

  await check('release 地址不是不带凭据的 http(s) URL 时忽略它', async () => {
    for (const releaseUrl of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'https://user:pass@cdn.example.invalid/x.json', 'not a url', 42]) {
      const saved = configsBody
      configsBody = JSON.stringify(buildConfigs({ releaseUrl }))
      requests.length = 0
      try {
        assert.deepEqual((await fetchZcodeModels(jwtOnly, fakeFetch)).map(model => model.id), BUILTIN_ONLY, `url=${releaseUrl}`)
        assert.deepEqual(requests.map(request => request.url.split('?')[0]), [CONFIGS_URL], `没有请求 ${releaseUrl}`)
      } finally {
        configsBody = saved
      }
    }
  })

  await check('builtinModels 缺失时目录只来自 release，两者都没有才算失败', async () => {
    const saved = configsBody
    configsBody = JSON.stringify(buildConfigs({ builtinModels: null }))
    try {
      assert.deepEqual((await fetchZcodeModels(jwtOnly, fakeFetch)).map(model => model.id), ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'])
      configsBody = JSON.stringify(buildConfigs({ builtinModels: null, releaseUrl: null }))
      assert.equal(await fetchZcodeModels(jwtOnly, fakeFetch), undefined)
    } finally {
      configsBody = saved
    }
  })

  await check('路由此前写死的两条通道清单都补上 glm-5.4', async () => {
    const channels = describeChannels(jwtOnly)
    assert.deepEqual(channels.find(info => info.channel === 'start-plan').models, ['glm-5.4', 'glm-5.3-flash', 'glm-5.2', 'glm-5-turbo'])
    assert.deepEqual(channels.find(info => info.channel === 'coding-plan').models, ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'])
    assert.equal(resolveChannelFor(jwtOnly, 'GLM-5.4'), 'start-plan')
    assert.equal(resolveChannelFor(codingOnly, 'GLM-5.4'), 'coding-plan', '订阅凭据走订阅通道，而不是缺 Authorization 的 start-plan')
  })
}

/** 挂载层（打包产物也走这条）：账号池里有一个 Start Plan 账号时，适配器给 DSH 的目录。 */
async function verifyMountedCatalog() {
  const creds = new Map([['ZCODE_ACCOUNT_FIXTURE', { value: JSON.stringify(jwtOnly) }]])
  const adapters = new Map()
  const services = {
    profileContext: { home: scratch },
    credentials: {
      resolve: async ref => creds.get(ref),
      describe: async () => undefined,
      set: async (ref, value) => { creds.set(ref, { value }) },
      unset: async ref => { creds.delete(ref) },
    },
    llm: {
      registerAdapter(providers, adapter) { for (const provider of providers) adapters.set(provider, adapter) },
      listProviders: () => [...adapters.keys()].map(id => ({ id })),
    },
    connection: { fetch: { register() {} } },
  }
  const ctx = {
    ...services,
    logger: { info() {}, warn() {}, error() {} },
    get: name => services[name],
    provide(name, service) { services[name] = service; this[name] = service },
    effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') dispose.push(cleanup) },
    inject(names, callback) { if (names.every(name => services[name] !== undefined)) callback(this) },
    emit() {},
  }
  fs.mkdirSync(path.join(scratch, 'channel-pack'))
  fs.writeFileSync(path.join(scratch, 'channel-pack/state.json'), JSON.stringify({
    accounts: [{
      id: 'zcode-fixture', provider: 'zcode', nickname: 'Fixture', credentialRef: 'ZCODE_ACCOUNT_FIXTURE',
      enabled: true, refreshable: false, createdAt: 1,
    }],
    disabledModels: {},
  }))
  await check('挂载后 zcode 目录列出 GLM-5.4，窗口 / 输出上限 / 视觉 / 档位与官方 release 一致', async () => {
    requests.length = 0
    const pack = await import(sourceMode ? '../vendor/channel-pack/src/index.ts' : '../vendor/channel-pack/pack.js')
    pack.apply(ctx, { disableOpencode: true })
    const adapter = adapters.get('zcode')
    assert.ok(adapter, 'zcode 适配器已注册')
    const models = await adapter.listModels('zcode')
    assert.deepEqual(models.map(model => model.id), ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo', 'GLM-5.3'])
    assert.deepEqual(models.find(model => model.id === 'GLM-5.4').inputModalities, ['text', 'image'])
    const resolved = await adapter.resolveModel('zcode', 'GLM-5.4')
    assert.equal(resolved.name, 'GLM-5.4')
    assert.equal(resolved.context?.contextWindow, 500_000)
    assert.equal(resolved.defaultMaxTokens, 128_000)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'], '档位必须声明，否则 DSH 不出现选择器')
    assert.equal(resolved.reasoning?.defaultEffort, 'max')
    assert.ok(requests.some(request => request.url === RELEASE_URL), '目录确实读了官方 release')
  })
}
