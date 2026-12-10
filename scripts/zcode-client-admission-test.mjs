/**
 * ZCode 上游的「客户端准入」（2026-11 下旬起；上游 issue #959 / #994 实测）。
 *
 * 上游对模型请求新增了三样准入材料，缺了就不把请求转给模型 —— 其中
 * 「旧版本号 + 旧身份块」的被拒形态是 **HTTP 200 + JSON 应答 `{"code":0}`**，一个 SSE 事件都没有。
 * 插件此前把它当成「秒回空 = 额度用尽」：文案把用户引向等额度 / 换账号，还给完全可用的账号
 * 打上当日限额标记。
 *
 *   1. 版本：`X-ZCode-App-Version` / `User-Agent` 用现行官方版本；渠道 / 平台 / 系统版本头照官方取值
 *   2. 身份块：`system[0]` 是现行官方 cliPrefix
 *   3. 会话头：`X-Session-Id` 会话内固定，`X-Request-Id` / `X-Query-Id` / `X-Zcode-Trace-Id`
 *      逐请求新 UUID；请求体带 `metadata.user_id`
 *
 *     node scripts/zcode-client-admission-test.mjs            # 打包产物：真实挂载后的适配器
 *     node scripts/zcode-client-admission-test.mjs --source   # TypeScript 源码（另含请求头 / 会话头的纯函数细节）
 *
 * 只用隔离凭据、临时状态目录和请求替身，不访问真实上游、不消耗任何账号的额度。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const PLAN_MESSAGES_URL = 'https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages'
const CODING_MESSAGES_URL = 'https://api.z.ai/api/anthropic/v1/messages'
/** 官方 4.x 的 cliPrefix（`resources/glm/zcode.cjs` 的 `sac`，35 字符）。 */
const OFFICIAL_PREFIX = 'You are ZCode, an interactive agent'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** 宿主 harness 会自动重试的错误类别；「准入被拒」是确定性的，绝不能落在其中。 */
const RETRYABLE_CODES = ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']
/** 上游拒绝旧客户端时的静默应答（issue #959 / #994 抓到的形状；logid 是编的）。 */
const SILENT_ACK = JSON.stringify({ code: 0, msg: '', logid: '20261126153340123456789ABCDEF' })

const sse = events => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
/** 一条正常的 Anthropic 流式回答（一个 text 块）。 */
const answerSse = text => sse([
  { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'GLM-5.4', content: [], usage: { input_tokens: 11, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
])
const sseResponse = body => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
const ackResponse = () => new Response(SILENT_ACK, { status: 200, headers: { 'content-type': 'application/json' } })
const turn = (role, text) => ({ role, content: [{ type: 'text', text }] })

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-zcode-admission-'))
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceMode = process.argv.includes('--source')
const ts = sourceMode ? (await import('typescript')).default : undefined
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
// 共享桩的 LlmError 参数顺序是反的（code 在前）。适配器靠 `instanceof LlmError` + `error.code`
// 分类，顺序错了「秒回空」那条分支就走不到，故换成与宿主一致的 (message, code, options)。
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) { super(message, options); this.code = code; this.status = options?.status }
}
`)}`
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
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

// 请求替身：模型端点按 `reply` 应答，其余上游调用（挂载时的额度、签到、目录等）一律按故障处理。
let reply = () => sseResponse(answerSse('OK'))
const requests = []
const fakeFetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
  const method = init?.method ?? 'GET'
  const headers = {}
  for (const [name, value] of Object.entries(init?.headers ?? {})) headers[name.toLowerCase()] = String(value)
  if (method === 'POST' && [PLAN_MESSAGES_URL, CODING_MESSAGES_URL].includes(url.href)) {
    const request = { url: url.href, headers, body: JSON.parse(String(init?.body)) }
    requests.push(request)
    return reply(request)
  }
  return new Response('offline', { status: 500 })
}
const savedFetch = globalThis.fetch
globalThis.fetch = fakeFetch
const dispose = []
const logs = []
let checks = 0
async function check(name, run) { await run(); checks++; console.log(`ok  ${name}`) }

