import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The auto-reply reads the message's headers before sending (Jawib hardening):
// here every queued message is a person's mail to this account, so the queue
// tests still reach the send step.
vi.mock('../functions/_lib/mail/load', () => ({
  loadRaw: async () => ({
    bytes: new TextEncoder().encode('From: sender@example.com\r\nTo: me@example.com\r\nSubject: Hello\r\n\r\nHi'),
  }),
}))
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { drainAutomationTasks, enqueueAutomationTask } from '../functions/_lib/automation-tasks'

const now = new Date().toISOString()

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
})

afterEach(() => {
  database.close()
})

function seedInboxMessage(id: string): void {
  database
    .prepare(
      `INSERT INTO imap_messages (id, account_id, folder, uid, uid_validity, stable_key, message_id, subject, from_email, to_json, sent_at, created_at, updated_at)
       VALUES (?, 'acc', 'inbox', 1, 1, ?, 'root@example.com', 'Hello', 'sender@example.com', '[]', ?, ?, ?)`,
    )
    .bind(id, `key-${id}`, now, now, now)
    .executeSync()
}

function taskRow(): { status: string; attempts: number; next_attempt_at: number } {
  return database
    .prepare('SELECT status, attempts, next_attempt_at FROM automation_tasks')
    .executeSync<{ status: string; attempts: number; next_attempt_at: number }>()
    .results[0]
}

describe('automation task queue', () => {
  it('deduplicates the same task', async () => {
    await enqueueAutomationTask(env, { accountId: 'acc', messageId: 'm1', kind: 'auto_reply' })
    await enqueueAutomationTask(env, { accountId: 'acc', messageId: 'm1', kind: 'auto_reply' })

    const count =
      database
        .prepare('SELECT COUNT(*) AS count FROM automation_tasks')
        .executeSync<{ count: number }>().results[0]?.count ?? 0
    expect(count).toBe(1)
  })

  it('retries a definite failure with backoff and does not run early', async () => {
    seedInboxMessage('m1')
    database
      .prepare("INSERT INTO app_settings (key, value) VALUES ('auto_reply_enabled', '1')")
      .executeSync()
    await enqueueAutomationTask(env, { accountId: 'acc', messageId: 'm1', kind: 'auto_reply' })

    const nowSeconds = Math.floor(Date.now() / 1000)
    // The account has no credentials, so the send fails definitively.
    const first = await drainAutomationTasks(env, { now: nowSeconds })
    expect(first.processed).toBe(1)
    expect(first.retried).toBe(1)
    const afterFirst = taskRow()
    expect(afterFirst.status).toBe('failed')
    expect(afterFirst.attempts).toBe(1)
    expect(afterFirst.next_attempt_at).toBeGreaterThan(nowSeconds)

    // Same instant: the task is not due yet.
    const early = await drainAutomationTasks(env, { now: nowSeconds })
    expect(early.processed).toBe(0)

    // At the scheduled time it is retried and the attempt count grows.
    const retried = await drainAutomationTasks(env, { now: afterFirst.next_attempt_at })
    expect(retried.processed).toBe(1)
    expect(taskRow().attempts).toBe(2)
  })

  it('closes an interrupted running task as unknown without resending', async () => {
    seedInboxMessage('m1')
    database
      .prepare("INSERT INTO app_settings (key, value) VALUES ('auto_reply_enabled', '1')")
      .executeSync()
    await enqueueAutomationTask(env, { accountId: 'acc', messageId: 'm1', kind: 'auto_reply' })
    // Simulate a worker that died after claiming the task.
    const old = new Date(Date.now() - 11 * 60 * 1000).toISOString()
    database
      .prepare("UPDATE automation_tasks SET status = 'running', updated_at = ?")
      .bind(old)
      .executeSync()

    const run = await drainAutomationTasks(env, { now: Math.floor(Date.now() / 1000) })
    // It is not re-executed: the message may already have been sent.
    expect(run.processed).toBe(0)
    expect(taskRow().status).toBe('unknown')
  })

  it('skips a forward whose filter was disabled after it was queued', async () => {
    database
      .prepare(
        "INSERT INTO filters (id, account_id, name, forward_to_json, enabled, created_at) VALUES ('f1', 'acc', 'f', '[\"x@example.com\"]', 0, ?)",
      )
      .bind(now)
      .executeSync()
    await enqueueAutomationTask(env, {
      accountId: 'acc',
      messageId: 'm1',
      kind: 'forward',
      target: 'f1',
    })

    const run = await drainAutomationTasks(env, { now: Math.floor(Date.now() / 1000) })
    expect(run.processed).toBe(1)
    expect(run.forwarded).toBe(0)
    expect(taskRow().status).toBe('done')
  })

  it('skips a forward whose filter belongs to another account', async () => {
    database
      .prepare(
        "INSERT INTO filters (id, account_id, name, forward_to_json, enabled, created_at) VALUES ('f2', 'other', 'f', '[\"x@example.com\"]', 1, ?)",
      )
      .bind(now)
      .executeSync()
    await enqueueAutomationTask(env, {
      accountId: 'acc',
      messageId: 'm1',
      kind: 'forward',
      target: 'f2',
    })

    const run = await drainAutomationTasks(env, { now: Math.floor(Date.now() / 1000) })
    expect(run.processed).toBe(1)
    expect(run.forwarded).toBe(0)
    expect(taskRow().status).toBe('done')
  })

  it('stops permanently when the mirror row is gone', async () => {
    database
      .prepare(
        "INSERT INTO filters (id, account_id, name, forward_to_json, enabled, created_at) VALUES ('f1', 'acc', 'f', '[\"x@example.com\"]', 1, ?)",
      )
      .bind(now)
      .executeSync()
    await enqueueAutomationTask(env, {
      accountId: 'acc',
      messageId: 'does-not-exist',
      kind: 'forward',
      target: 'f1',
    })

    const nowSeconds = Math.floor(Date.now() / 1000)
    const run = await drainAutomationTasks(env, { now: nowSeconds })
    expect(run.processed).toBe(1)
    expect(run.forwarded).toBe(0)

    const row = taskRow()
    expect(row.status).toBe('failed')
    expect(row.next_attempt_at).toBe(Number.MAX_SAFE_INTEGER)

    const again = await drainAutomationTasks(env, { now: nowSeconds })
    expect(again.processed).toBe(0)
  })
})
