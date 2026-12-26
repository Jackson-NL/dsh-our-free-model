// CodeBuddy account-index recovery is key-only: fixture values are never read.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fakeContext, load, runChecks } from './lib/buddy-test-kit.mjs'

const { createChannelPackStore } = await load('channel-pack-store')

await runChecks('buddy-recovery', [
  ['BUDDY_ACCOUNT_* refs recover as buddy accounts without resolving credential values', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-buddy-recovery-'))
    const previous = process.env.DSH_CHANNEL_PACK_STATE_DIR
    process.env.DSH_CHANNEL_PACK_STATE_DIR = home
    try {
      fs.writeFileSync(path.join(home, '.credentials.yaml'), [
        'refs:',
        '  BUDDY_ACCOUNT_000001: harmless-fixture-a',
        '  BUDDY_ACCOUNT_ABCDEF: harmless-fixture-b',
        '  QODER_ACCOUNT_000001: harmless-fixture-c',
      ].join('\n'), 'utf8')
      const { ctx } = fakeContext()
      let resolves = 0
      const originalResolve = ctx.credentials.resolve
      ctx.credentials.resolve = async ref => { resolves += 1; return originalResolve(ref) }
      const state = createChannelPackStore(ctx).load()
      assert.deepEqual(state?.accounts.map(account => [account.provider, account.credentialRef]), [
        ['buddy', 'BUDDY_ACCOUNT_000001'],
        ['buddy', 'BUDDY_ACCOUNT_ABCDEF'],
        ['qoder', 'QODER_ACCOUNT_000001'],
      ])
      assert.equal(resolves, 0, 'recovery inspects ref names only')
      assert.equal(state?.accounts.every(account => account.enabled && account.refreshable), true)
    } finally {
      if (previous === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
      else process.env.DSH_CHANNEL_PACK_STATE_DIR = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  }],
])