try {
  if (sourceMode) await verifySourceDetails()
  await verifyMountedAdmission()
} finally {
  for (const cleanup of dispose.reverse()) await cleanup()
  globalThis.fetch = savedFetch
  hooks.deregister()
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`zcode-client-admission: ${checks} 项通过（${sourceMode ? '源码' : '打包产物'}）`)

/** 源码层：直接调纯函数，覆盖挂载路径到不了的边界。 */
async function verifySourceDetails() {
  const identity = await import('../vendor/channel-pack/src/zcode-identity.ts')
  const { ZCODE_APP_VERSION_FALLBACK } = await import('../vendor/channel-pack/src/zcode.ts')
  const { buildZcodeHeaders } = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const session = await import('../vendor/channel-pack/src/zcode-session.ts')
  const { isZcodeSilentAck, zcodeClientRejectedMessage } = await import('../vendor/channel-pack/src/zcode-adapter.ts')

  await check('身份块：首块换成现行官方 cliPrefix（35 字符），stable 三段与「只在最后一块打断点」不变', async () => {
    assert.equal(identity.OFFICIAL_CLI_PREFIX, OFFICIAL_PREFIX)
    assert.equal(identity.OFFICIAL_CLI_PREFIX.length, 35)
    const stable = identity.OFFICIAL_STABLE_SECTIONS.join('\n\n')
    assert.equal(stable.length, 2856, 'stable 段不动')
    assert.ok(stable.startsWith('\nYou are an interactive ZCode agent'), 'stable 段不动')
    assert.equal(identity.OFFICIAL_IDENTITY_CHARS, OFFICIAL_PREFIX.length + 2 + stable.length)
    const blocks = identity.buildZcodeSystemBlocks('DSH 的调用方 system', { cwd: process.cwd(), provider: 'zcode', model: 'GLM-5.4' })
    assert.deepEqual(blocks.map(block => block.text), [OFFICIAL_PREFIX, stable, blocks[2].text, 'DSH 的调用方 system'])
    assert.ok(blocks[2].text.startsWith('# Environment\n'), '环境段不动')
    assert.deepEqual(blocks.filter(block => block.cache_control !== undefined), [blocks[3]], '断点仍只打在最后一块')
    assert.equal(blocks.some(block => block.text.includes('coding agent')), false, '旧前缀不得残留')
  })

  await check('请求头：凭据里存的 app_version 不再参与，版本 / 渠道 / 平台取现行官方形态', async () => {
    assert.equal(ZCODE_APP_VERSION_FALLBACK, '4.1.2')
    const headers = buildZcodeHeaders({ device_mid: 'fixture-device-mid-a', app_version: '3.14.3' }, { authorization: 'Bearer fixture' })
    assert.equal(headers['X-ZCode-App-Version'], '4.1.2', '老账号凭据里的版本号只是登录时的快照')
    assert.equal(headers['User-Agent'], 'ZCode/4.1.2')
    assert.equal(headers['X-Release-Channel'], 'production')
    assert.equal(headers['X-Platform'], `${process.platform}-${process.arch}`)
    assert.equal(headers['X-Os-Version'], os.release())
    assert.equal(headers['X-Title'], 'Z Code@electron')
    assert.equal(headers['X-ZCode-Agent'], 'glm')
    assert.equal(headers['X-Api-Key'], undefined, '官方请求不带 X-Api-Key')
    // 原有的硬需求照旧
    assert.equal(headers['X-Device-Mid'], 'fixture-device-mid-a')
    assert.equal(headers.Authorization, 'Bearer fixture')
    assert.equal(headers['anthropic-version'], '2023-06-01')
    assert.equal(headers['Content-Type'], 'application/json')
  })

  await check('会话号：UUID 形态，按「device_mid + 首条 user 文本」稳定派生', async () => {
    const first = session.zcodeSessionId('device-a', '帮我看看这个仓库')
    assert.match(first, UUID)
    assert.equal(session.zcodeSessionId('device-a', '帮我看看这个仓库'), first, '同一会话每次请求都一样')
    assert.notEqual(session.zcodeSessionId('device-a', '另一个问题'), first, '首条消息不同 ⇒ 另一个会话')
    assert.notEqual(session.zcodeSessionId('device-b', '帮我看看这个仓库'), first, '账号（device_mid）不同 ⇒ 另一个会话')
  })

  await check('会话种子：取首条 user 消息的文本（跳过开头的 assistant），图片不参与', async () => {
    const seed = session.firstUserText
    assert.equal(seed([{ role: 'user', content: '纯文本' }]), '纯文本')
    assert.equal(seed([
      { role: 'assistant', content: [{ type: 'text', text: '上文的回答' }] },
      { role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '…' } },
        { type: 'text', text: '第一段' },
        { type: 'text', text: '第二段' },
      ] },
      { role: 'user', content: '后来的消息' },
    ]), '第一段\n第二段')
    assert.equal(seed([{ role: 'user', content: [] }]), '')
    assert.equal(seed([]), '')
  })

  await check('归因头：会话号固定、三个逐请求 id 每次都是新 UUID；metadata.user_id 是官方那份 JSON', async () => {
    const first = session.buildZcodeAttributionHeaders('session-fixture')
    const second = session.buildZcodeAttributionHeaders('session-fixture')
    assert.deepEqual(Object.keys(first).sort(), ['X-Query-Id', 'X-Request-Id', 'X-Session-Id', 'X-Zcode-Session-Type', 'X-Zcode-Trace-Id'])
    assert.equal(first['X-Session-Id'], 'session-fixture')
    assert.equal(first['X-Zcode-Session-Type'], 'main')
    for (const name of ['X-Request-Id', 'X-Query-Id', 'X-Zcode-Trace-Id']) {
      assert.match(first[name], UUID, name)
      assert.notEqual(second[name], first[name], `${name} 逐请求更新`)
    }
    assert.equal(new Set([first['X-Request-Id'], first['X-Query-Id'], first['X-Zcode-Trace-Id']]).size, 3)
    const metadata = session.zcodeRequestMetadata('device-a', 'session-fixture')
    assert.deepEqual(Object.keys(metadata), ['user_id'])
    assert.deepEqual(JSON.parse(metadata.user_id), { device_id: 'device-a', account_uuid: '', session_id: 'session-fixture' })
  })

  await check('静默 ack 判定：只认 JSON 对象 code=0；SSE 文本与其它 JSON 一律不认', async () => {
    assert.equal(isZcodeSilentAck(SILENT_ACK), true)
    assert.equal(isZcodeSilentAck('  {"code":0}  '), true)
    for (const text of [
      '', '   ', 'null', '[]', '0', '{ not json',
      '{"code":1005,"msg":"exceed quota limit"}', '{"code":3012,"msg":"unusual activity"}', '{"code":"0"}',
      '{"type":"message","id":"msg_1","content":[]}',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]) {
      assert.equal(isZcodeSilentAck(text), false, JSON.stringify(text))
    }
  })

  await check('文案：如实说「上游没有把请求转给模型」，不再引导等额度 / 换账号', async () => {
    const message = zcodeClientRejectedMessage('GLM-5.4')
    assert.match(message, /没有把请求转给模型 "GLM-5\.4"/)
    assert.match(message, /准入/)
    assert.doesNotMatch(message, /额度已用尽|等待免费额度重置|添加账号/)
  })
}

