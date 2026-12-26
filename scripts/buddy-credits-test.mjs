// Tencent CodeBuddy / WorkBuddy International credits: check-in, balance and the
// balance-based account choice, entirely offline. No credential value is printed.
//
//     node scripts/buddy-credits-test.mjs
import assert from 'node:assert/strict'
import { fakeContext, fakePool, jsonResponse, load, runChecks } from './lib/buddy-test-kit.mjs'

const credits = await load('buddy-credits')
const rank = await load('buddy-balance-rank')
const { BuddyBalanceSelector, BUDDY_BALANCE_CACHE_TTL_MS, BUDDY_BALANCE_ERROR_CACHE_TTL_MS, pickBuddyAccount } = await load('buddy-balance-selector')
const { CODEBUDDY, WORKBUDDY } = await load('buddy-product')

const DAY = 24 * 60 * 60 * 1000
const TIER = rank.BUDDY_BALANCE_TIER
const enterprise = { access_token: 'tok-1', refresh_token: 'refresh-1', domain: '', user_id: 'u-1', enterprise_id: 'ent-1' }
const plain = { access_token: 'tok-2', refresh_token: 'refresh-2', domain: '' }
const accountOf = id => ({ id, credentialRef: `BUDDY_ACCOUNT_${id.toUpperCase()}` })

/** Record every request a stand-in fetcher sees. */
function recorder(respond) {
  const calls = []
  const fetcher = async (url, init) => {
    const headers = new Headers(init.headers)
    calls.push({ url, method: init.method, body: init.body, headers, signal: init.signal })
    return respond ? respond(url, headers) : jsonResponse({ code: 0, data: {} })
  }
  return { calls, fetcher }
}
/** A Tencent billing package; `DeductionEndTime` is a millisecond timestamp. */
const pkg = overrides => ({ PackageName: 'Bonus', CapacityUnit: 'credit', Status: 1, CycleCapacityRemain: 100, CycleCapacitySize: 200, CycleCapacityUsed: 100, ...overrides })
/** A billing answer in the upstream envelope. */
const balanceResponse = (...accounts) => jsonResponse({ code: 0, data: { Response: { Data: { Accounts: accounts } } } })
/** A parsed balance, for the pure ranking helpers and for an injected lookup. */
function credit(remaining, deductionEndTime, active = true) {
  return {
    name: 'p', unit: 'credit', remaining, total: remaining, used: 0, active, cycleStartTime: '', cycleEndTime: '', expiredTime: '',
    ...deductionEndTime === undefined ? {} : { deductionEndTime },
  }
}
const balanceOf = (...packages) => ({ total: 0, expiredTotal: 0, packages })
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

