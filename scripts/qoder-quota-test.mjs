// Lock the Qoder quota-code classification.
//
// Measured (2026-11-07, real account): an exhausted Qoder account answers
//   qoder: {"pricingUrl":"https://qoder.com/pricing?client=qoder"} (112/model_error)
// The adapter only recognised code 110, so this surfaced as a plain error and the
// quota path (mark account + rotate to the next one) never ran — the user kept
// hitting the dead account.
//
// This fixes the contract: both 110 (legacy) and 112 (current) mean "this account has
// no quota for this model", and a body that carries `pricingUrl` is equivalent even
// when no code is present in the text.
import assert from 'node:assert/strict'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const srcDir = path.join(here, '..', 'vendor', 'channel-pack', 'src')

registerHooks({
  resolve(specifier, context, next) {
    const parent = (context.parentURL ?? '').replaceAll('\\', '/')
    if (specifier.endsWith('.js') && parent.includes('/channel-pack/src/')) {
      const resolved = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier.replace(/\.js$/, '.ts'))
      if (resolved.startsWith(srcDir) && fs.existsSync(resolved)) {
        return { url: pathToFileURL(resolved).href, shortCircuit: true }
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.ts')) {
      const text = fs.readFileSync(fileURLToPath(url), 'utf8')
      return { format: 'module', source: stripTypeScriptTypes(text, { mode: 'transform' }), shortCircuit: true }
    }
    return next(url, context)
  },
})

const mod = await import(pathToFileURL(path.join(srcDir, 'model-queue.ts')).href)
const isBilling = mod.isBillingBusinessCode
const looksLikeBilling = mod.looksLikeBillingError
assert.equal(typeof isBilling, 'function')

// ── 业务码 ────────────────────────────────────────────────────────────────
assert.equal(isBilling('110'), true, 'legacy code 110 stays recognised')
assert.equal(isBilling(110), true, 'legacy code 110 as number')
assert.equal(isBilling('112'), true, 'code 112 (current quota code) must be recognised')
assert.equal(isBilling(112), true, 'code 112 as number')
assert.equal(isBilling('112/model_error'), true, 'the compound form seen in the wild')
assert.equal(isBilling('111'), false, 'unrelated codes are not quota')
assert.equal(isBilling(undefined), false, 'missing code is not quota')
assert.equal(isBilling(''), false, 'empty code is not quota')
console.log('ok  business codes: 110 and 112 both classify as quota')

// ── 响应体文案 ────────────────────────────────────────────────────────────
const bodies = [
  ['plain 112 envelope', '{"pricingUrl":"https://qoder.com/pricing?client=qoder"}', true],
  ['legacy billing text', '{"msg":"Billing daily count exceeded"}', true],
  ['daily count variant', '{"msg":"daily count exceeded"}', true],
  ['billing_error token', '{"error":"billing_error"}', true],
  // Must NOT fire: a normal answer that happens to mention pricing/balance.
  ['prose about pricing', '{"content":"You can check the pricing page for plan details."}', false],
  ['balance prose', '{"content":"你的余额还剩 300 积分"}', false],
  ['unrelated error', '{"code":500,"msg":"internal error"}', false],
  ['empty body', '', false],
]

let failed = 0
for (const [name, body, expected] of bodies) {
  const actual = looksLikeBilling(body)
  const ok = actual === expected
  if (!ok) failed += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual} (want ${expected})`)
}

assert.equal(failed, 0, 'billing-text classification regressions')
console.log('\nqoder-quota: all cases passed')