/** 挂载层（打包产物也走这条）：账号池里两个账号，按真实适配器发请求。 */
async function verifyMountedAdmission() {
  const DEVICE_A = 'fixture-device-mid-a'
  const DEVICE_B = 'fixture-device-mid-b'
  const creds = new Map([
    // A 同时有积分与订阅两份凭据（换腿用例要用），并存着登录时抄下的旧版本号。
    ['ZCODE_ACCOUNT_A', { value: JSON.stringify({
      zcode_jwt: 'fixture-jwt-a', coding_plan_key_zai: 'fixture-coding-key', device_mid: DEVICE_A, app_version: '3.14.3',
    }) }],
    // B 是没有 app_version 字段的老凭据。
    ['ZCODE_ACCOUNT_B', { value: JSON.stringify({ zcode_jwt: 'fixture-jwt-b', device_mid: DEVICE_B }) }],
  ])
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
    logger: {
      info: (...args) => logs.push(args.map(String).join(' ')),
      warn: (...args) => logs.push(args.map(String).join(' ')),
      error: (...args) => logs.push(args.map(String).join(' ')),
    },
    get: name => services[name],
    provide(name, service) { services[name] = service; this[name] = service },
    effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') dispose.push(cleanup) },
    inject(names, callback) { if (names.every(name => services[name] !== undefined)) callback(this) },
    emit() {},
  }
  const statePath = path.join(scratch, 'channel-pack', 'state.json')
  fs.mkdirSync(path.join(scratch, 'channel-pack'))
  fs.writeFileSync(statePath, JSON.stringify({
    accounts: [
      { id: 'zcode-fixture-a', provider: 'zcode', nickname: 'A', credentialRef: 'ZCODE_ACCOUNT_A', enabled: true, refreshable: false, createdAt: 1 },
      { id: 'zcode-fixture-b', provider: 'zcode', nickname: 'B', credentialRef: 'ZCODE_ACCOUNT_B', enabled: true, refreshable: false, createdAt: 2 },
    ],
    disabledModels: {},
  }))
  const pack = await import(sourceMode ? '../vendor/channel-pack/src/index.ts' : '../vendor/channel-pack/pack.js')
  pack.apply(ctx, { disableOpencode: true })
  assert.ok(adapters.has('zcode'), 'zcode 适配器已注册')

  /** 账号 × 模型的限额标记投影（其它字段的后台改写不影响断言）。 */
  const rateLimits = () => JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts.map(entry => [entry.id, entry.modelRateLimits ?? {}])
  const userId = request => JSON.parse(request.body.metadata.user_id)
  /** 跑一轮对话：收集 chunk；抛错时把错误作为 `failure` 带回，不中断测试。 */
  const runTurn = async messages => {
    const chunks = []
    let failure
    try {
      for await (const chunk of adapters.get('zcode').stream({ model: 'GLM-5.4', messages, system: 'DSH 的调用方 system' })) chunks.push(chunk)
    } catch (error) { failure = error }
    return { chunks, failure, text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('') }
  }

  let firstSession

  await check('正常出流：请求带现行版本头、会话头与 metadata，system 首块是现行官方前缀', async () => {
    reply = () => sseResponse(answerSse('OK'))
    const { text, chunks, failure } = await runTurn([turn('user', '你好，帮我看看这个仓库')])
    assert.equal(failure, undefined, `不应失败：${failure?.message}`)
    assert.equal(text, 'OK')
    assert.ok(chunks.some(chunk => chunk.type === 'block-end'), 'SSE 响应体不被截走，照常收到收尾块')
    const request = requests.at(-1)
    assert.equal(request.url, PLAN_MESSAGES_URL)
    const { headers, body } = request
    assert.equal(headers['x-zcode-app-version'], '4.1.2', '凭据里存的 app_version=3.14.3 只是登录时的快照，不进请求头')
    assert.equal(headers['user-agent'], 'ZCode/4.1.2')
    assert.equal(headers['x-release-channel'], 'production')
    assert.equal(headers['x-platform'], `${process.platform}-${process.arch}`)
    assert.equal(headers['x-os-version'], os.release())
    assert.equal(headers['x-title'], 'Z Code@electron')
    assert.equal(headers['x-zcode-agent'], 'glm')
    assert.equal(headers['x-device-mid'], DEVICE_A)
    assert.equal(headers['x-api-key'], undefined, '官方请求不带 X-Api-Key')
    assert.equal(headers['x-zcode-session-type'], 'main')
    assert.match(headers['x-session-id'], UUID)
    for (const name of ['x-request-id', 'x-query-id', 'x-zcode-trace-id']) assert.match(headers[name], UUID, name)
    assert.equal(body.system.length, 4, '前缀 / stable / 环境段 / 调用方 system')
    assert.equal(body.system[0].text, OFFICIAL_PREFIX, '首块逐字等于官方 cliPrefix')
    assert.ok(body.system[1].text.startsWith('\nYou are an interactive ZCode agent'), 'stable 段照旧')
    assert.equal(body.system.at(-1).text, 'DSH 的调用方 system', '调用方 system 仍追加在最后')
    assert.deepEqual(userId(request), { device_id: DEVICE_A, account_uuid: '', session_id: headers['x-session-id'] })
    firstSession = headers['x-session-id']
  })

  await check('会话头：同一会话多轮 x-session-id 不变，三个逐请求 id 每次更新', async () => {
    const first = requests.at(-1)
    const { failure } = await runTurn([
      turn('user', '你好，帮我看看这个仓库'), turn('assistant', 'OK'), turn('user', '再看看那个文件'),
    ])
    assert.equal(failure, undefined, `不应失败：${failure?.message}`)
    const second = requests.at(-1)
    assert.equal(second.headers['x-session-id'], first.headers['x-session-id'], '多轮对话是同一个会话')
    assert.deepEqual(userId(second), userId(first))
    for (const name of ['x-request-id', 'x-query-id', 'x-zcode-trace-id']) {
      assert.notEqual(second.headers[name], first.headers[name], `${name} 逐请求更新`)
      assert.match(second.headers[name], UUID)
    }
    // 首条 user 消息前面照旧插着日期块（它每天变，所以不能当会话种子）。
    assert.ok(second.body.messages[0].content[0].text.startsWith('<system-reminder>'), '日期块照发')
  })

  await check('200 + JSON {"code":0}：如实报「上游没有把请求转给模型」—— 不切号、不打限额、不重试', async () => {
    reply = () => ackResponse()
    const limitsBefore = rateLimits()
    const sent = requests.length
    logs.length = 0
    const { chunks, failure } = await runTurn([turn('user', '换个话题再问一次')])
    assert.ok(failure instanceof Error, '必须显式失败，不能静默结束')
    assert.equal(chunks.length, 0)
    assert.equal(failure.code, 'PERMISSION')
    assert.equal(RETRYABLE_CODES.includes(failure.code), false, '确定性错误，不能让 harness 白重试')
    assert.equal(failure.status, 200)
    assert.match(failure.message, /没有把请求转给模型 "GLM-5\.4"/)
    assert.doesNotMatch(failure.message, /额度已用尽|等待免费额度重置|添加账号/)
    assert.equal(requests.length - sent, 1, '另一个账号可用也不切号：同一客户端形态换谁的账号都一样')
    assert.deepEqual(rateLimits(), limitsBefore, '不给账号打限额标记')
    assert.equal(logs.some(line => line.includes('已记录限流')), false)
    assert.equal(logs.some(line => line.includes('前置耗时')), false, '不计为一次成功请求')
    assert.notEqual(requests.at(-1).headers['x-session-id'], firstSession, '首条消息不同 ⇒ 另一个会话')
  })

  await check('换腿（coding-plan）拿到同样的 JSON 应答：同样按准入拒绝处理', async () => {
    reply = request => request.url === PLAN_MESSAGES_URL
      ? new Response('{"code":1113,"msg":"exceed quota limit, concurrency limit 3009"}', { status: 429, headers: { 'content-type': 'application/json' } })
      : ackResponse()
    const limitsBefore = rateLimits()
    const sent = requests.length
    const { failure } = await runTurn([turn('user', '换腿那个用例')])
    assert.equal(requests.slice(sent).map(request => request.url).join(' '), `${PLAN_MESSAGES_URL} ${CODING_MESSAGES_URL}`, '积分腿 429 后换订阅腿')
    assert.equal(requests.at(-1).headers['x-zcode-app-version'], '4.1.2', '订阅腿同样带现行版本头')
    assert.match(requests.at(-1).headers['x-session-id'], UUID, '订阅腿同样带会话头')
    assert.equal(failure?.code, 'PERMISSION', failure?.message)
    assert.match(failure.message, /没有把请求转给模型/)
    assert.deepEqual(rateLimits(), limitsBefore, '不给账号打限额标记')
  })

  await check('200 + JSON {"code":0} 被分片传输（JSON 跨两块）：同样识别', async () => {
    const encoder = new TextEncoder()
    reply = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(SILENT_ACK.slice(0, 19)))
        controller.enqueue(encoder.encode(SILENT_ACK.slice(19)))
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const limitsBefore = rateLimits()
    const sent = requests.length
    const { failure } = await runTurn([turn('user', '分片的静默应答')])
    assert.equal(failure?.code, 'PERMISSION', failure?.message)
    assert.equal(requests.length - sent, 1)
    assert.deepEqual(rateLimits(), limitsBefore, '不给账号打限额标记')
  })

  await check('200 + application/json 的分片排队应答：仍是排队错误并重试成功，不被吞成「秒回空」', async () => {
    // 排队错误由 checkQueuedResponse 在**读流时**抛出；预览不得把它吞掉（吞掉 = 空流 = 被当成额度用尽）。
    const queued = JSON.stringify({ error: { code: 'model_queued', retryAfterSeconds: 0 } })
    const encoder = new TextEncoder()
    let first = true
    reply = () => {
      if (!first) return sseResponse(answerSse('OK'))
      first = false
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(queued.slice(0, 8)))
          controller.enqueue(encoder.encode(queued.slice(8)))
          controller.close()
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const limitsBefore = rateLimits()
    const sent = requests.length
    const { text, failure } = await runTurn([turn('user', '排队应答的用例')])
    assert.equal(failure, undefined, `排队后应重试成功，而不是报 ${failure?.code}：${failure?.message}`)
    assert.equal(text, 'OK')
    assert.deepEqual(requests.slice(sent).map(request => request.url), [PLAN_MESSAGES_URL, PLAN_MESSAGES_URL], '排队一次、重发一次')
    assert.deepEqual(rateLimits(), limitsBefore, '排队不是额度用尽：不给账号打限额标记')
  })

  await check('错标 SSE（Content-Type 是 application/json、正文却是 SSE）：不预读整段正文，首帧照常先到', async () => {
    const head = sse([
      { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'GLM-5.4', content: [], usage: { input_tokens: 11, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '首帧先到' } },
    ])
    const tail = sse([
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ])
    const encoder = new TextEncoder()
    let release
    const gate = new Promise(resolve => { release = resolve })
    let tailSent = false
    const body = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(head)) },
      async pull(controller) {
        await gate
        tailSent = true
        controller.enqueue(encoder.encode(tail))
        controller.close()
      },
    })
    reply = () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    const iterator = adapters.get('zcode').stream({
      model: 'GLM-5.4', messages: [turn('user', '错标 SSE 的用例')], system: 'DSH 的调用方 system',
    })
    let timer
    const nextWithin = () => Promise.race([
      iterator.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('首帧迟迟不到：正文被读完才放行')), 5_000)
      }),
    ])
    const chunks = []
    try {
      for (;;) {
        const { value, done } = await nextWithin()
        if (done) break
        chunks.push(value)
        if (value.type === 'text-delta') break
      }
      assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, '首帧先到')
      assert.equal(tailSent, false, '后半段还没发出，首帧就必须已经送到')
    } finally {
      clearTimeout(timer)
      release()
    }
    for await (const chunk of iterator) chunks.push(chunk)
    assert.ok(chunks.some(chunk => chunk.type === 'block-end'), '后半段照常收到，收尾块不缺')
    assert.equal(tailSent, true)
  })

  await check('200 + 空 SSE 流（0 帧）：仍按「秒回空 = 无权益」处理 —— 换号并标记，最后如实报额度', async () => {
    reply = () => sseResponse('')
    const sent = requests.length
    const { chunks, failure } = await runTurn([turn('user', '第三个话题')])
    const sentRequests = requests.slice(sent)
    assert.deepEqual(sentRequests.map(request => request.url), [PLAN_MESSAGES_URL, PLAN_MESSAGES_URL], '两个账号各发一次')
    assert.deepEqual(userId(sentRequests[0]), { device_id: DEVICE_A, account_uuid: '', session_id: sentRequests[0].headers['x-session-id'] })
    assert.deepEqual(userId(sentRequests[1]), { device_id: DEVICE_B, account_uuid: '', session_id: sentRequests[1].headers['x-session-id'] })
    assert.notEqual(sentRequests[0].headers['x-session-id'], sentRequests[1].headers['x-session-id'], '切号后 device_mid 变了，会话号跟着变')
    assert.equal(chunks.length, 0)
    assert.equal(failure?.code, 'QUOTA_EXCEEDED')
    assert.match(failure.message, /额度已用尽或没有可用权益/)
    const limits = rateLimits()
    for (const [id, marks] of limits) assert.ok(Number.isFinite(marks['GLM-5.4']), `${id} 应被标记：${JSON.stringify(limits)}`)
  })
}
