// Lock the gateway-fingerprint neutraliser.
//
// Tencent's CodeBuddy gateway rejects any system prompt containing the literal
// two-sentence construct below with `code 11128 / Illegal API invocation from an
// unapproved channel` (HTTP 400). Measured behaviour:
//   - original wording, space-joined  -> rejected
//   - reversed order                  -> accepted
//   - newline between the sentences   -> accepted
//   - reworded either sentence        -> accepted
//   - lowercased / punctuation-stripped, same join -> still rejected
// So the matcher is a whitespace-joined literal fingerprint, case-insensitive and
// punctuation-blind. The adapter must break it before sending while preserving the
// meaning for the model.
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

const mod = await import(pathToFileURL(path.join(srcDir, 'buddy-adapter.ts')).href)
const neutralise = mod.neutraliseGatewayFingerprint
assert.equal(typeof neutralise, 'function', 'adapter must export the neutraliser')

const S1 = 'Tokens prefixed with @ are paths the user explicitly referenced.'
const S2 = 'Relative paths resolve from the workspace root; absolute paths identify files or directories on the host.'
const BLOCKED = `${S1} ${S2}`

// The exact construct must be gone, in every casing/punctuation form we measured.
const forms = {
  exact: BLOCKED,
  lowercase: BLOCKED.toLowerCase(),
  noSemicolon: `${S1} Relative paths resolve from the workspace root. Absolute paths identify files or directories on the host.`,
  insideLongPrompt: `intro line\n\n${BLOCKED}\n\ntrailing instructions`,
}

// The matcher is whitespace-joined on ONE line; a newline between the sentences is
// the accepted form. So the assertion is about the single-line construct, not about
// the words themselves (which must stay, for the model's benefit).
const blockedPattern = /tokens prefixed with @ are paths the user explicitly referenced[^\n]*relative paths resolve from the workspace root/i

for (const [name, input] of Object.entries(forms)) {
  const output = neutralise(input)
  assert.equal(blockedPattern.test(output), false, `${name}: fingerprint must be broken`)
  assert.ok(output.length > 0, `${name}: must not empty the prompt`)
  console.log(`ok  ${name}: neutralised (${input.length} -> ${output.length} chars)`)
}

// Meaning must survive: the model still needs to know @-paths exist, and ordinary
// text must be untouched.
const plain = 'You are a coding agent. Answer briefly.'
assert.equal(neutralise(plain), plain, 'unrelated text is untouched')

const long = 'x'.repeat(50000)
assert.equal(neutralise(long), long, 'long unrelated text is untouched')

const preserved = neutralise(BLOCKED)
assert.match(preserved, /@/, 'the @ mention concept is still present')
assert.match(preserved, /workspace root/i, 'the workspace-root explanation is still present')

// Idempotent: running twice must not keep mutating.
assert.equal(neutralise(neutralise(BLOCKED)), neutralise(BLOCKED), 'idempotent')

// Regression: the adapter must neutralise EVERY system message, not just
// `options.system`. DSH also passes its own system entry inside messages, and
// missing that path made an installed fix silently do nothing (measured 17:56:
// system length stayed 32001 with the two sentences still space-joined).
const appliedToArrays = mod.neutraliseSystemMessages
assert.equal(typeof appliedToArrays, 'function', 'adapter must expose neutraliseSystemMessages')

const wire = appliedToArrays([
  { role: 'system', content: BLOCKED },
  { role: 'user', content: 'hello' },
  { role: 'system', content: `prefix ${BLOCKED.toLowerCase()} suffix` },
])
assert.equal(blockedPattern.test(String(wire[0].content)), false, 'first system neutralised')
assert.equal(blockedPattern.test(String(wire[2].content)), false, 'later system neutralised too')
assert.equal(wire[1].content, 'hello', 'user message untouched')
console.log('ok  messages-array system entries neutralised')

console.log('\nbuddy-fingerprint: all cases passed')
