// Tencent CodeBuddy / WorkBuddy International sign-in and renewal, entirely offline:
// every request goes to an injected fetch stand-in and no token value is printed.
//
//     node scripts/buddy-auth-test.mjs
import assert from 'node:assert/strict'
import { fakeContext, fakePool, jsonResponse, jwt, load, runChecks } from './lib/buddy-test-kit.mjs'

const oauth = await load('buddy-oauth')
const { BuddyAuth, createPoolRefresh } = await load('buddy-auth')
const { CODEBUDDY, WORKBUDDY } = await load('buddy-product')

const HOUR = 60 * 60 * 1000
// Issued an hour ago, valid for an hour: the JWT `exp` and `expiresIn: 3600` agree.
const exp = Math.floor(Date.now() / 1000)
const access = jwt({ exp, iat: exp - 3600, nickname: 'Nick-C', sub: 'sub-c' })
const credentialOf = value => JSON.parse(value)
const offline = async () => { throw new Error('no network expected') }
const readyToken = { data: { accessToken: access, refreshToken: 'r-1', expiresIn: 3600, refreshExpiresIn: 86400, tokenType: 'Bearer', scope: 'profile\n    email', domain: '' } }
const readyAccount = { data: { uid: 'u-1', type: 'personal' } }
const readyFetcher = async url => (url.includes('/auth/token?') ? jsonResponse(readyToken) : jsonResponse(readyAccount))
/** A completed sign-in against the canned "ready" answers. */
const signIn = () => oauth.runBuddyLoginFlow({ fetcher: readyFetcher, state: 'state-1', pollIntervalMs: 1 })