await runChecks('buddy-credits', [
  ['each billing request is a POST to the product endpoint with the product identity', async () => {
    for (const product of [CODEBUDDY, WORKBUDDY]) {
      const { calls, fetcher } = recorder()
      await credits.fetchCheckinStatus(enterprise, product, fetcher)
      await credits.claimDailyCheckin(enterprise, product, fetcher)
      await credits.fetchCreditBalance(enterprise, product, fetcher)
      assert.deepEqual(calls.map(call => call.url), [
        `${product.endpoint}/v2/billing/meter/checkin-activity-status`,
        `${product.endpoint}/v2/billing/meter/daily-checkin`,
        `${product.endpoint}/v2/billing/meter/get-user-resource`,
      ])
      for (const call of calls) {
        assert.equal(call.method, 'POST')
        assert.equal(call.body, '{}')
        assert.equal(call.headers.get('authorization'), 'Bearer tok-1')
        assert.equal(call.headers.get('accept'), 'application/json')
        assert.equal(call.headers.get('content-type'), 'application/json')
        assert.equal(call.headers.get('x-domain'), product.apiDomain)
        assert.equal(call.headers.get('x-product'), 'SaaS', 'X-Product is the deployment type, shared by both products')
        assert.equal(call.headers.get('x-product-code'), product.productCode)
        assert.equal(call.headers.get('x-user-id'), 'u-1')
        assert.equal(call.headers.get('x-enterprise-id'), 'ent-1')
        assert.equal(call.headers.get('x-tenant-id'), 'ent-1')
        assert.equal(call.headers.get('user-agent'), product.userAgent)
        assert.equal(call.headers.get('x-refresh-token'), null, 'billing never carries the refresh token')
        assert.equal(call.signal instanceof AbortSignal, true, 'each request carries its own timeout')
      }
    }
  }],
  ['account identity headers are omitted, not sent empty, when the credential has none', async () => {
    const { calls, fetcher } = recorder()
    await credits.fetchCreditBalance(plain, CODEBUDDY, fetcher)
    for (const name of ['x-user-id', 'x-enterprise-id', 'x-tenant-id']) assert.equal(calls[0].headers.get(name), null, name)
  }],
  ['check-in status: the snake_case activity fields are read', async () => {
    const { fetcher } = recorder(() => jsonResponse({ code: 0, data: {
      active: true, today_checked_in: false, streak_days: 3, daily_credit: 100, today_credit: 120, is_streak_day: true,
      total_credits: 300, checkin_dates: ['2026-12-10', '2026-12-11', 7, null], activity_name: '每日签到', theme_name: 'winter', end_time: '2026-12-31 23:59:59',
    } }))
    assert.deepEqual(await credits.fetchCheckinStatus(enterprise, CODEBUDDY, fetcher), {
      active: true, todayCheckedIn: false, streakDays: 3, dailyCredit: 100, todayCredit: 120, isStreakDay: true,
      totalCredits: 300, checkinDates: ['2026-12-10', '2026-12-11'], activityName: '每日签到', themeName: 'winter', endTime: '2026-12-31 23:59:59',
    })
  }],
  ['check-in status and balance: anything but a clean `code: 0` answer is "unknown", never an error', async () => {
    const unknown = [
      ['business error code', () => jsonResponse({ code: 1003, msg: 'activity ended' })],
      ['data missing', () => jsonResponse({ code: 0 })],
      ['data null', () => jsonResponse({ code: 0, data: null })],
      ['not an object', () => jsonResponse([1, 2])],
      ['HTML error page', () => new Response('<html>login</html>', { status: 200 })],
      ['HTTP 401 with HTML', () => new Response('<html>sign in</html>', { status: 401 })],
      ['network failure', () => { throw new TypeError('fetch failed') }],
    ]
    for (const [label, respond] of unknown) {
      assert.equal(await credits.fetchCheckinStatus(enterprise, CODEBUDDY, async () => respond()), null, label)
      assert.equal(await credits.fetchCreditBalance(enterprise, CODEBUDDY, async () => respond()), null, label)
    }
  }],
  ['daily check-in: a claim reports the credited amount and streak', async () => {
    const claimed = await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code: 0, data: { credit: 100, streak_days: 4, is_streak_day: true, message: '到账可能有延迟' } }))
    assert.deepEqual(claimed, { kind: 'claimed', credit: 100, streakDays: 4, isStreakDay: true, delayedMessage: '到账可能有延迟' })
    const bare = await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code: 0, data: { credit: 50.5, streak_days: 1 } }))
    assert.deepEqual(bare, { kind: 'claimed', credit: 50.5, streakDays: 1, isStreakDay: false }, 'no message field, no delayedMessage')
  }],
  ['daily check-in: already claimed and no-qualification are outcomes, not failures', async () => {
    for (const code of [10001, 1001]) {
      assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code, msg: '今日已领取' })),
        { kind: 'already-claimed', message: '今日已领取' }, `code ${code}`)
      assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code })),
        { kind: 'already-claimed', message: '今天已签到' }, `code ${code} without a message`)
    }
    for (const code of [1002, 1003]) {
      assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code, msg: '无资格' })),
        { kind: 'inactive', message: '无资格' }, `code ${code}`)
      assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code })),
        { kind: 'inactive', message: '当前无领取资格' }, `code ${code} without a message`)
    }
  }],
  ['daily check-in: real failures say why, without inventing a success', async () => {
    assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code: 500, msg: 'server busy' })),
      { kind: 'failed', code: 500, message: '领取失败（业务码 500）：server busy' }, 'the business code travels with the reason')
    assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code: 500 })),
      { kind: 'failed', code: 500, message: '领取失败（业务码 500）' })
    assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse({ code: 0 })),
      { kind: 'failed', code: 0, message: '领取响应缺少 data 字段' }, 'code 0 without data is not a claim')
    assert.match((await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => new Response('<html>sign in</html>', { status: 401 }))).message, /凭据已失效（HTTP 401）/)
    const html = await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => new Response('<html>  gateway\n error </html>', { status: 502 }))
    assert.deepEqual([html.kind, html.code], ['failed', -1])
    assert.match(html.message, /非 JSON 响应（HTTP 502）：<html> gateway error <\/html>/)
    const offline = await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => { throw new TypeError('fetch failed') })
    assert.deepEqual([offline.kind, offline.code, offline.message], ['failed', -1, 'fetch failed'])
    assert.deepEqual(await credits.claimDailyCheckin(enterprise, CODEBUDDY, async () => jsonResponse('null')),
      { kind: 'failed', code: -1, message: '请求失败或响应无法解析' })
  }],
  ['balance: packages are parsed, expired ones excluded from the usable total', async () => {
    const now = Date.now()
    const { fetcher } = recorder(() => balanceResponse(
      pkg({ PackageName: '每日签到', CycleCapacityRemainPrecise: '100.456', CycleCapacitySizePrecise: '200.5', CycleCapacityUsedPrecise: '100.044', ExpiredTime: '2099-01-01 00:00:00', CycleStartTime: '2026-12-01 00:00:00', CycleEndTime: '2026-12-31 00:00:00', DeductionEndTime: now + 5 * DAY }),
      pkg({ PackageName: '', SubProductName: '长期包', CapacityUnit: 'credits', CycleCapacityRemain: 40, CycleCapacitySize: 400, CycleCapacityUsed: 360, ExpiredTime: '2099-01-01 00:00:00' }),
      pkg({ PackageName: '', PackageCode: 'OLD-1', CapacityUnit: '', OriginUnit: 'token', Status: 3, CycleCapacityRemain: 7 }),
      pkg({ PackageName: '过期包', CycleCapacityRemain: 3, ExpiredTime: '2001-01-01 00:00:00' }),
      pkg({ PackageName: '扣减截止包', CycleCapacityRemain: 2, ExpiredTime: '2099-01-01 00:00:00', DeductionEndTime: now - 1000 }),
      pkg({ PackageName: '空包', CycleCapacityRemain: 0 }),
      'not an object',
    ))
    const balance = await credits.fetchCreditBalance(enterprise, CODEBUDDY, fetcher)
    assert.equal(balance.total, 140.46, 'only active packages count')
    assert.equal(balance.expiredTotal, 12, 'expired and cut-off packages are reported separately')
    assert.deepEqual(balance.packages.map(entry => [entry.name, entry.unit, entry.active, entry.remaining]), [
      ['每日签到', 'credit', true, 100.456],
      ['长期包', 'credits', true, 40],
      ['OLD-1', 'token', false, 7],
      ['过期包', 'credit', false, 3],
      ['扣减截止包', 'credit', false, 2],
      ['空包', 'credit', true, 0],
    ], 'the name falls back from PackageName to SubProductName to PackageCode, the unit from CapacityUnit to OriginUnit')
    assert.equal(balance.packages[0].total, 200.5)
    assert.equal(balance.packages[0].used, 100.044)
    assert.equal(balance.packages[0].cycleStartTime, '2026-12-01 00:00:00')
    assert.equal(balance.packages[0].cycleEndTime, '2026-12-31 00:00:00')
    assert.equal(balance.packages[0].expiredTime, '2099-01-01 00:00:00')
    assert.equal(balance.packages[0].deductionEndTime, now + 5 * DAY)
    assert.equal('deductionEndTime' in balance.packages[1], false, 'an absent cut-off time stays absent')
  }],
  ['balance: a malformed envelope is "unknown", never a zero balance', async () => {
    for (const body of [
      { code: 0 }, { code: 0, data: null }, { code: 0, data: { Response: {} } },
      { code: 0, data: { Response: { Data: {} } } }, { code: 0, data: { Response: { Data: { Accounts: 'x' } } } },
    ]) {
      assert.equal(await credits.fetchCreditBalance(enterprise, CODEBUDDY, async () => jsonResponse(body)), null, JSON.stringify(body))
    }
    assert.deepEqual(await credits.fetchCreditBalance(enterprise, CODEBUDDY, async () => balanceResponse()),
      { total: 0, packages: [], expiredTotal: 0 }, 'an account with no packages has a real, empty balance')
  }],
  ['the expiring window is 15 days unless the environment overrides it', async () => {
    assert.equal(rank.BUDDY_EXPIRING_WINDOW_DAYS, 15)
    assert.equal(rank.buddyExpiringWindowMs({}), 15 * DAY)
    assert.equal(rank.buddyExpiringWindowDays({ DSH_BUDDY_EXPIRING_WINDOW_DAYS: '30' }), 30)
    assert.equal(rank.buddyExpiringWindowDays({ DSH_BUDDY_EXPIRING_WINDOW_DAYS: ' 7 ' }), 7)
    assert.equal(rank.buddyExpiringWindowDays({ DSH_BUDDY_EXPIRING_WINDOW_DAYS: '0' }), 0, 'zero is a valid window: nothing counts as expiring')
    for (const raw of ['', 'abc', '-1', 'Infinity']) {
      assert.equal(rank.buddyExpiringWindowDays({ DSH_BUDDY_EXPIRING_WINDOW_DAYS: raw }), 15, JSON.stringify(raw))
    }
    assert.equal(await withEnv('DSH_BUDDY_EXPIRING_WINDOW_DAYS', '20', () => rank.buddyExpiringWindowDays()), 20, 'read from process.env by default')
  }],
  ['credits are split by when their package stops being deductible', () => {
    const now = 1_000_000_000_000
    const balance = {
      total: 0, expiredTotal: 0, packages: [
        credit(100.5, now + 5 * DAY),   // ends inside the window
        credit(40, now + 100 * DAY),    // ends far away
        credit(11, now + 15 * DAY),     // exactly at the window edge counts as permanent
        credit(8),                      // no cut-off time: permanent
        credit(5, now - DAY, false),      // already ended: inactive because it is marked so
        credit(0, now + DAY),           // nothing left
        credit(3, now + DAY, false),    // marked inactive
      ],
    }
    assert.deepEqual(rank.splitBuddyCreditsByExpiry(balance, now), { expiring: 100.5, permanent: 59 })
    assert.deepEqual(rank.splitBuddyCreditsByExpiry(balance, now, 3 * DAY), { expiring: 0, permanent: 159.5 }, 'a shorter window moves the 5-day package to permanent')
    assert.equal(rank.splitBuddyCreditsByExpiry(null, now), undefined)
    assert.equal(rank.splitBuddyCreditsByExpiry(undefined, now), undefined)
  }],
  ['an account is ranked expiring credits first, then permanent, then none', () => {
    assert.deepEqual(TIER, { expiring: 0, permanent: 1, none: 2 })
    assert.equal(rank.buddyBalanceTier({ expiringBalance: 1, permanentBalance: 9 }), TIER.expiring)
    assert.equal(rank.buddyBalanceTier({ permanentBalance: 9 }), TIER.permanent)
    assert.equal(rank.buddyBalanceTier({ permanentBalance: 9 }, { allowPermanent: false }), TIER.none, 'a permanent-only account is not a choice while permanent credits are locked')
    assert.equal(rank.buddyBalanceTier({ expiringBalance: 1 }, { allowPermanent: false }), TIER.expiring)
    for (const empty of [{}, { expiringBalance: 0, permanentBalance: 0 }, { expiringBalance: -1, permanentBalance: Number.NaN }, { unknownBalance: 5 }]) {
      assert.equal(rank.buddyBalanceTier(empty), TIER.none)
    }
    assert.equal(rank.buddyTierUsable(TIER.expiring), true)
    assert.equal(rank.buddyTierUsable(TIER.permanent), true)
    assert.equal(rank.buddyTierUsable(TIER.none), false)
    const row = (id, balance = {}) => ({ id, ...balance })
    assert.deepEqual(
      rank.rankBuddyAccountsByBalance([
        row('none-1'), row('perm', { permanentBalance: 10 }), row('exp-2', { expiringBalance: 2 }), row('none-2'), row('exp-1', { expiringBalance: 50 }),
      ]).map(entry => entry.id),
      ['exp-2', 'exp-1', 'perm', 'none-1', 'none-2'], 'ties keep the pool order; the amount does not decide')
  }],
  ['the balance summary names both kinds of credits', () => {
    assert.equal(rank.describeBuddyCreditSplit(undefined), '余额查询失败')
    assert.equal(rank.describeBuddyCreditSplit({ expiring: 0, permanent: 0 }), '无可用积分')
    assert.equal(rank.describeBuddyCreditSplit({ expiring: 100.456, permanent: 40 }), '15 天内到期 100.46 · 永久 40')
    assert.equal(rank.describeBuddyCreditSplit({ expiring: 0, permanent: 12.5 }, 30), '30 天内到期 0 · 永久 12.5')
  }],
  ['the shared credit helpers are re-exported for the claim summary', () => {
    assert.equal(credits.normalizeCreditUnit('credits'), 'credit')
    assert.equal(credits.normalizeCreditUnit('token'), 'token')
    assert.equal(credits.claimUnitOf(undefined), 'credit')
    assert.equal(credits.claimUnitLabel('token'), 'Token')
    assert.equal(credits.claimUnitLabel('credit'), '积分')
    assert.equal(credits.formatCreditAmount(100), '100')
    assert.equal(credits.formatCreditAmount(100.456), '100.46')
    assert.equal(credits.formatClaimGains({ credit: 100, token: 2000 }), '+2.00KToken, +100积分', 'tokens first, thousands abbreviated')
    assert.equal(credits.formatClaimGains({ credit: 100, token: 1500000 }), '+1.50MToken, +100积分')
    assert.equal(credits.formatClaimGains({ credit: 100, token: 480 }), '+480Token, +100积分')
    assert.equal(credits.formatClaimGains({}), null)
    assert.equal(credits.formatClaimGains(undefined), null)
  }],
  ['the selector prefers expiring credits whatever order the pool hands over', async () => {
    const table = { a: credit(100.5, Date.now() + 5 * DAY), b: credit(500, Date.now() + 400 * DAY) }
    const seen = []
    const selector = new BuddyBalanceSelector({
      product: CODEBUDDY,
      // The last letter of the ref is the account: `BUDDY_ACCOUNT_A` → `a`.
      resolveCredential: async ref => ({ ...plain, access_token: ref.slice(-1).toLowerCase() }),
      fetchBalance: async (cred, product) => { seen.push([cred.access_token, product.id]); return balanceOf(table[cred.access_token]) },
    })
    const b = accountOf('b')
    const a = accountOf('a')
    const picked = await selector.select([b, a], { allowPermanent: true })
    assert.equal(picked.ok, true)
    assert.equal(picked.account.id, 'a')
    assert.equal(picked.balance.ok, true)
    assert.equal(picked.balance.tier, TIER.expiring)
    assert.deepEqual([picked.balance.expiringBalance, picked.balance.permanentBalance], [100.5, 0])
    assert.deepEqual(picked.balance.split, { expiring: 100.5, permanent: 0 })
    assert.deepEqual(seen, [['b', 'buddy'], ['a', 'buddy']], 'each account is looked up with its own credential')
    assert.equal((await selector.select([b])).balance.tier, TIER.permanent)
  }],
  ['with permanent credits locked, a permanent-only account is not a choice', async () => {
    const table = { exp: credit(10, Date.now() + DAY), perm: credit(500, Date.now() + 400 * DAY), empty: credit(0) }
    const tokenOf = { BUDDY_ACCOUNT_EXP: 'exp', BUDDY_ACCOUNT_PERM: 'perm', BUDDY_ACCOUNT_EMPTY: 'empty' }
    const selector = new BuddyBalanceSelector({
      product: CODEBUDDY,
      resolveCredential: async ref => ({ ...plain, access_token: tokenOf[ref] ?? 'unmapped' }),
      fetchBalance: async cred => (table[cred.access_token] === undefined ? null : balanceOf(table[cred.access_token])),
    })
    const picked = await selector.select([accountOf('perm'), accountOf('empty'), accountOf('exp')], { allowPermanent: false })
    assert.equal(picked.ok, true)
    assert.equal(picked.account.id, 'exp')
    assert.deepEqual(await selector.select([accountOf('perm'), accountOf('empty')], { allowPermanent: false }),
      { ok: false, reason: { kind: 'exhausted' } })
    assert.equal((await selector.select([accountOf('perm')], { allowPermanent: true })).account.id, 'perm', 'the same account is a choice again once unlocked')
    const unknown = await selector.select([accountOf('perm'), accountOf('missing')], { allowPermanent: false })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.reason.kind, 'unknown', 'a failed lookup is never reported as "out of credits"')
    assert.equal(unknown.reason.errors.length, 1)
    assert.match(unknown.reason.errors[0], /余额查询失败/)
  }],
  ['why a lookup failed is kept, and no balance is invented for it', async () => {
    const steps = [
      [async () => { throw new Error('store offline') }, /^读取凭据失败：store offline$/],
      [async () => undefined, /^凭据未配置或已失效$/],
    ]
    for (const [resolveCredential, expected] of steps) {
      const selector = new BuddyBalanceSelector({ product: CODEBUDDY, resolveCredential, fetchBalance: async () => { throw new Error('must not be called') } })
      const entry = await selector.balanceOf(accountOf('a'))
      assert.equal(entry.ok, false)
      assert.match(entry.error, expected)
      assert.equal(entry.tier, undefined)
      assert.equal(entry.expiringBalance, undefined)
    }
    const failing = [
      [async () => null, /^余额查询失败（凭据失效或响应异常）$/],
      [async () => { throw new Error('ECONNRESET') }, /^余额查询异常：ECONNRESET$/],
    ]
    for (const [fetchBalance, expected] of failing) {
      const selector = new BuddyBalanceSelector({ product: CODEBUDDY, resolveCredential: async () => plain, fetchBalance })
      const entry = await selector.balanceOf(accountOf('a'))
      assert.equal(entry.ok, false)
      assert.match(entry.error, expected)
    }
  }],
  ['a good balance is cached for a minute and a failed lookup for five seconds', async () => {
    let clock = 1_000_000_000
    let calls = 0
    const good = 'BUDDY_ACCOUNT_A'
    const bad = 'BUDDY_ACCOUNT_B'
    const selector = new BuddyBalanceSelector({
      product: CODEBUDDY,
      resolveCredential: async ref => ({ ...plain, access_token: ref }),
      fetchBalance: async cred => { calls += 1; return cred.access_token === good ? balanceOf(credit(100, clock + 5 * DAY)) : null },
      now: () => clock,
      ttlMs: 1000,
      errorTtlMs: 50,
    })
    const a = accountOf('a')
    const b = accountOf('b')
    assert.equal(BUDDY_BALANCE_CACHE_TTL_MS, 60_000)
    assert.equal(BUDDY_BALANCE_ERROR_CACHE_TTL_MS, 5_000)
    assert.equal((await selector.balanceOf(a)).ok, true)
    assert.equal((await selector.balanceOf(a)).ok, true)
    assert.equal(calls, 1, 'a good balance is reused')
    clock += 999
    await selector.balanceOf(a)
    assert.equal(calls, 1, '…until the TTL is about to pass')
    clock += 2
    await selector.balanceOf(a)
    assert.equal(calls, 2, '…and looked up again once it has')
    assert.equal((await selector.balanceOf(b)).ok, false)
    await selector.balanceOf(b)
    assert.equal(calls, 3, 'a failure is not retried at once')
    clock += 51
    await selector.balanceOf(b)
    assert.equal(calls, 4, '…but is retried soon, so a recovered account is picked up')
    selector.invalidate('a')
    await selector.balanceOf(a)
    assert.equal(calls, 5, 'one account can be forced to refresh')
    await selector.balanceOf(b)
    assert.equal(calls, 5, '…without touching the others')
    selector.invalidate()
    await selector.balanceOf(a)
    await selector.balanceOf(b)
    assert.equal(calls, 7, 'or everything at once')
  }],
  ['the split follows the configured window', async () => {
    const make = deps => new BuddyBalanceSelector({
      product: CODEBUDDY, resolveCredential: async () => plain,
      fetchBalance: async () => balanceOf(credit(50, Date.now() + 10 * DAY)), ...deps,
    })
    assert.equal((await make({ windowMs: 15 * DAY }).select([accountOf('a')])).balance.tier, TIER.expiring)
    assert.equal((await make({ windowMs: 5 * DAY }).select([accountOf('a')])).balance.tier, TIER.permanent)
    const fromEnv = () => make({}).select([accountOf('a')])
    assert.equal((await withEnv('DSH_BUDDY_EXPIRING_WINDOW_DAYS', '7', fromEnv)).balance.tier, TIER.permanent, 'a 7-day window leaves a 10-day package permanent')
    assert.equal((await fromEnv()).balance.tier, TIER.expiring, 'the default 15-day window counts it as expiring')
  }],
  ['without a balance stand-in the selector calls the billing endpoint itself', async () => {
    const { calls, fetcher } = recorder(() => balanceResponse(pkg({ DeductionEndTime: Date.now() + 2 * DAY })))
    const selector = new BuddyBalanceSelector({ product: WORKBUDDY, resolveCredential: async () => ({ ...plain, access_token: 'tok-wb' }), fetcher })
    const picked = await selector.select([{ id: 'w', credentialRef: 'WORKBUDDY_ACCOUNT_W' }])
    assert.equal(picked.account.id, 'w')
    assert.equal(picked.balance.tier, TIER.expiring)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${WORKBUDDY.endpoint}/v2/billing/meter/get-user-resource`)
    assert.equal(calls[0].headers.get('authorization'), 'Bearer tok-wb')
  }],
  ['pickBuddyAccount resolves the chosen account and skips one whose credential is gone', async () => {
    const table = { a: credit(100, Date.now() + DAY), b: credit(50, Date.now() + 2 * DAY), perm: credit(9, Date.now() + 400 * DAY) }
    const tokenOf = { BUDDY_ACCOUNT_A: 'a', BUDDY_ACCOUNT_B: 'b', BUDDY_ACCOUNT_PERM: 'perm' }
    const resolveCredential = async ref => ({ ...plain, access_token: tokenOf[ref] })
    const selector = new BuddyBalanceSelector({
      product: CODEBUDDY, resolveCredential, fetchBalance: async cred => balanceOf(table[cred.access_token]),
    })
    // The credential of the best account disappears between its balance lookup and the pick.
    const lostAtPick = async ref => (ref === 'BUDDY_ACCOUNT_A' ? undefined : resolveCredential(ref))
    const first = await pickBuddyAccount(selector, [accountOf('a'), accountOf('b')], { allowPermanent: true, resolveCredential: lostAtPick })
    assert.equal(first.kind, 'account')
    assert.equal(first.account.id, 'b', 'the best account has no credential, so the next one is used')
    assert.equal(first.credential.access_token, 'b')
    assert.equal(first.balance.tier, TIER.expiring)
    assert.deepEqual([...first.tried], ['a'])
    const none = await pickBuddyAccount(selector, [accountOf('a')], { allowPermanent: true, resolveCredential: lostAtPick })
    assert.equal(none.kind, 'exhausted')
    assert.deepEqual([...none.tried], ['a'])
    const locked = await pickBuddyAccount(selector, [accountOf('perm')], { allowPermanent: false, resolveCredential })
    assert.deepEqual([locked.kind, [...locked.tried], locked.reason], ['locked', [], { kind: 'exhausted' }])
    const empty = await pickBuddyAccount(selector, [], { allowPermanent: false, resolveCredential })
    assert.deepEqual([empty.kind, empty.tried.size, empty.reason], ['locked', 0, undefined], 'an empty candidate list never asks the selector, so it carries no reason')
  }],
  ['when nothing ranks, the normal pool order decides, so a balance never blocks an account', async () => {
    const selector = new BuddyBalanceSelector({ product: CODEBUDDY, resolveCredential: async () => plain, fetchBalance: async () => balanceOf() })
    const picked = await pickBuddyAccount(selector, [accountOf('c')], { allowPermanent: true, resolveCredential: async () => plain })
    assert.equal(picked.kind, 'account', 'free models and gift quotas still work on an account showing no credits')
    assert.equal(picked.balance.tier, TIER.none)
  }],
  ['a rejected credential is told apart from every other kind of failure', async () => {
    const stale = { ...plain, access_token: 'stale-token' }
    const rejected = [
      ['HTTP 401 error page', () => new Response('<html>sign in</html>', { status: 401 })],
      ['HTTP 403 error page', () => new Response('<html>denied</html>', { status: 403 })],
      ['body code 401', () => jsonResponse({ code: 401, msg: 'token expired' })],
      ['body code 403', () => jsonResponse({ code: 403, msg: 'forbidden' })],
    ]
    for (const [label, respond] of rejected) {
      const status = await credits.fetchCheckinStatusDetailed(stale, CODEBUDDY, async () => respond())
      const balance = await credits.fetchCreditBalanceDetailed(stale, CODEBUDDY, async () => respond())
      const claim = await credits.claimDailyCheckinDetailed(stale, CODEBUDDY, async () => respond())
      assert.deepEqual([status.rejected, balance.rejected, claim.rejected], [true, true, true], label)
      assert.deepEqual([status.status, balance.balance, claim.outcome.kind], [null, null, 'failed'], label)
      assert.ok(status.error && balance.error && claim.error, `${label}: each carries a reason`)
    }
    const other = [
      ['HTTP 404 error page', () => new Response('<html>not found</html>', { status: 404 })],
      ['HTTP 502 error page', () => new Response('<html>bad gateway</html>', { status: 502 })],
      ['gateway business code', () => jsonResponse({ code: 500, msg: 'backend error' })],
      ['network failure', () => { throw new TypeError('fetch failed') }],
    ]
    for (const [label, respond] of other) {
      const results = [
        await credits.fetchCheckinStatusDetailed(stale, CODEBUDDY, async () => respond()),
        await credits.fetchCreditBalanceDetailed(stale, CODEBUDDY, async () => respond()),
        await credits.claimDailyCheckinDetailed(stale, CODEBUDDY, async () => respond()),
      ]
      for (const result of results) assert.equal(result.rejected, undefined, `${label}: a new token would not help`)
    }
  }],
  ['a failed lookup says why', async () => {
    const stale = { ...plain, access_token: 'stale-token' }
    const { fetchCheckinStatusDetailed: statusOf, fetchCreditBalanceDetailed: balanceOf } = credits
    assert.equal((await statusOf(stale, CODEBUDDY, async () => jsonResponse({ code: 1003, msg: 'activity ended' }))).error, '签到活动状态查询失败（业务码 1003）：activity ended')
    assert.equal((await balanceOf(stale, CODEBUDDY, async () => jsonResponse({ code: 500, msg: 'backend error' }))).error, '余额查询失败（业务码 500）：backend error')
    assert.equal((await balanceOf(stale, CODEBUDDY, async () => jsonResponse({ code: 500 }))).error, '余额查询失败（业务码 500）')
    assert.equal((await balanceOf(stale, CODEBUDDY, async () => jsonResponse({ code: 0, data: { Response: { Data: {} } } }))).error, '余额响应缺少 Response.Data.Accounts 字段')
    assert.equal((await statusOf(stale, CODEBUDDY, async () => jsonResponse({ code: 0 }))).error, '签到活动状态响应缺少 data 字段')
    assert.equal((await balanceOf(stale, CODEBUDDY, async () => new Response('<html>  bad gateway </html>', { status: 502 }))).error, '服务端返回了非 JSON 响应（HTTP 502）：<html> bad gateway </html>')
    assert.equal((await balanceOf(stale, CODEBUDDY, async () => jsonResponse('null'))).error, '请求失败或响应无法解析')
    assert.equal((await balanceOf(stale, CODEBUDDY, async () => { throw new TypeError('fetch failed') })).error, 'fetch failed')
    assert.equal((await statusOf(stale, CODEBUDDY, async () => new Response('<html>x</html>', { status: 401 }))).error, '凭据已失效（HTTP 401），请重新登录该账号')
    const good = await balanceOf({ ...stale, access_token: 'ok' }, CODEBUDDY, recorder(() => balanceResponse(pkg())).fetcher)
    assert.deepEqual([good.balance?.total, good.error, good.rejected], [100, undefined, undefined], 'a good answer has no reason and no rejection')
    assert.deepEqual([CODEBUDDY.hasCheckin, WORKBUDDY.hasCheckin], [true, false], 'only CodeBuddy has the check-in endpoints')
  }],
  ['a rejected token is renewed once and the same request is retried', async () => {
    const stale = { ...plain, access_token: 'stale' }
    const fresh = { ...plain, access_token: 'fresh' }
    const ask = (renew, answers) => credits.withCredentialRenewal(stale,
      async (current) => answers[current.access_token] ?? { error: 'unknown token' }, renew)
    // Not rejected: the renewal is never consulted, even when the lookup failed.
    let renewals = 0
    const counting = async () => { renewals += 1; return fresh }
    assert.deepEqual(await ask(counting, { stale: { error: 'fetch failed' } }), { error: 'fetch failed' })
    assert.deepEqual(await ask(counting, { stale: { balance: { total: 1 } } }), { balance: { total: 1 } })
    assert.equal(renewals, 0)
    // Rejected and the renewal works: the answer is the retried one, as if nothing had happened.
    const recovered = await ask(counting, {
      stale: { balance: null, error: '凭据已失效（HTTP 401），请重新登录该账号', rejected: true },
      fresh: { balance: { total: 42 } },
    })
    assert.equal(renewals, 1)
    assert.deepEqual(recovered, { balance: { total: 42 } })
    // Rejected again after a successful renewal: say so, because the token is not the problem.
    assert.deepEqual(await ask(async () => fresh, {
      stale: { status: null, error: '凭据已失效（HTTP 403），请重新登录该账号', rejected: true },
      fresh: { status: null, error: '凭据已失效（HTTP 403），请重新登录该账号', rejected: true },
    }), { status: null, error: '已自动续期，但仍被服务端拒绝：凭据已失效（HTTP 403），请重新登录该账号', rejected: true })
    // A renewal that ran into some other failure reports that failure as it is.
    assert.deepEqual(await ask(async () => fresh, {
      stale: { balance: null, error: '凭据已失效（HTTP 401），请重新登录该账号', rejected: true },
      fresh: { balance: null, error: 'fetch failed' },
    }), { balance: null, error: 'fetch failed' })
  }],
  ['when the renewal cannot save the account, the reason says what to do', async () => {
    const stale = { ...plain, access_token: 'stale' }
    const first = { balance: null, error: '凭据已失效（HTTP 401），请重新登录该账号', rejected: true }
    const run = renew => credits.withCredentialRenewal(stale, async () => first, renew)
    const dead = new Error('HTTP 401')
    dead.name = 'RefreshTokenExpiredError'
    let attempts = 0
    const result = await run(async () => { attempts += 1; throw dead })
    assert.equal(attempts, 1, 'the renewal is tried exactly once')
    assert.deepEqual(result, { balance: null, rejected: true, error: '令牌已被服务端拒绝，自动续期未成功（refresh token 已失效）。请在 Channel Pack 重新登录该账号' })
    assert.match((await run(async () => { throw new Error('凭据未配置') })).error, /自动续期未成功（凭据未配置）。请在 Channel Pack 重新登录该账号$/)
    assert.match((await run(async () => undefined)).error, /自动续期未成功（续期后读不到新凭据）。请在 Channel Pack 重新登录该账号$/)
    assert.equal((await run(async () => { throw 'boom' })).error.includes('（boom）'), true, 'a non-Error rejection is still described')
  }],
  ['four accounts: every lookup is read-only and carries its own token', async () => {
    const now = Date.now()
    const ids = ['a', 'b', 'c', 'd']
    const rows = ids.map(id => ({ id: `buddy-${id}`, provider: 'buddy', credentialRef: `BUDDY_ACCOUNT_${id.toUpperCase()}`, accessToken: `token-${id}`, enabled: true, refreshable: true }))
    const { ctx, creds, writes } = fakeContext(rows.map(row => [row.credentialRef, { value: JSON.stringify({ access_token: row.accessToken, refresh_token: `refresh-${row.id}`, domain: '' }) }]))
    const before = new Map([...creds].map(([ref, entry]) => [ref, entry.value]))
    const answers = {
      'Bearer token-a': () => balanceResponse(pkg({ CycleCapacityRemain: 100, DeductionEndTime: now + 5 * DAY })),
      'Bearer token-b': () => balanceResponse(pkg({ CycleCapacityRemain: 500, DeductionEndTime: now + 400 * DAY })),
      'Bearer token-c': () => balanceResponse(),
      'Bearer token-d': () => jsonResponse({ code: 500, msg: 'backend error' }),
    }
    const { calls, fetcher } = recorder((url, headers) => answers[headers.get('authorization')]?.() ?? jsonResponse({ code: 404 }, 404))
    const pool = fakePool(rows)
    const resolveCredential = async ref => {
      const entry = await ctx.credentials.resolve(ref)
      return entry === undefined ? undefined : JSON.parse(entry.value)
    }
    const selector = new BuddyBalanceSelector({ product: CODEBUDDY, resolveCredential, fetcher })
    const candidates = rows.map(row => ({ id: row.id, credentialRef: row.credentialRef }))
    const picked = await pickBuddyAccount(selector, [candidates[1], candidates[2], candidates[3], candidates[0]], { allowPermanent: false, resolveCredential })
    assert.equal(picked.kind, 'account')
    assert.equal(picked.account.id, 'buddy-a', 'the one account with expiring credits is chosen from any order')
    assert.equal(picked.credential.access_token, 'token-a')
    assert.deepEqual([...picked.tried], [])
    assert.equal(calls.length, 4, 'one balance request per account')
    assert.deepEqual(calls.map(call => call.headers.get('authorization')), ['Bearer token-b', 'Bearer token-c', 'Bearer token-d', 'Bearer token-a'])
    for (const call of calls) assert.equal(call.headers.get('x-refresh-token'), null)
    assert.deepEqual(writes, [], 'choosing an account writes nothing')
    for (const [ref, value] of before) assert.equal(creds.get(ref).value, value, `${ref} is untouched`)
    assert.deepEqual(pool.updates, [])
    assert.deepEqual(pool.marks, [])
  }],
  ['each product has its own selector cache', async () => {
    const { calls, fetcher } = recorder(() => balanceResponse(pkg({ DeductionEndTime: Date.now() + DAY })))
    const account = { id: 'shared-id', credentialRef: 'REF' }
    const buddy = new BuddyBalanceSelector({ product: CODEBUDDY, resolveCredential: async () => plain, fetcher })
    const workbuddy = new BuddyBalanceSelector({ product: WORKBUDDY, resolveCredential: async () => plain, fetcher })
    await buddy.select([account])
    await buddy.select([account])
    assert.equal(calls.length, 1, 'cached within one product')
    await workbuddy.select([account])
    assert.equal(calls.length, 2, 'not shared across products')
    assert.equal(calls[0].url.startsWith(CODEBUDDY.endpoint), true)
    assert.equal(calls[1].url.startsWith(WORKBUDDY.endpoint), true)
  }],
])
