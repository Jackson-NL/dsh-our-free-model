// Lock the policy-rejection predicate to every upstream wording we have seen.
//
// This predicate decides whether a 403 cools the account and rotates to the next
// one. Missing a wording means the pool's other accounts are never tried and the
// user only sees the raw English message, which is exactly the failure reported
// for "Illegal API invocation from an unapproved channel".
import assert from 'node:assert/strict'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const srcDir = path.join(here, '..', 'vendor', 'channel-pack', 'src')

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.js') && context.parentURL?.includes('/channel-pack/src/')) {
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

const { isContentRejectionForTest } = await import(pathToFileURL(path.join(srcDir, 'buddy-adapter.ts')).href)

const cases = [
  ['code 11140 numeric', '{"code":11140,"msg":"request illegal"}', true],
  ['code 11140 string', '{"code":"11140","msg":"request illegal"}', true],
  ['request illegal wording', '{"msg":"request illegal"}', true],
  ['safety review en', '{"displayMsg":{"en":"The content did not pass the safety review."}}', true],
  ['safety review zh', '{"displayMsg":{"zh":"内容未通过安全审核，请调整后重试。"}}', true],
  // The rejection the user hit is a CHANNEL-VERIFICATION failure (code 11128), not an
  // account-level policy block: rotating accounts cannot fix it, because the same
  // literal fingerprint is rejected for every account. It must therefore NOT cool
  // accounts. The real fix is neutraliseGatewayFingerprint (see buddy-fingerprint-test).
  ['unapproved channel (reported)', '{"error":"Illegal API invocation from an unapproved channel"}', false],
  ['unapproved channel lowercase', 'illegal api invocation from an unapproved channel', false],
  ['plain unapproved wording', '{"msg":"request from an unapproved channel"}', false],
  ['code 11128 channel check', '{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}', false],
  // Malformed request: must NOT cool accounts.
  ['code 11128 malformed', '{"code":11128,"msg":"request illegal"}', false],
  ['empty body', '', false],
  ['unrelated 403', '{"code":403,"msg":"forbidden"}', false],
  ['model not found', '{"code":11102,"msg":"model service info not found"}', false],
  ['rate limit', '{"code":429,"msg":"too many requests"}', false],
]

let failed = 0
for (const [name, body, expected] of cases) {
  const actual = isContentRejectionForTest(body)
  const ok = actual === expected
  if (!ok) failed += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual} (want ${expected})`)
}

if (failed > 0) {
  console.error(`\n${failed} case(s) failed`)
  process.exit(1)
}
console.log(`\nbuddy-policy: ${cases.length} predicate cases passed`)