await runChecks('buddy-auth', [
  ['auth/state: URL, platform and identity headers follow the product', async () => {
    for (const product of [CODEBUDDY, WORKBUDDY]) {
      const calls = []
      const fetcher = async (url, init) => {
        calls.push({ url, init })
        return jsonResponse({ code: 0, data: { state: `state-${product.id}`, authUrl: `https://login.example/?state=${product.id}` } })
      }
      const result = await oauth.fetchAuthState(fetcher, undefined, product)
      assert.equal(result.state, `state-${product.id}`)
      assert.equal(result.authUrl, `https://login.example/?state=${product.id}`)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, `${product.endpoint}/v2/plugin/auth/state?platform=${product.platform}`)
      assert.equal(calls[0].init.method, 'POST')
      const headers = new Headers(calls[0].init.headers)
      assert.equal(headers.get('x-domain'), product.apiDomain)
      assert.equal(headers.get('user-agent'), product.userAgent)
      for (const name of ['x-no-authorization', 'x-no-user-id', 'x-no-enterprise-id', 'x-no-department-info']) {
        assert.equal(headers.get(name), 'true', `${name} is the unauthenticated shape`)
      }
      assert.equal(headers.get('x-product-code'), null, 'only model and billing requests carry the product code')
      assert.equal(calls[0].init.signal instanceof AbortSignal, true, 'the request carries its own timeout')
    }
  }],
  ['auth/state: a non-200 answer fails with the status', async () => {
    await assert.rejects(oauth.fetchAuthState(async () => jsonResponse({ message: 'busy' }, 503)), /auth\/state HTTP 503: busy/)
    await assert.rejects(oauth.fetchAuthState(async () => jsonResponse({ code: 0, data: { state: 's' } })), /authUrl/)
    await assert.rejects(oauth.fetchAuthState(async () => jsonResponse({ code: 0, data: { authUrl: 'https://x' } })), /state/)
  }],
  ['login: not-ready codes keep polling, then the credential is built', async () => {
    const tokenCalls = []
    const accountCalls = []
    const fetcher = async (url, init) => {
      if (url.includes('/v2/plugin/auth/token?')) {
        tokenCalls.push(init)
        return tokenCalls.length < 3
          ? jsonResponse({ code: 11217, message: 'not ready' }, 400)
          : jsonResponse(readyToken)
      }
      accountCalls.push(init)
      return accountCalls.length < 2
        ? jsonResponse({ code: 12151, message: 'account not ready' }, 400)
        : jsonResponse({ data: { uid: 'u-1', type: 'personal', enterpriseId: 'ent-1' } })
    }
    const flow = await oauth.runBuddyLoginFlow({ fetcher, state: 'state 1', product: CODEBUDDY, pollIntervalMs: 1, openBrowser: () => { throw new Error('an explicit state must not open a browser') } })
    assert.equal(tokenCalls.length, 3, 'two not-ready answers, then the token')
    assert.equal(accountCalls.length, 2, 'one not-ready answer, then the account')
    assert.equal(tokenCalls[0].method, 'GET')
    assert.equal(new Headers(tokenCalls[0].headers).get('x-no-authorization'), 'true')
    assert.equal(new Headers(tokenCalls[0].headers).get('user-agent'), CODEBUDDY.userAgent)
    assert.equal(new Headers(accountCalls[0].headers).get('authorization'), `Bearer ${access}`)
    assert.equal(new Headers(accountCalls[0].headers).get('x-domain'), CODEBUDDY.apiDomain, 'an empty token domain falls back to the product domain')
    assert.equal(flow.loginUrl, '', 'the caller already owns the login URL')
    assert.equal(flow.refreshable, true)
    assert.equal(flow.expires, exp * 1000, 'expiry is the token issue time plus expiresIn')
    const credential = credentialOf(flow.access)
    assert.equal(credential.access_token, access)
    assert.equal(credential.refresh_token, 'r-1')
    assert.equal(credential.user_id, 'u-1')
    assert.equal(credential.enterprise_id, 'ent-1')
    assert.equal(credential.nickname, 'Nick-C', 'the nickname is the JWT claim; login/account sends none')
    assert.equal(credential.account_type, 'personal')
    assert.equal(credential.token_type, 'Bearer')
    assert.equal(credential.scope, 'profile email', 'control characters never reach the stored JSON')
    assert.equal(credential.domain, '')
  }],
  ['login: a transient network error keeps polling; an unknown code fails at once', async () => {
    let calls = 0
    const flow = await oauth.runBuddyLoginFlow({
      fetcher: async url => {
        calls += 1
        if (url.includes('/auth/token?')) {
          if (calls === 1) throw new TypeError('fetch failed')
          return jsonResponse(readyToken)
        }
        return jsonResponse({ data: { uid: 'u-1' } })
      },
      state: 's', pollIntervalMs: 1,
    })
    assert.equal(credentialOf(flow.access).user_id, 'u-1')
    assert.equal(calls, 3, 'the failed poll is retried, not surfaced')

    calls = 0
    await assert.rejects(oauth.runBuddyLoginFlow({
      fetcher: async () => { calls += 1; return jsonResponse({ code: 11128, message: 'Illegal API invocation from an unapproved channel' }, 400) },
      state: 's', pollIntervalMs: 1,
    }), /auth\/token HTTP 400 code=11128/)
    assert.equal(calls, 1, 'an unknown code is final')
  }],
  ['login: the caller is cancelled and polling stops', async () => {
    let calls = 0
    const fetcher = async () => { calls += 1; return jsonResponse({ code: 11217 }, 400) }
    const abort = new AbortController()
    const pending = oauth.runBuddyLoginFlow({ fetcher, state: 's', pollIntervalMs: 5, signal: abort.signal })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.ok(calls > 0, 'polling started')
    abort.abort()
    await assert.rejects(pending, /登录已取消/)
    const atCancel = calls
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(calls, atCancel, 'no request after the cancel')
  }],
  ['login: an already-aborted signal sends nothing', async () => {
    let calls = 0
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(oauth.runBuddyLoginFlow({
      fetcher: async () => { calls += 1; return jsonResponse({}) }, signal: abort.signal,
    }), /登录已取消/)
    assert.equal(calls, 0, 'not even auth/state')
  }],
  ['login: polling that never completes times out in both steps', async () => {
    const notReady = { code: 11217 }
    await assert.rejects(oauth.runBuddyLoginFlow({ fetcher: async () => jsonResponse(notReady, 400), state: 's', pollIntervalMs: 2, timeoutMs: 20 }), /获取 token 超时/)
    await assert.rejects(oauth.runBuddyLoginFlow({
      fetcher: async url => (url.includes('/auth/token?') ? jsonResponse(readyToken) : jsonResponse({ code: 12151 }, 400)),
      state: 's', pollIntervalMs: 2, timeoutMs: 20,
    }), /获取账户信息超时/)
  }],
  ['WorkBuddy decorates the login URL; CodeBuddy leaves it alone', async () => {
    const authUrl = 'https://login.example/oauth?platform=x&state=s1'
    const decorated = new URL(oauth.decorateLoginUrl(authUrl, WORKBUDDY))
    assert.equal(decorated.searchParams.get('version'), WORKBUDDY.pluginVersion)
    assert.match(decorated.searchParams.get('loginSessionId') ?? '', /^[0-9a-f-]{36}$/i, 'a session id is appended')
    assert.equal(decorated.searchParams.get('state'), 's1', 'server-issued parameters are kept')
    assert.equal(decorated.origin + decorated.pathname, 'https://login.example/oauth', 'the path is not rebuilt')
    assert.equal(oauth.decorateLoginUrl(authUrl, CODEBUDDY), authUrl)
    assert.equal(oauth.decorateLoginUrl('not a url', WORKBUDDY), 'not a url', 'an unparsable URL is handed back untouched')
  }],
  ['without a state the flow fetches one and opens the decorated URL for its product', async () => {
    const opened = []
    const calls = []
    const fetcher = async (url, init) => {
      calls.push(url)
      if (url.includes('/auth/state?')) return jsonResponse({ data: { state: 'srv-state', authUrl: 'https://login.example/v2/login?state=srv-state' } })
      return url.includes('/auth/token?') ? jsonResponse(readyToken) : jsonResponse({ data: { uid: 'u-1' } })
    }
    const flow = await oauth.runBuddyLoginFlow({
      fetcher, product: WORKBUDDY, pollIntervalMs: 1, openBrowser: url => opened.push(url),
    })
    assert.equal(calls[0], `${WORKBUDDY.endpoint}/v2/plugin/auth/state?platform=${WORKBUDDY.platform}`)
    assert.equal(calls[1], `${WORKBUDDY.endpoint}/v2/plugin/auth/token?state=srv-state`, 'the server state is what gets polled')
    assert.equal(calls[2], `${WORKBUDDY.endpoint}/v2/plugin/login/account?state=srv-state`)
    assert.equal(opened.length, 1)
    assert.equal(new URL(opened[0]).searchParams.get('version'), WORKBUDDY.pluginVersion)
    assert.equal(flow.loginUrl, opened[0])
  }],
  ['saveCredential writes the named ref and back-fills only that account', async () => {
    const { ctx, creds, writes } = fakeContext()
    const flow = await signIn()
    const pool = fakePool([{ id: 'buddy-1', provider: 'buddy', credentialRef: 'BUDDY_ACCOUNT_A', enabled: true, refreshable: false }])
    const auth = new BuddyAuth(ctx, { fetcher: offline })
    try {
      await auth.saveCredential(flow.access, 'BUDDY_ACCOUNT_A', 'buddy-1', pool)
      assert.equal(credentialOf(creds.get('BUDDY_ACCOUNT_A').value).access_token, access)
      assert.deepEqual(writes, [['BUDDY_ACCOUNT_A', 'set']])
      assert.deepEqual(pool.updates, [['buddy-1', { nickname: 'Nick-C', expiresAt: exp * 1000, refreshable: true }]])
      assert.equal(creds.has('BUDDY_ACCESS_TOKEN'), false, 'the default single-credential ref is not written')
    } finally {
      auth.stop()
    }
  }],
  ['renewal touches one of four accounts and leaves the other three and the default ref alone', async () => {
    const issued = Math.floor(Date.now() / 1000)
    const past = jwt({ exp: issued - 60, iat: issued - 3660, nickname: 'Nick-C' })
    const next = jwt({ exp: issued + 7200, iat: issued, nickname: 'Nick-C' })
    const ids = ['a', 'b', 'c', 'd']
    const refOf = id => `BUDDY_ACCOUNT_${id.toUpperCase()}`
    const tokenOf = id => (id === 'c' ? past : jwt({ exp: issued + 3600, iat: issued, nickname: `Nick-${id}` }))
    const { ctx, creds, writes } = fakeContext([
      ...ids.map(id => [refOf(id), { value: JSON.stringify({ access_token: tokenOf(id), refresh_token: `refresh-${id}`, user_id: `user-${id}`, nickname: id === 'c' ? 'Nick-C' : `Nick-${id}` }) }]),
      ['BUDDY_ACCESS_TOKEN', { value: 'DEFAULT-REF-SENTINEL' }],
    ])
    const before = new Map([...creds].map(([ref, entry]) => [ref, entry.value]))
    const pool = fakePool(ids.map(id => ({ id: `buddy-${id}`, provider: 'buddy', credentialRef: refOf(id), accessToken: tokenOf(id), enabled: true, refreshable: true, expiresAt: 1 })))
    const refreshCalls = []
    const auth = new BuddyAuth(ctx, {
      fetcher: async (url, init) => {
        refreshCalls.push({ url, init })
        return jsonResponse({ data: { accessToken: next, refreshToken: 'refresh-c-rotated', expiresIn: 7200 } })
      },
    })
    try {
      await auth.refreshAccountCredential(refOf('c'), pool, 'buddy-c')
      assert.equal(refreshCalls.length, 1)
      assert.equal(refreshCalls[0].url, `${CODEBUDDY.endpoint}/v2/plugin/auth/token/refresh`)
      assert.equal(refreshCalls[0].init.method, 'POST')
      const sent = new Headers(refreshCalls[0].init.headers)
      assert.equal(sent.get('x-refresh-token'), 'refresh-c', 'the refreshed account is the one named')
      assert.equal(sent.get('authorization'), `Bearer ${past}`)
      assert.equal(sent.get('user-agent'), CODEBUDDY.userAgent)
      assert.equal(sent.get('x-domain'), CODEBUDDY.apiDomain)
      const renewed = credentialOf(creds.get(refOf('c')).value)
      assert.equal(renewed.access_token, next)
      assert.equal(renewed.refresh_token, 'refresh-c-rotated')
      assert.equal(renewed.nickname, 'Nick-C', 'account fields are carried over')
      assert.equal(renewed.user_id, 'user-c')
      for (const id of ['a', 'b', 'd']) assert.equal(creds.get(refOf(id)).value, before.get(refOf(id)), `account ${id} is untouched`)
      assert.equal(creds.get('BUDDY_ACCESS_TOKEN').value, before.get('BUDDY_ACCESS_TOKEN'), 'the default ref is untouched')
      assert.deepEqual(writes, [[refOf('c'), 'set']], 'exactly one credential write')
      assert.deepEqual(pool.updates, [['buddy-c', { expiresAt: (issued + 7200) * 1000, refreshable: true }]], 'exactly one pool row is back-filled')
    } finally {
      auth.stop()
    }
  }],
  ['a rejected refresh token is reported as terminal and writes nothing', async () => {
    const stored = JSON.stringify({ access_token: access, refresh_token: 'refresh-a' })
    const terminal = [
      ['HTTP 401', async () => jsonResponse({ message: 'refresh token expired' }, 401)],
      ['HTTP 403', async () => jsonResponse({ message: 'forbidden' }, 403)],
      ['body code 401', async () => jsonResponse({ code: 401, message: 'x' }, 400)],
      ['message says invalid', async () => jsonResponse({ message: 'invalid refresh token' }, 500)],
    ]
    for (const [label, fetcher] of terminal) {
      const { ctx, creds, writes } = fakeContext([['BUDDY_ACCOUNT_A', { value: stored }]])
      const auth = new BuddyAuth(ctx, { fetcher })
      try {
        await assert.rejects(auth.refreshAccountCredential('BUDDY_ACCOUNT_A', fakePool(), 'buddy-a'),
          error => error instanceof oauth.RefreshTokenExpiredError, label)
        assert.deepEqual(writes, [], `${label}: a failed renewal writes no credential`)
        assert.equal(creds.get('BUDDY_ACCOUNT_A').value, stored)
      } finally {
        auth.stop()
      }
    }
    // Any other failure stays retryable, so the scheduler keeps trying.
    const { ctx } = fakeContext([['BUDDY_ACCOUNT_A', { value: stored }]])
    const auth = new BuddyAuth(ctx, { fetcher: async () => jsonResponse({ message: 'gateway overloaded' }, 502) })
    try {
      await assert.rejects(auth.refreshAccountCredential('BUDDY_ACCOUNT_A', fakePool(), 'buddy-a'),
        error => !(error instanceof oauth.RefreshTokenExpiredError) && /刷新 token HTTP 502/.test(error.message))
    } finally {
      auth.stop()
    }
  }],
  ['a credential without a refresh token is terminal without a request', async () => {
    let calls = 0
    const { ctx } = fakeContext([['BUDDY_ACCESS_TOKEN', { value: JSON.stringify({ access_token: access, refresh_token: '' }) }]])
    const auth = new BuddyAuth(ctx, { fetcher: async () => { calls += 1; return jsonResponse({}) } })
    try {
      await assert.rejects(auth.refresh(), error => error instanceof oauth.RefreshTokenExpiredError)
      assert.equal(calls, 0)
      assert.deepEqual(await auth.status(), { configured: true, source: 'test', expiresAt: exp * 1000, refreshable: false })
    } finally {
      auth.stop()
    }
  }],
  ['stop() keeps an in-flight renewal from writing', async () => {
    const { ctx, writes } = fakeContext([['BUDDY_ACCESS_TOKEN', { value: JSON.stringify({ access_token: access, refresh_token: 'refresh-default' }) }]])
    let release
    let requested
    const inFlight = new Promise(resolve => { requested = resolve })
    const auth = new BuddyAuth(ctx, { fetcher: () => new Promise(resolve => { release = resolve; requested() }) })
    const pending = auth.refresh()
    await inFlight
    auth.stop()
    release(jsonResponse({ data: { accessToken: jwt({ exp: exp + 99 }), refreshToken: 'rotated', expiresIn: 3600 } }))
    await pending
    assert.deepEqual(writes, [], 'a renewal that lands after stop() is dropped')
  }],
  ['each product owns its service name and default ref', async () => {
    const { ctx, services } = fakeContext()
    const buddy = new BuddyAuth(ctx)
    const workbuddy = new BuddyAuth(ctx, { product: WORKBUDDY })
    try {
      assert.equal(services['our-free-model:buddyAuth'], buddy)
      assert.equal(services['our-free-model:workbuddyAuth'], workbuddy, 'the two instances do not share a service name')
      assert.equal(buddy.credentialRefName, 'BUDDY_ACCESS_TOKEN')
      assert.equal(workbuddy.credentialRefName, 'WORKBUDDY_ACCESS_TOKEN')
      assert.equal(buddy.product, CODEBUDDY)
      assert.equal(workbuddy.product, WORKBUDDY)
    } finally {
      buddy.stop()
      workbuddy.stop()
    }
  }],
  ['refreshAll renews every due account, including disabled ones, and one failure does not stop the rest', async () => {
    const now = Date.now()
    const fresh = jwt({ exp: Math.floor(now / 1000) + 7200, iat: Math.floor(now / 1000) })
    const token = secondsLeft => jwt({ exp: Math.floor(now / 1000) + secondsLeft, iat: Math.floor(now / 1000) - 3600 })
    const row = (id, secondsLeft, extra = {}) => ({ id: `buddy-${id}`, provider: 'buddy', credentialRef: `BUDDY_ACCOUNT_${id.toUpperCase()}`, accessToken: token(secondsLeft), enabled: true, refreshable: true, expiresAt: now + secondsLeft * 1000, ...extra })
    const accounts = [
      row('a', 1800),                    // due
      row('b', 1800, { enabled: false }), // due, and disabled must not skip it
      row('c', 5 * 3600, { expiresAt: 1 }), // not due: only the stale pool expiry is reconciled
      row('d', 1800),                    // due, but the server rejects the refresh token
      row('e', 1800, { refreshable: false }), // not refreshable: skipped
      row('f', 1800),                    // due, but its credential is gone from the store
      { ...row('w', 1800), provider: 'workbuddy' }, // another product's account
    ]
    const { ctx, creds, writes } = fakeContext(accounts
      .filter(account => account !== accounts[5])
      .map(account => [account.credentialRef, { value: JSON.stringify({ access_token: account.accessToken, refresh_token: `refresh-${account.id}` }) }]))
    const pool = fakePool(accounts)
    const auth = new BuddyAuth(ctx, {
      fetcher: async (url, init) => {
        const who = new Headers(init.headers).get('x-refresh-token')
        return who === 'refresh-buddy-d'
          ? jsonResponse({ message: 'refresh token expired' }, 401)
          : jsonResponse({ data: { accessToken: fresh, refreshToken: `rotated-${who}`, expiresIn: 7200 } })
      },
    })
    try {
      await auth.refreshAll(pool)
      assert.deepEqual(writes.map(([ref]) => ref), ['BUDDY_ACCOUNT_A', 'BUDDY_ACCOUNT_B'], 'exactly the due accounts that renewed are stored')
      const byId = Object.fromEntries(pool.updates)
      assert.deepEqual(Object.keys(byId), ['buddy-a', 'buddy-b', 'buddy-c', 'buddy-d', 'buddy-f'])
      assert.equal(byId['buddy-a'].expiresAt, expMs(fresh), 'a renewed account gets its new expiry')
      assert.equal(byId['buddy-a'].refreshable, true)
      assert.equal(byId['buddy-b'].expiresAt, expMs(fresh), 'a disabled account is renewed too')
      assert.equal(byId['buddy-c'].expiresAt, expMs(accounts[2].accessToken), 'a healthy account is only reconciled, to its token expiry')
      assert.deepEqual(byId['buddy-d'], { refreshable: false }, 'a rejected refresh token is marked for re-login')
      assert.deepEqual(byId['buddy-f'], { refreshable: false }, 'a missing credential is marked for re-login')
      assert.equal(credentialOf(creds.get('BUDDY_ACCOUNT_D').value).refresh_token, 'refresh-buddy-d', 'the rejected account keeps its stored credential')
      assert.equal(byId['buddy-w'], undefined, "another product's account is not touched")
      assert.equal(creds.has('WORKBUDDY_ACCOUNT_W'), false)
    } finally {
      auth.stop()
    }
  }],
  ['each product renews only its own accounts with its own identity', async () => {
    const now = Math.floor(Date.now() / 1000)
    const fresh = jwt({ exp: now + 7200, iat: now })
    const token = jwt({ exp: now + 1800, iat: now - 1800 })
    const pool = fakePool([
      { id: 'buddy-a', provider: 'buddy', credentialRef: 'BUDDY_ACCOUNT_A', accessToken: token, enabled: true, refreshable: true },
      { id: 'workbuddy-a', provider: 'workbuddy', credentialRef: 'WORKBUDDY_ACCOUNT_A', accessToken: token, enabled: true, refreshable: true },
    ])
    const { ctx } = fakeContext([
      ['BUDDY_ACCOUNT_A', { value: JSON.stringify({ access_token: token, refresh_token: 'refresh-buddy' }) }],
      ['WORKBUDDY_ACCOUNT_A', { value: JSON.stringify({ access_token: token, refresh_token: 'refresh-workbuddy' }) }],
    ])
    const seen = []
    const fetcher = async (url, init) => {
      const headers = new Headers(init.headers)
      seen.push({ url, token: headers.get('x-refresh-token'), ua: headers.get('user-agent'), domain: headers.get('x-domain') })
      return jsonResponse({ data: { accessToken: fresh, refreshToken: `rotated-${seen.length}`, expiresIn: 7200 } })
    }
    const buddy = new BuddyAuth(ctx, { fetcher })
    const workbuddy = new BuddyAuth(ctx, { product: WORKBUDDY, fetcher })
    try {
      await workbuddy.refreshAll(pool)
      assert.deepEqual(seen, [{ url: `${WORKBUDDY.endpoint}/v2/plugin/auth/token/refresh`, token: 'refresh-workbuddy', ua: WORKBUDDY.userAgent, domain: WORKBUDDY.apiDomain }])
      seen.length = 0
      await buddy.refreshAll(pool)
      assert.deepEqual(seen.map(call => call.token), ['refresh-buddy'])
      assert.equal(seen[0].ua, CODEBUDDY.userAgent)
      assert.deepEqual(pool.updates.map(([id]) => id), ['workbuddy-a', 'buddy-a'])
    } finally {
      buddy.stop()
      workbuddy.stop()
    }
  }],
  ['models: /v3/config fallback keeps craft models first and sends the product identity', async () => {
    const scoped = []
    const config = []
    const fetcher = async (url, init) => {
      const headers = new Headers(init.headers)
      if (url.endsWith('/v3/config')) {
        config.push({ url, headers, method: init.method })
        return jsonResponse({ data: {
          agents: [{ name: 'craft', models: ['auto', 'default', 'deepseek-v4-flash'] }],
          models: [
            { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', maxInputTokens: 128000, maxOutputTokens: 32000, supportsImages: true, credits: 'x0.03 credits', reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' } },
            { id: 'only-in-models', name: 'Extra', maxInputTokens: 2000, maxOutputTokens: 900, credits: '' },
            { id: 'nes-code', name: 'NES', maxInputTokens: 4000 },
            { id: 'codewise-rewrite', name: 'Rewrite', maxInputTokens: 4000, supportsExtra: true },
            { id: 'tiny-completion', name: 'Tiny', maxInputTokens: 4000, maxOutputTokens: 200 },
            { id: 'hunyuan-image', name: 'Image', maxInputTokens: 4000, tags: ['text-to-image'] },
          ],
          productFeaturesConfig: { ModelTrialBanner: { banners: [{ targetModelId: 'trial-model' }] } },
        } })
      }
      scoped.push(url)
      return jsonResponse({ code: 404 }, 404)
    }
    const { ctx } = fakeContext()
    const results = []
    for (const product of [CODEBUDDY, WORKBUDDY]) {
      const auth = new BuddyAuth(ctx, { product, fetcher })
      try {
        results.push(await auth.fetchModels(fakePool([{ id: 'x', provider: product.id, credentialRef: 'R', accessToken: 'tok', enabled: true }])))
      } finally {
        auth.stop()
      }
    }
    for (const models of results) {
      assert.deepEqual(models.map(model => model.id), ['deepseek-v4-flash', 'only-in-models', 'trial-model'], 'craft first, then chat models, then trial models')
      assert.deepEqual(models[0], {
        id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', contextWindow: 128000, maxOutputTokens: 32000, supportsImages: true,
        reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', creditsRate: 'x0.03', agentReferenced: true,
      })
      assert.deepEqual(models[1], { id: 'only-in-models', name: 'Extra', contextWindow: 2000, maxOutputTokens: 900 }, 'no rate is invented for a model that reports none, and it is not agent-referenced')
      assert.equal(models[2].agentReferenced, true)
    }
    assert.deepEqual(scoped.map(url => new URL(url).pathname), ['/console/enterprises/personal/models', '/console/enterprises/personal/models'])
    assert.deepEqual(config.map(call => [call.url, call.method]), [[`${CODEBUDDY.endpoint}/v3/config`, 'GET'], [`${WORKBUDDY.endpoint}/v3/config`, 'GET']])
    assert.equal(config[0].headers.get('x-product-code'), 'codebuddy')
    assert.equal(config[1].headers.get('x-product-code'), 'workbuddy')
    assert.equal(config[0].headers.get('x-product'), 'SaaS')
    assert.equal(config[0].headers.get('user-agent'), CODEBUDDY.userAgent)
    assert.equal(config[1].headers.get('user-agent'), WORKBUDDY.userAgent)
    assert.equal(config[1].headers.get('x-domain'), WORKBUDDY.apiDomain)
  }],
  ['models: the enterprise endpoint is the primary source and its gaps are filled from /v3/config', async () => {
    const now = Date.now()
    const fetcher = async url => (url.endsWith('/v3/config')
      ? jsonResponse({ data: {
        agents: [{ name: 'craft', models: ['auto', 'hy4-preview', 'hy4-preview-f', 'glm-5.2', 'hy3'] }],
        models: [
          { id: 'hy4-preview', name: 'Hy4 Preview (config)', maxInputTokens: 1000, credits: 'x0.29' },
          { id: 'hy4-preview-f', name: 'Hy4 Preview F', maxInputTokens: 128000, maxOutputTokens: 32000, credits: 'x0.29' },
          { id: 'glm-5.2', name: 'GLM-5.2', maxInputTokens: 200000, credits: 'x1.00' },
          { id: 'hy3', name: 'Hy3', maxInputTokens: 192000, credits: 'x0.60' },
        ],
        modelPromotions: [
          { enabled: true, priority: 100, discount: { discountedCredits: '0x', displayMode: 'replace', factor: 0 }, schedule: { validFrom: new Date(now - HOUR).toISOString(), validUntil: new Date(now + HOUR).toISOString() }, modelIds: ['hy4-preview-f'] },
          { enabled: true, priority: 90, discount: { discountedCredits: '0.50x', displayMode: 'strikethrough', factor: 0.5 }, modelIds: ['glm-5.2'] },
          { enabled: true, priority: 90, discount: { discountedCredits: '0.10x', displayMode: 'strikethrough', factor: 0.1 }, schedule: { validUntil: new Date(now - HOUR).toISOString() }, modelIds: ['hy3'] },
          { enabled: false, priority: 200, discount: { discountedCredits: '0.10x', factor: 0.1 }, modelIds: ['glm-5.2'] },
        ],
      } })
      : jsonResponse({ data: {
        agents: [{ name: 'cli', models: ['auto', 'hy4-preview'] }],
        models: [{ id: 'hy4-preview', name: 'Hy4 Preview', maxInputTokens: 200000, maxOutputTokens: 32000, supportsImages: true, credits: 'x0.29' }],
      } }))
    const models = await oauth.fetchModels({ access_token: 'tok', refresh_token: 'r', domain: '' }, fetcher, undefined, CODEBUDDY)
    assert.deepEqual(models.map(model => model.id), ['hy4-preview', 'hy4-preview-f', 'glm-5.2', 'hy3'], 'the union of both endpoints, primary order kept')
    assert.deepEqual(models[0], { id: 'hy4-preview', name: 'Hy4 Preview', contextWindow: 200000, maxOutputTokens: 32000, supportsImages: true, creditsRate: 'x0.29', agentReferenced: true }, 'the primary endpoint wins for a shared id')
    assert.equal(models[1].discountedCreditsRate, '免费', 'a limited-time free promotion is shown as free')
    assert.equal(models[1].agentReferenced, true, 'a variant only /v3/config lists is kept because an agent references it')
    assert.equal(models[2].discountedCreditsRate, 'x0.50', 'promotion rates use the trailing-x form')
    assert.equal(models[3].discountedCreditsRate, undefined, 'an expired promotion is not shown')
  }],
  ['models: an unusable answer yields the built-in list, never an error', async () => {
    assert.deepEqual(await oauth.fetchModels({ access_token: 'tok', refresh_token: 'r', domain: '' }, async () => jsonResponse({ code: 401 }, 401)), [])
    assert.deepEqual(await oauth.fetchModels({ access_token: 'tok', refresh_token: 'r', domain: '' }, async () => new Response('<html>login</html>', { status: 200 })), [])
    assert.deepEqual(await oauth.fetchModels({ access_token: 'tok', refresh_token: 'r', domain: '' }, async () => { throw new TypeError('fetch failed') }), [])
    assert.deepEqual(await oauth.fetchModels({ access_token: '', refresh_token: '', domain: '' }, async () => { throw new Error('must not be called') }), [], 'no token, no request')
  }],
  ['createPoolRefresh renews the account the pool hands out', async () => {
    const calls = []
    const pool = fakePool([{ id: 'buddy-b', provider: 'buddy', credentialRef: 'BUDDY_ACCOUNT_B', accessToken: 'tok-b', enabled: true }])
    const refresh = createPoolRefresh(pool, 'buddy', {
      refreshAccountCredential: async (...args) => calls.push(['account', ...args]),
      refresh: async () => calls.push(['default']),
    })
    await refresh()
    assert.deepEqual(calls, [['account', 'BUDDY_ACCOUNT_B', pool, 'buddy-b']])
    calls.length = 0
    await createPoolRefresh(fakePool(), 'buddy', { refreshAccountCredential: async () => calls.push(['account']), refresh: async () => calls.push(['default']) })()
    assert.deepEqual(calls, [['default']], 'with an empty pool the single-credential path is used')
  }],
  ['nothing reaches the global fetch when a fetcher is injected', async () => {
    const saved = globalThis.fetch
    let touched = 0
    globalThis.fetch = async () => { touched += 1; throw new Error('global fetch must not be used') }
    try {
      const flow = await oauth.runBuddyLoginFlow({
        fetcher: async url => (url.includes('/auth/token?') ? jsonResponse(readyToken) : jsonResponse({ data: { uid: 'u', type: 'personal' } })),
        state: 's', pollIntervalMs: 1,
      })
      assert.equal(credentialOf(flow.access).user_id, 'u')
      assert.equal(touched, 0)
    } finally {
      globalThis.fetch = saved
    }
  }],
])

/** The `exp` claim of a fixture token, in milliseconds: expiry is whole seconds, so read it rather than recompute it. */
function expMs(token) {
  const [, payload] = token.split('.')
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).exp * 1000
}
