// Tencent CodeBuddy / WorkBuddy International chat adapter, entirely offline: the
// gateway is an injected fetch stand-in, so every request and failure below is a
// recorded upstream shape rather than a live call. No token value is printed.
//
//     node scripts/buddy-adapter-test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chatSse, fakeContext, fakePool, jsonResponse, load, runChecks } from './lib/buddy-test-kit.mjs'

const adapterModule = await load('buddy-adapter')
const { BuddyAdapter, registerBuddyLlm, neutraliseGatewayFingerprint, neutraliseSystemMessages, policyBlockResetAtMs } = adapterModule
const { CODEBUDDY, WORKBUDDY, resolveUserAgent, productById } = await load('buddy-product')

const MODEL = 'deepseek-v4-flash'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const FINGERPRINT_FIRST = 'Tokens prefixed with @ are paths the user explicitly referenced'
const FINGERPRINT_SECOND = 'Relative paths resolve from the workspace root; absolute paths identify files or directories on the host.'
const JOINED = `${FINGERPRINT_FIRST} ${FINGERPRINT_SECOND}`
const SPLIT = `${FINGERPRINT_FIRST}.\n${FINGERPRINT_SECOND}`
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-buddy-adapter-'))

const sse = (...frames) => chatSse(...frames)
const delta = content => ({ choices: [{ delta: { content } }] })
const reasoning = text => ({ choices: [{ delta: { reasoning_content: text } }] })
const finished = reason => ({ choices: [{ delta: {}, finish_reason: reason }] })
const textAnswer = text => sse(delta(text), finished('stop'))
const authorization = call => call.headers.get('authorization')
const collect = async iterable => {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}
const ask = (overrides = {}) => ({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...overrides })
const isCode = code => error => error?.code === code
async function withEnv(name, value, run) {
  const saved = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return await run()
  } finally {
    if (saved === undefined) delete process.env[name]
    else process.env[name] = saved
  }
}
/**
 * An adapter wired to a recording gateway. `tokens` are handed out in order by
 * `resolveCredential`, moving one step on every `refresh()`, so a test can see
 * which account each request used.
 */
function harness({ product = CODEBUDDY, tokens = ['tok-a'], accounts, respond, resolveCredential, diagnostics, fetchRemoteModels, pool } = {}) {
  const state = { sent: [], warns: [], refreshes: 0, cursor: 0 }
  const accountPool = pool ?? (accounts === undefined ? undefined : fakePool(accounts))
  const adapter = new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    resolveCredential: resolveCredential ?? (async () => {
      const token = tokens[Math.min(state.cursor, tokens.length - 1)]
      return token === undefined ? undefined : { access_token: token, refresh_token: `refresh-${token}`, domain: '' }
    }),
    refresh: async () => { state.refreshes += 1; state.cursor += 1 },
    fetchImpl: async (url, init) => {
      const call = { url, init, headers: new Headers(init.headers), body: JSON.parse(init.body) }
      state.sent.push(call)
      return respond ? respond(call, state.sent.length) : textAnswer('ok')
    },
    logger: { warn: message => state.warns.push(message) },
    accountPool,
    product,
    diagnostics,
    fetchRemoteModels,
  })
  return { adapter, state, accountPool }
}
const account = (id, token = `tok-${id}`, extra = {}) => ({ id: `buddy-${id}`, provider: 'buddy', credentialRef: `BUDDY_ACCOUNT_${id.toUpperCase()}`, accessToken: token, enabled: true, refreshable: true, ...extra })

