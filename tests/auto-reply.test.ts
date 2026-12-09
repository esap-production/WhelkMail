import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import { processAutoReply } from '../functions/_lib/auto-reply'
import { getAccountRow } from '../functions/_lib/db'
import type { Env } from '../functions/_lib/env'
import { parseFull } from '../functions/_lib/mail/parse'

const now = new Date().toISOString()
const sender = 'sender@example.com'

let database: SqliteDatabase
let env: Env

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
  database
    .prepare(
      "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES ('acc', 'me@example.com', 'Me', 'imap', ?)",
    )
    .bind(now)
    .executeSync()
  database
    .prepare("INSERT INTO app_settings (key, value) VALUES ('auto_reply_enabled', '1')")
    .executeSync()
})

afterEach(() => {
  database.close()
})

function logPriorReply(status: string): void {
  database
    .prepare(
      "INSERT INTO auto_reply_log (id, account_id, message_id, sender_email, status, error, created_at) VALUES ('prev', 'acc', 'prev@example.com', ?, ?, NULL, ?)",
    )
    .bind(sender, status, now)
    .executeSync()
}

const incoming = {
  account_id: 'acc',
  folder: 'inbox' as const,
  message_id: 'new@example.com',
  from_name: null,
  from_email: sender,
  subject: 'Hello',
  sent_at: now,
  id: 'm-new',
}

describe('auto-reply sender cooldown', () => {
  it('treats a possibly-delivered reply as replied', async () => {
    logPriorReply('unknown')
    const account = await getAccountRow(env, 'acc')

    expect(await processAutoReply(env, account!, incoming)).toBe('skipped')
  })

  it('treats a confirmed reply as replied', async () => {
    logPriorReply('sent')
    const account = await getAccountRow(env, 'acc')

    expect(await processAutoReply(env, account!, incoming)).toBe('skipped')
  })

  it('still attempts a reply when there is no prior one', async () => {
    const account = await getAccountRow(env, 'acc')

    // It proceeds to send and fails on the missing credentials: the important
    // part is that the cooldown did not skip it. The headers are a person's
    // mail to this account (the header check reads them before sending).
    const person = await parseFull(
      new TextEncoder().encode(`From: ${sender}\r\nTo: me@example.com\r\nSubject: Hello\r\n\r\nHi`),
    )
    expect(await processAutoReply(env, account!, incoming, async () => person)).toBe('error')
  })
})
