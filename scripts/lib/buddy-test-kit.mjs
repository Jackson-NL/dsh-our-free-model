// Loader + host stand-ins for the focused Buddy suites (buddy-auth / buddy-adapter /
// buddy-credits). The provider modules stay real; only the DSH host packages are
// replaced by the same minimal kernel the packed mount test uses.
//
// `@deepseek-ai/dsh-llm` gets the real host's `LlmError(message, code, options)`
// argument order and a `failure` view, because the adapters read both.
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const srcDir = fileURLToPath(new URL('../../vendor/channel-pack/src/', import.meta.url))
const srcRoot = pathToFileURL(srcDir).href
const kernel = new URL('./channel-pack-kernel.mjs', import.meta.url).href
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.status = options?.status
    this.failure = Object.freeze({
      message, code,
      ...(options?.status === undefined ? {} : { status: options.status }),
      ...(options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs }),
    })
  }
}
`)}`

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (specifier.endsWith('.js') && context.parentURL?.startsWith(srcRoot)) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(srcRoot) && url.endsWith('.ts')) {
      // Same transpile as channel-pack-test --source: value imports that are only
      // used as types (e.g. `import { Context } from '@deepseek-ai/cordis'`) are
      // elided, so the host stand-in does not have to export them.
      const text = fs.readFileSync(fileURLToPath(url), 'utf8')
      return { format: 'module', source: ts.transpileModule(text, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: fileURLToPath(url),
      }).outputText, shortCircuit: true }
    }
    return next(url, context)
  },
})

/** Import a channel-pack TypeScript source module by its file stem. */
export const load = name => import(pathToFileURL(path.join(srcDir, `${name}.ts`)).href)

/** A JSON response, as the Tencent endpoints answer. */
export const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

/** An OpenAI chat-completions SSE answer. */
export const chatSse = (...frames) => new Response(
  frames.map(row => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } })

const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url')
/** An unsigned JWT carrying `payload` (only the claims are read, the signature is never checked). */
export const jwt = payload => `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.sig`

/**
 * A cordis context with an in-memory credential store. `writes` records every
 * set/unset so a test can prove a path touched exactly the refs it should.
 */
export function fakeContext(initial = []) {
  const creds = new Map(initial)
  const writes = []
  const services = {}
  const ctx = {
    services,
    logger: { info() {}, warn() {}, error() {} },
    credentials: {
      resolve: async ref => creds.get(ref),
      describe: async ref => ({ configured: creds.has(ref), source: 'test' }),
      set: async (ref, value) => { writes.push([ref, 'set']); creds.set(ref, { value }) },
      unset: async ref => { writes.push([ref, 'unset']); creds.delete(ref) },
    },
    provide(name, service) { services[name] = service; ctx[name] = service },
    effect() {},
    get() { return undefined },
  }
  return { ctx, creds, writes, services }
}

/**
 * The slice of `AccountPool` the Buddy modules use. `rows` is the live account
 * table, `updates` / `marks` record what a path wrote, so isolation is provable.
 * `accessToken` is the credential identity `findAccountIdByCredential` matches.
 */
export function fakePool(accounts = []) {
  const rows = new Map(accounts.map(account => [account.id, { ...account }]))
  const updates = []
  const marks = []
  const ofProvider = provider => [...rows.values()].filter(row => row.provider === provider)
  const snapshot = row => ({ ...row })
  return {
    rows, updates, marks,
    listAccountsByProvider: provider => ofProvider(provider).map(snapshot),
    listAccounts: async provider => ofProvider(provider).map(snapshot),
    listAllAccounts: async () => [...rows.values()].map(snapshot),
    findAccount: id => (rows.has(id) ? snapshot(rows.get(id)) : undefined),
    async findAccountIdByCredential(provider, identity) {
      return ofProvider(provider).find(row => row.accessToken === identity)?.id ?? ''
    },
    async updateAccount(id, patch) { updates.push([id, patch]); Object.assign(rows.get(id) ?? {}, patch) },
    async addAccount(entry) { rows.set(entry.id, { ...entry }) },
    async removeAccount(id) { rows.delete(id) },
    async updateModelRateLimit(accountId, modelId, resetAtMs) { marks.push([accountId, modelId, resetAtMs]) },
    async getAvailableAccount(provider, _model, tried = new Set()) {
      const row = ofProvider(provider).find(item => item.enabled !== false && !tried.has(item.id))
      return row === undefined ? undefined : {
        entry: snapshot(row),
        credential: { access_token: row.accessToken, refresh_token: row.refreshToken ?? `refresh-${row.id}` },
      }
    },
    disabledModelsFor: () => new Set(),
    permanentLocked: () => false,
  }
}

/** Run named checks; any failure fails the process with the assertion printed. */
export async function runChecks(suite, checks) {
  let failed = 0
  // The provider's poll and renewal timers are unref'd on purpose (a sign-in poll
  // must not keep the host alive). A test process has nothing else holding the
  // loop open, so keep one ref'd timer until the checks are done.
  const keepAlive = setInterval(() => {}, 60_000)
  for (const [name, run] of checks) {
    try {
      await run()
      console.log(`ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name}\n     ${error?.stack ?? error}`)
    }
  }
  clearInterval(keepAlive)
  if (failed > 0) {
    console.error(`\n${suite}: ${failed} of ${checks.length} checks failed`)
    process.exit(1)
  }
  console.log(`\n${suite}: ${checks.length} checks passed`)
}