await runChecks('buddy-adapter', [
  ['the CodeBuddy system fingerprint is neutralised without changing meaning', () => {
    assert.equal(neutraliseGatewayFingerprint(JOINED), SPLIT)
    assert.equal(neutraliseGatewayFingerprint(`${FINGERPRINT_SECOND} ${FINGERPRINT_FIRST}`), `${FINGERPRINT_SECOND} ${FINGERPRINT_FIRST}`)
    const user = { role: 'user', content: JOINED }
    const system = { role: 'system', content: `Rules. ${JOINED} More.` }
    const messages = [system, user]
    assert.equal(neutraliseSystemMessages(messages), messages)
    assert.equal(system.content, `Rules. ${SPLIT} More.`)
    assert.equal(user.content, JOINED)
  }],
  ['a safety block cools the account for 30 minutes on that model', () => {
    const now = Date.now()
    assert.equal(policyBlockResetAtMs(now), now + 30 * MINUTE)
  }],
  ['a CodeBuddy request carries the product identity and avoids the 11128 fingerprint', async () => {
    const { adapter, state } = harness()
    const chunks = await collect(adapter.stream(ask({
      system: 'You are DSH.',
      messages: [{ role: 'system', content: `Rules. ${JOINED} More rules.` }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
      temperature: 0.2,
      stop: ['\n\n'],
      maxTokens: 4096,
      reasoningEffort: 'low',
    })))
    assert.equal(state.sent.length, 1)
    const call = state.sent[0]
    assert.equal(call.url, `${CODEBUDDY.endpoint}/v2/chat/completions`)
    assert.equal(call.init.method, 'POST')
    assert.equal(authorization(call), 'Bearer tok-a')
    assert.equal(call.headers.get('accept'), 'text/event-stream')
    assert.equal(call.headers.get('content-type'), 'application/json')
    assert.equal(call.headers.get('x-domain'), CODEBUDDY.apiDomain)
    assert.equal(call.headers.get('x-product-code'), 'codebuddy')
    assert.equal(call.headers.get('x-agent-purpose'), 'conversation')
    for (const name of ['x-ide-name', 'x-ide-type', 'x-product']) assert.equal(call.headers.get(name), CODEBUDDY.attributionName, name)
    assert.equal(call.headers.get('x-ide-version'), CODEBUDDY.clientVersion)
    assert.equal(call.headers.get('user-agent'), CODEBUDDY.userAgent)
    assert.equal(call.headers.get('x-conversation-id'), null, 'conversation headers are WorkBuddy only')
    const body = call.body
    assert.equal(body.model, MODEL)
    assert.equal(body.stream, true)
    assert.match(body.prompt_cache_key, /^[0-9a-f]{32}$/, 'a prefix-cache session key')
    assert.deepEqual(body.tools, [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } } }])
    assert.equal(body.temperature, 0.2)
    assert.deepEqual(body.stop, ['\n\n'])
    assert.equal(body.max_tokens, 4096, 'an explicit output limit wins')
    assert.deepEqual(body.thinking, { type: 'enabled' }, 'DeepSeek models are asked to think')
    assert.equal(body.reasoning_effort, 'low', 'an effort the model supports is passed through')
    assert.deepEqual(body.messages, [
      { role: 'system', content: 'You are DSH.' },
      { role: 'system', content: `Rules. ${SPLIT} More rules.` },
      { role: 'user', content: 'hi' },
    ], 'the caller system goes first; the CodeBuddy fingerprint is split; the user turn is untouched')
    assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end', 'finish'])
    assert.equal(chunks[1].text, 'ok')
    assert.deepEqual(chunks[2].block, { type: 'text', text: 'ok' })
    assert.deepEqual(chunks[3].reason, { kind: 'stop' })
    await collect(adapter.stream(ask()))
    assert.equal(state.sent[1].body.prompt_cache_key, body.prompt_cache_key, 'one adapter reuses its session key')
  }],
  ['a WorkBuddy request uses its own endpoint, identity and per-model client shape', async () => {
    const { adapter, state } = harness({ product: WORKBUDDY })
    await collect(adapter.stream(ask({ model: 'gpt-5.5', messages: [{ role: 'user', content: 'hi' }] })))
    await collect(adapter.stream(ask({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })))
    for (const call of state.sent) {
      assert.equal(call.url, `${WORKBUDDY.endpoint}/v2/chat/completions`)
      assert.equal(call.headers.get('x-product-code'), 'workbuddy')
      assert.equal(call.headers.get('x-domain'), WORKBUDDY.apiDomain)
      assert.equal(call.headers.get('x-ide-version'), WORKBUDDY.clientVersion)
      for (const name of ['x-ide-name', 'x-ide-type', 'x-product']) assert.equal(call.headers.get(name), WORKBUDDY.attributionName, name)
      assert.match(call.headers.get('x-conversation-id') ?? '', /^[0-9a-f]{32}$/)
      assert.match(call.headers.get('x-conversation-message-id') ?? '', /^[0-9a-f-]{36}$/)
      assert.match(call.headers.get('x-conversation-request-id') ?? '', /^[0-9a-f-]{36}$/)
      assert.equal(call.body.messages[0].role, 'system', 'the first message is a system prompt')
    }
    assert.equal(state.sent[0].headers.get('user-agent'), WORKBUDDY.userAgent, 'GPT line: the international client')
    assert.notEqual(state.sent[1].headers.get('user-agent'), WORKBUDDY.userAgent, 'GLM line: the mainland client')
    assert.match(state.sent[1].headers.get('user-agent'), /^WorkBuddy\//)
    assert.equal(state.sent[0].body.messages[0].content, 'You are a helpful assistant.', 'a system prompt is added when the caller sends none')
    assert.equal('thinking' in state.sent[0].body, false, 'the thinking switch is DeepSeek only')
    assert.equal(resolveUserAgent(WORKBUDDY, 'kimi-k2.8-preview'), resolveUserAgent(WORKBUDDY, 'glm-5.3'), 'all mainland families share one client shape')
    assert.equal(resolveUserAgent(CODEBUDDY, 'gpt-5.5'), CODEBUDDY.userAgent, 'CodeBuddy has one client shape')
    assert.deepEqual([productById('buddy'), productById('workbuddy'), productById('cline')], [CODEBUDDY, WORKBUDDY, undefined])
  }],
  ['tool calls and their results survive the wire format', async () => {
    const { adapter, state } = harness()
    await collect(adapter.stream(ask({
      tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'open a.txt' },
        { role: 'assistant', content: [
          { type: 'reasoning', text: 'need the file' },
          { type: 'text', text: '' },
          { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ] },
        { role: 'tool', toolCallId: 'call-1', content: 'contents' },
        { role: 'tool', toolCallId: 'call-orphan', content: 'dropped: no matching call' },
        { role: 'user', content: 'thanks' },
      ],
    })))
    assert.deepEqual(state.sent[0].body.messages, [
      { role: 'user', content: 'open a.txt' },
      { role: 'assistant', content: null, reasoning_content: 'need the file', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'call-1', content: 'contents' },
      { role: 'user', content: 'thanks' },
    ])
  }],
  ['the output limit defaults to the remote value for that model', async () => {
    const remote = [{ id: MODEL, name: 'DeepSeek V4 Flash', contextWindow: 131072, maxOutputTokens: 32000, supportsImages: true }]
    const { adapter, state } = harness({ fetchRemoteModels: async () => remote })
    await collect(adapter.stream(ask()))
    assert.equal(state.sent[0].body.max_tokens, 32000, 'remote maxOutputTokens, not the gateway default')
    assert.equal(state.sent[0].body.reasoning_effort, 'high', 'the model default effort when the caller gives none')
    await collect(adapter.stream(ask({ reasoningEffort: 'ultra' })))
    assert.equal(state.sent[1].body.reasoning_effort, 'high', 'an effort the model does not support falls back to its default')
    assert.equal(state.refreshes, 0)
  }],
  ['streamed text, reasoning, a tool call and usage reach the caller as host chunks', async () => {
    const { adapter } = harness({ respond: () => sse(
      reasoning('think '),
      reasoning('more'),
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-9', function: { name: 'read_file', arguments: '{"path":"a' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '.txt"}' } }] } }] },
      { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_cache_hit_tokens: 80 } },
      finished('tool_calls'),
    ) })
    const chunks = await collect(adapter.stream(ask({ tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }] })))
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text), ['think ', 'more'])
    const call = chunks.find(chunk => chunk.block?.type === 'tool-call')
    assert.equal(call.block.name, 'read_file')
    assert.equal(call.block.id, 'call-9')
    assert.deepEqual(JSON.parse(call.block.arguments), { path: 'a.txt' }, 'argument deltas are joined into one call')
    assert.equal(chunks.some(chunk => chunk.type === 'usage'), true, 'usage is forwarded')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
    const kinds = chunks.map(chunk => chunk.type)
    for (const kind of ['block-start', 'block-end']) assert.equal(kinds.includes(kind), true, kind)
  }],
  ['a truncated answer reports the output limit', async () => {
    const { adapter } = harness({ respond: () => sse(delta('cut off'), finished('length')) })
    const chunks = await collect(adapter.stream(ask()))
    assert.deepEqual(chunks.at(-1).reason, { kind: 'max-tokens' })
  }],
  ['an answer with no content is an error, not a silent success', async () => {
    const { adapter } = harness({ respond: () => sse(finished('stop')) })
    const chunks = await collect(adapter.stream(ask()))
    const reason = chunks.at(-1).reason
    assert.equal(reason.kind, 'error')
    assert.equal(reason.failure.code, 'EMPTY_RESPONSE')
  }],
  ['errors raised inside the stream are reported without switching accounts', async () => {
    const busy = harness({ accounts: [account('a'), account('b')], respond: () => sse({ error: { message: 'upstream exploded' } }) })
    await assert.rejects(collect(busy.adapter.stream(ask())), error => isCode('SERVER')(error) && /upstream exploded/.test(error.message))
    assert.equal(busy.state.sent.length, 1)
    const illegal = harness({ accounts: [account('a'), account('b')], respond: () => sse({ code: 11128, msg: 'Illegal API invocation from an unapproved channel', displayMsg: { zh: '请求被拦截，请重新发送' } }) })
    await assert.rejects(collect(illegal.adapter.stream(ask())), error => isCode('INVALID_REQUEST')(error) && /请求被拦截/.test(error.message))
    assert.equal(illegal.accountPool.marks.length, 0, 'a channel check is not an account problem')
    assert.equal(illegal.state.sent.length, 1)
    const blocked = harness({ accounts: [account('a'), account('b')], respond: () => sse({ code: 11140, msg: 'request illegal: safety review' }) })
    await assert.rejects(collect(blocked.adapter.stream(ask())), isCode('PERMISSION_DENIED'))
    assert.deepEqual(blocked.accountPool.marks.map(([id]) => id), ['buddy-a'], 'only the account that answered is cooled, and nothing is replayed')
    assert.equal(blocked.state.sent.length, 1)
  }],
  ['a rejected channel check (11128) is reported once and costs no account anything', async () => {
    const { adapter, state, accountPool } = harness({
      accounts: [account('a'), account('b'), account('c'), account('d')],
      respond: () => jsonResponse({ code: 11128, msg: 'Illegal API invocation from an unapproved channel', displayMsg: { zh: '请求被拦截，请重新发送' }, displayTips: { zh: '这次调用没通过渠道校验，可能不是官方客户端发出的。' } }, 400),
    })
    await assert.rejects(collect(adapter.stream(ask())), error => isCode('INVALID_REQUEST')(error) && error.status === 400 && /请求被拦截，请重新发送/.test(error.message), 'the server wording is kept and the error code is not AUTH')
    assert.equal(state.sent.length, 1, 'every account would hit the same check, so the others are not tried')
    assert.equal(state.refreshes, 0)
    assert.deepEqual(accountPool.marks, [])
    assert.equal(accountPool.updates.length, 0)
  }],
  ['a rate-limited account is marked for an hour and the next one is used', async () => {
    const before = Date.now()
    const { adapter, state, accountPool } = harness({
      accounts: [account('a'), account('b'), account('c'), account('d')],
      respond: call => (authorization(call) === 'Bearer tok-a'
        ? jsonResponse({ code: 429, msg: 'too many requests' }, 429)
        : textAnswer('second account')),
    })
    const chunks = await collect(adapter.stream(ask()))
    assert.deepEqual(state.sent.map(authorization), ['Bearer tok-a', 'Bearer tok-b'])
    assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'second account')
    assert.equal(accountPool.marks.length, 1)
    const [id, model, resetAt] = accountPool.marks[0]
    assert.deepEqual([id, model], ['buddy-a', MODEL], 'the mark names the account that answered and the model asked for')
    assert.ok(resetAt >= before + HOUR && resetAt <= Date.now() + HOUR, 'no reset time in the answer: one hour from now')
    assert.equal(state.refreshes, 0, 'a rate limit is not a credential problem')
  }],
  ['a model-wide saturation is retried on the same account, never by switching', async () => {
    const saturated = () => jsonResponse({ code: 14003, msg: '模型繁忙，请换模型或稍后重试' }, 503)
    await withEnv('DSH_BUDDY_SATURATION_DELAY_MS', '0', async () => {
      const { adapter, state, accountPool } = harness({ accounts: [account('a'), account('b')], respond: saturated })
      await assert.rejects(collect(adapter.stream(ask())), error => isCode('RATE_LIMIT')(error) && /14003/.test(error.message) && /换账号无效/.test(error.message))
      assert.deepEqual(state.sent.map(authorization), Array(3).fill('Bearer tok-a'), 'the first try plus two retries')
      assert.deepEqual(accountPool.marks, [], 'other accounts would hit the same busy model, so none is marked')
      assert.equal(state.refreshes, 0)
      const recovered = harness({ accounts: [account('a'), account('b')], respond: (call, index) => (index < 2 ? saturated() : textAnswer('recovered')) })
      const chunks = await collect(recovered.adapter.stream(ask()))
      assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'recovered')
      assert.deepEqual(recovered.state.sent.map(authorization), ['Bearer tok-a', 'Bearer tok-a'])
      assert.ok(recovered.state.warns.some(message => /饱和/.test(message)))
    })
  }],
  ['a safety block is account-level: that account is cooled for 30 minutes and another answers', async () => {
    const before = Date.now()
    const { adapter, state, accountPool } = harness({
      accounts: [account('a'), account('b'), account('c'), account('d')],
      respond: call => (authorization(call) === 'Bearer tok-a'
        ? jsonResponse({ code: 11140, msg: 'request illegal: content failed the safety review', displayMsg: { zh: '内容未通过安全审核' } }, 403)
        : textAnswer('other account')),
    })
    const chunks = await collect(adapter.stream(ask()))
    assert.deepEqual(state.sent.map(authorization).slice(0, 2), ['Bearer tok-a', 'Bearer tok-a'], 'the current account is renewed and retried first')
    assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'other account')
    assert.equal(state.refreshes, 1)
    assert.deepEqual(accountPool.marks.map(([id, model]) => [id, model]), [['buddy-a', MODEL]], 'only the blocked account, only on that model')
    const [, , resetAt] = accountPool.marks[0]
    assert.ok(resetAt >= before + 30 * MINUTE && resetAt <= Date.now() + 30 * MINUTE, 'a 30-minute cooldown, not the one-hour rate-limit mark')
  }],
  ['when every account is blocked the failure says so in a code the UI will not replace', async () => {
    const { adapter, state, accountPool } = harness({
      accounts: [account('a'), account('b'), account('c'), account('d')],
      respond: () => jsonResponse({ code: 11140, msg: 'request illegal: safety review', displayMsg: { zh: '内容未通过安全审核' } }, 403),
    })
    await assert.rejects(collect(adapter.stream(ask())), error => {
      assert.equal(isCode('PERMISSION_DENIED')(error), true, `code ${error?.code}`)
      assert.match(error.message, /全部账号均被服务端安全策略拦截（HTTP 403，已逐个换号重试）/)
      assert.match(error.message, /内容未通过安全审核/)
      return true
    })
    assert.deepEqual(new Set(state.sent.map(authorization)), new Set(['Bearer tok-a', 'Bearer tok-b', 'Bearer tok-c', 'Bearer tok-d']), 'all four accounts were tried')
    assert.deepEqual(accountPool.marks.map(([id]) => id).sort(), ['buddy-a', 'buddy-b', 'buddy-c', 'buddy-d'], 'each is cooled, so the next turn does not burn them again')
  }],
  ['an expired token is renewed and the same account retried before any switch', async () => {
    const { adapter, state, accountPool } = harness({
      tokens: ['tok-a', 'tok-b'],
      accounts: [account('a', 'tok-a'), account('b', 'tok-z')],
      respond: call => (authorization(call) === 'Bearer tok-a' ? jsonResponse({ code: 401, msg: 'token expired' }, 401) : textAnswer('renewed')),
    })
    const chunks = await collect(adapter.stream(ask()))
    assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'renewed')
    assert.equal(state.refreshes, 1)
    assert.deepEqual(state.sent.map(authorization), ['Bearer tok-a', 'Bearer tok-b'])
    assert.deepEqual(accountPool.marks, [], 'an expired token is not a rate limit')
  }],
  ['no credential is a clear error and sends nothing', async () => {
    const { adapter, state } = harness({ resolveCredential: async () => undefined })
    await assert.rejects(collect(adapter.stream(ask())), isCode('MISSING_CREDENTIAL'))
    assert.equal(state.sent.length, 0)
    assert.equal(state.refreshes, 1, 'a renewal is attempted once before giving up')
    const empty = harness({ resolveCredential: async () => ({ access_token: '', refresh_token: '', domain: '' }) })
    await assert.rejects(collect(empty.adapter.stream(ask())), isCode('MISSING_CREDENTIAL'))
  }],
  ['transport failures and context overflow map to the codes DSH acts on', async () => {
    const offline = harness({ respond: () => { throw new TypeError('fetch failed') } })
    await assert.rejects(collect(offline.adapter.stream(ask())), error => isCode('TRANSPORT')(error) && /fetch failed/.test(error.message))
    const reset = harness({ respond: () => { const error = new Error('read ECONNRESET'); error.name = 'UND_ERR_SOCKET'; throw error } })
    await assert.rejects(collect(reset.adapter.stream(ask())), isCode('TRANSPORT'))
    const tooLong = harness({ respond: () => jsonResponse({ code: 11115, msg: 'prompt is too long: 1061554 tokens > 1048576 maximum' }, 400) })
    await assert.rejects(collect(tooLong.adapter.stream(ask())), isCode('CONTEXT_WINDOW_EXCEEDED'), 'so the host compacts the context and retries')
    const broken = harness({ respond: () => jsonResponse({ code: 500, msg: 'internal error' }, 500) })
    await assert.rejects(collect(broken.adapter.stream(ask())), error => isCode('SERVER')(error) && error.status === 500)
    const orphan = harness({ respond: () => new Response('Not Found', { status: 404 }) })
    await assert.rejects(collect(orphan.adapter.stream(ask())), isCode('HTTP_404'))
    for (const { state } of [offline, reset, tooLong, broken, orphan]) assert.equal(state.sent.length, 1, 'nothing here is retried inside the adapter')
  }],
  ['cancelling mid-stream stops at once and is not turned into a failure', async () => {
    const controller = new AbortController()
    const encoder = new TextEncoder()
    const { adapter, state } = harness({
      accounts: [account('a'), account('b')],
      respond: (call) => new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
          call.init.signal.addEventListener('abort', () => stream.error(call.init.signal.reason), { once: true })
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    })
    const seen = []
    await assert.rejects(async () => {
      for await (const chunk of adapter.stream(ask({ signal: controller.signal }))) {
        seen.push(chunk)
        if (chunk.type === 'text-delta') controller.abort()
      }
    }, error => error?.name === 'AbortError')
    assert.equal(seen.some(chunk => chunk.type === 'text-delta' && chunk.text === 'partial'), true, 'the text before the cancel was delivered')
    assert.equal(state.sent.length, 1, 'a cancelled call is never retried on another account')
  }],
  ['the model list stays hidden until an account is logged in, and costs no request', async () => {
    let fetched = 0
    const hidden = harness({ pool: { ...fakePool(), hasLoggedInAccount: async () => false }, fetchRemoteModels: async () => { fetched += 1; return [{ id: MODEL, name: 'X' }] } })
    assert.deepEqual(await hidden.adapter.listModels('buddy'), [])
    assert.equal(fetched, 0, 'the catalog endpoint is not called for a logged-out product')
    const visible = harness({ pool: { ...fakePool(), hasLoggedInAccount: async () => true }, fetchRemoteModels: async () => { fetched += 1; return [{ id: MODEL, name: 'DeepSeek V4 Flash' }] } })
    assert.equal((await visible.adapter.listModels('buddy')).length, CODEBUDDY.fallbackModels.length, 'the product list is always shown')
    assert.equal(fetched, 1)
  }],
  ['the catalog shows the credit rate per model and is fetched once', async () => {
    const remote = [
      { id: MODEL, name: 'DeepSeek V4 Flash', contextWindow: 131072, maxOutputTokens: 32000, supportsImages: true, creditsRate: 'x0.03', discountedCreditsRate: 'x0.50' },
      { id: 'hy4-preview', name: 'Hy4 Preview', creditsRate: 'x0.29' },
      { id: 'glm-5.3', name: 'GLM-5.3', creditsRate: 'x0' },
      { id: 'internal-alias', name: 'Internal', creditsRate: 'x1' },
      { id: 'hy4-preview-f', name: 'Hy4 Preview', agentReferenced: true, creditsRate: 'x0.29', discountedCreditsRate: '免费' },
    ]
    let fetched = 0
    const { adapter } = harness({ fetchRemoteModels: async () => { fetched += 1; return remote } })
    const first = await adapter.listModels('buddy')
    await adapter.listModels('buddy')
    await adapter.resolveModel('buddy', MODEL)
    assert.equal(fetched, 1, 'concurrent callers share one fetch')
    assert.equal(first.length, CODEBUDDY.fallbackModels.length + 1, 'the product list plus one server-referenced variant')
    assert.equal(first.some(model => model.id === 'internal-alias'), false, 'an alias the product does not list and no agent references is dropped')
    assert.equal(first.every(model => model.provider === 'buddy'), true)
    const byId = Object.fromEntries(first.map(model => [model.id, model]))
    assert.equal(byId[MODEL].name, 'DeepSeek V4 Flash · x0.03→x0.50', 'full rate, then the promotional rate')
    assert.equal(byId['hy4-preview'].name, 'Hy4 Preview · x0.29')
    assert.equal(byId['glm-5.3'].name, 'GLM-5.3 · x0')
    assert.equal(byId['hy4-preview-f'].name, 'Hy4 Preview · x0.29→免费 F', 'a free variant is kept and told apart from its sibling')
    assert.deepEqual(byId[MODEL].inputModalities, ['text', 'image'])
    const resolved = await adapter.resolveModel('buddy', MODEL)
    assert.deepEqual([resolved.provider, resolved.id, resolved.name], ['buddy', MODEL, 'DeepSeek V4 Flash'])
    assert.deepEqual(resolved.context, { contextWindow: 131072 }, 'the remote context window is used')
    assert.equal(resolved.defaultMaxTokens, 32000)
    assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
    assert.equal(resolved.reasoning?.defaultEffort, 'high')
    assert.equal((await adapter.resolveModel('buddy', 'never-seen-model')).context, undefined, 'no window is invented for an unknown model')
  }],
  ['only a confirmed zero rate makes a model free', async () => {
    const remote = [
      { id: MODEL, name: 'D', creditsRate: 'x0.03', discountedCreditsRate: 'x0.50' },
      { id: 'glm-5.3', name: 'G', creditsRate: 'x0' },
      { id: 'hy4-preview-f', name: 'H', agentReferenced: true, discountedCreditsRate: '免费' },
      { id: 'kimi-k2.6', name: 'K', discountedCreditsRate: 'x0' },
      { id: 'minimax-m3', name: 'M', creditsRate: 'x0.00' },
    ]
    const { adapter } = harness({ fetchRemoteModels: async () => remote })
    assert.equal(await adapter.isFreeModel('glm-5.3'), true)
    assert.equal(await adapter.isFreeModel('hy4-preview-f'), true)
    assert.equal(await adapter.isFreeModel('kimi-k2.6'), true)
    assert.equal(await adapter.isFreeModel(MODEL), false, 'a discount is still a price')
    assert.equal(await adapter.isFreeModel('minimax-m3'), false, 'x0.00 is not one of the confirmed free forms')
    assert.equal(await adapter.isFreeModel('hy4-preview'), false, 'no rate information: cannot confirm free')
    assert.equal(await adapter.isFreeModel('never-seen-model'), false)
    assert.equal(await adapter.isFreeModel(undefined), false)
    const { adapter: offline } = harness()
    assert.equal(await offline.isFreeModel('glm-5.3'), false, 'the built-in list carries no prices, so nothing is assumed free')
  }],
  ['models the user switched off are hidden from the picker but kept in the full list', async () => {
    const remote = [{ id: MODEL, name: 'D', creditsRate: 'x0.03' }, { id: 'glm-5.3', name: 'G', creditsRate: 'x0' }]
    const pool = { ...fakePool(), disabledModelsFor: provider => new Set(provider === 'buddy' ? ['glm-5.3'] : []) }
    const { adapter } = harness({ fetchRemoteModels: async () => remote, pool })
    const ids = (await adapter.listModels('buddy')).map(model => model.id)
    assert.equal(ids.includes('glm-5.3'), false)
    assert.equal(ids.includes(MODEL), true)
    assert.equal(ids.length, CODEBUDDY.fallbackModels.length - 1)
    assert.equal(adapter.listAllModels().some(model => model.id === 'glm-5.3' && model.name === 'G · x0'), true, 'the Channel Pack list shows everything, with rates')
  }],
  ['without a remote catalog the built-in product list is used', async () => {
    const { adapter, state } = harness()
    const models = await adapter.listModels('buddy')
    assert.equal(models.length, CODEBUDDY.fallbackModels.length)
    assert.equal(models.some(model => model.id === MODEL), true)
    assert.equal(state.sent.length, 0)
    const { adapter: workbuddy } = harness({ product: WORKBUDDY })
    assert.equal((await workbuddy.listModels('workbuddy')).length, WORKBUDDY.fallbackModels.length)
    assert.equal(workbuddy.listAllModels().some(model => model.id === 'gpt-5.5'), true)
    assert.deepEqual([adapter.providerInfo('buddy'), workbuddy.providerInfo('workbuddy'), workbuddy.providerInfo(undefined), adapter.providerInfo('')], [
      { id: 'buddy', name: CODEBUDDY.displayName },
      { id: 'workbuddy', name: WORKBUDDY.displayName },
      { id: 'workbuddy', name: WORKBUDDY.displayName },
      { id: 'buddy', name: CODEBUDDY.displayName },
    ], 'a missing provider name falls back to the product instead of throwing')
    assert.equal(CODEBUDDY.displayName, 'CodeBuddy（腾讯）')
    assert.equal(WORKBUDDY.displayName, 'WorkBuddy 国际版')
  }],
  ['a failed catalog fetch falls back to the built-in list without an error', async () => {
    const { adapter } = harness({ fetchRemoteModels: async () => { throw new TypeError('fetch failed') } })
    assert.equal((await adapter.listModels('buddy')).length, CODEBUDDY.fallbackModels.length, 'a throwing catalog fetch falls back to the built-in list')
    const { adapter: empty } = harness({ fetchRemoteModels: async () => [] })
    assert.equal((await empty.listModels('buddy')).length, CODEBUDDY.fallbackModels.length, 'so does an empty answer')
  }],
])

fs.rmSync(scratch, { recursive: true, force: true })
