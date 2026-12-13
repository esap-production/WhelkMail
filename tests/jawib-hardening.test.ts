// Jawib deployment hardening (fork esap-production/WhelkMail, branch jawib-1.8.0).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import { isClientControlledHeader } from '../server/client-headers'
import { attachmentHeaders } from '../functions/_lib/attachment-headers'
import { automatedReason, machineSender, processAutoReply } from '../functions/_lib/auto-reply'
import { getAccountRow } from '../functions/_lib/db'
import type { Env } from '../functions/_lib/env'
import { parseFull } from '../functions/_lib/mail/parse'
import { withSecurityHeaders } from '../functions/_lib/request-guard'
import { onRequestPost as exportConfig } from '../functions/api/config/export'

function mail(headers: string[], to = 'support@jawib.io'): Promise<Awaited<ReturnType<typeof parseFull>>> {
  const raw = [
    'From: Sara Ahmed <sara@example.com>',
    `To: ${to}`,
    'Subject: Question about plans',
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <q1@example.com>',
    ...headers,
    '',
    'Hello, how much is the Pro plan?',
  ].join('\r\n')
  return parseFull(new TextEncoder().encode(raw))
}

const OWN = ['support@jawib.io']

describe('attachments', () => {
  it('never shows an SVG in the browser', () => {
    const h = attachmentHeaders('image/svg+xml', 'logo.svg', true)
    expect(h['Content-Type']).toBe('application/octet-stream')
    expect(h['Content-Disposition'].startsWith('attachment;')).toBe(true)
    expect(h['Content-Security-Policy']).toContain('sandbox')
  })

  it('downloads a type the sender declared as script or page', () => {
    for (const type of ['text/javascript', 'application/javascript', 'text/html', 'application/xhtml+xml']) {
      const h = attachmentHeaders(type, 'x', true)
      expect(h['Content-Type']).toBe('application/octet-stream')
      expect(h['Content-Disposition'].startsWith('attachment;')).toBe(true)
    }
  })

  it('still shows raster images inline, sandboxed', () => {
    const h = attachmentHeaders('image/PNG; name="a.png"', 'a.png', true)
    expect(h['Content-Type']).toBe('image/png')
    expect(h['Content-Disposition'].startsWith('inline;')).toBe(true)
    expect(h['Content-Security-Policy']).toContain("default-src 'none'")
  })

  it('keeps the stricter policy through the security headers', () => {
    const response = withSecurityHeaders(
      new Response('x', { headers: attachmentHeaders('image/png', 'a.png', true) }),
    )
    expect(response.headers.get('Content-Security-Policy')).toContain('sandbox')
    expect(response.headers.get('X-Frame-Options')).toBe('DENY')
  })

  it('still adds the app policy where a handler set none', () => {
    const response = withSecurityHeaders(new Response('x'))
    expect(response.headers.get('Content-Security-Policy')).toContain("script-src 'self'")
  })
})

describe('client address', () => {
  it('drops CF-Connecting-IP on the Node server', () => {
    expect(isClientControlledHeader('CF-Connecting-IP')).toBe(true)
    expect(isClientControlledHeader('cf-connecting-ip')).toBe(true)
    expect(isClientControlledHeader('X-Forwarded-For')).toBe(false)
  })
})

describe('configuration export', () => {
  it('is refused unless CONFIG_EXPORT=on', async () => {
    const request = new Request('https://inbox.example/api/config/export', {
      method: 'POST',
      body: JSON.stringify({ passphrase: 'a long enough passphrase' }),
    })
    const response = await exportConfig({ env: {}, request } as never)
    expect(response.status).toBe(403)
  })
})

describe('automatedReason', () => {
  it('lets a person writing to us through', async () => {
    expect(automatedReason(await mail([]), OWN)).toBeNull()
  })

  it('accepts mail to another address at our domain (an alias)', async () => {
    expect(automatedReason(await mail([], 'hello@jawib.io'), OWN)).toBeNull()
  })

  it('skips mail not addressed to us (Bcc, lists, spam)', async () => {
    expect(automatedReason(await mail([], 'someone@else.example'), OWN)).toBe('not addressed to us')
  })

  it('skips automatic replies', async () => {
    expect(automatedReason(await mail(['Auto-Submitted: auto-replied']), OWN)).toBe('auto-submitted')
    expect(automatedReason(await mail(['Auto-Submitted: auto-generated']), OWN)).toBe('auto-submitted')
    expect(automatedReason(await mail(['X-Autoreply: yes']), OWN)).toBe('x-autoreply')
    expect(automatedReason(await mail(['X-Auto-Response-Suppress: All']), OWN)).toBe('x-auto-response-suppress')
  })

  it('answers mail explicitly marked Auto-Submitted: no', async () => {
    expect(automatedReason(await mail(['Auto-Submitted: no']), OWN)).toBeNull()
  })

  it('skips newsletters and mailing lists', async () => {
    expect(automatedReason(await mail(['List-Unsubscribe: <https://x.example/u>']), OWN)).toBe('mailing list')
    expect(automatedReason(await mail(['List-Id: <news.x.example>']), OWN)).toBe('mailing list')
    expect(automatedReason(await mail(['Precedence: bulk']), OWN)).toBe('bulk or list precedence')
    expect(automatedReason(await mail(['Feedback-ID: 1:2:3:esp']), OWN)).toBe('feedback-id')
  })

  it('skips bounces and spam', async () => {
    expect(automatedReason(await mail(['Return-Path: <>']), OWN)).toBe('bounce (empty return path)')
    expect(automatedReason(await mail(['X-Spam-Flag: YES']), OWN)).toBe('marked as spam')
  })

  it('skips delivery, feedback and TLS reports', async () => {
    expect(
      automatedReason(await mail(['Content-Type: multipart/report; report-type=delivery-status; boundary=x']), OWN),
    ).toBe('delivery or feedback report')
    expect(automatedReason(await mail(['TLS-Report-Domain: jawib.io']), OWN)).toBe('TLS report')
  })
})

describe('machineSender', () => {
  it('knows no-reply and machine addresses', () => {
    for (const address of [
      'noreply@example.com',
      'no-reply+abc@example.com',
      'donotreply@example.com',
      'do_not_reply@example.com',
      'noreply-dmarc-support@google.com',
      'workspace-noreply@google.com',
      'info.no-reply@example.com',
      'dmarcreport@microsoft.com',
      'dmarc-reports@example.com',
      'MAILER-DAEMON@example.com',
      'postmaster@example.com',
      'bounces+12345@example.com',
      'notifications@github.com',
    ]) {
      expect(machineSender(address), address).toBe(true)
    }
  })

  it('answers people and team addresses', () => {
    for (const address of [
      'sara@example.com',
      'support@example.com',
      'info@example.com',
      'dmarco@example.com',
      'norman.mailer@example.com',
      'noura.reply@example.com',
      'replies@example.com',
    ]) {
      expect(machineSender(address), address).toBe(false)
    }
  })
})

describe('processAutoReply with the header check', () => {
  let database: SqliteDatabase
  let env: Env
  const now = new Date().toISOString()
  const row = {
    account_id: 'acc',
    folder: 'inbox' as const,
    message_id: 'q1@example.com',
    from_name: 'Sara Ahmed',
    from_email: 'sara@example.com',
    subject: 'Question about plans',
    sent_at: now,
    id: 'm-1',
  }

  beforeEach(() => {
    database = openSqlite(':memory:')
    migrateSqlite(database, process.cwd())
    env = { DB: database } as unknown as Env
    database
      .prepare(
        "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES ('acc', 'support@jawib.io', 'Jawib', 'imap', ?)",
      )
      .bind(now)
      .executeSync()
    database.prepare("INSERT INTO app_settings (key, value) VALUES ('auto_reply_enabled', '1')").executeSync()
  })

  afterEach(() => {
    database.close()
  })

  it('does not answer a newsletter', async () => {
    const account = await getAccountRow(env, 'acc')
    const newsletter = await mail(['List-Unsubscribe: <https://x.example/u>'])
    expect(await processAutoReply(env, account!, row, async () => newsletter)).toBe('skipped')
  })

  it('does not answer when the message cannot be read', async () => {
    const account = await getAccountRow(env, 'acc')
    expect(await processAutoReply(env, account!, row, async () => null)).toBe('skipped')
  })

  it('never puts an odd sender into the SMTP envelope', async () => {
    const account = await getAccountRow(env, 'acc')
    const person = await mail([])
    for (const from of ['a b@example.com', 'a@example.com>', '<a@example.com']) {
      expect(await processAutoReply(env, account!, { ...row, from_email: from }, async () => person)).toBe('skipped')
    }
  })

  it('does not answer a DMARC report', async () => {
    const account = await getAccountRow(env, 'acc')
    const person = await mail([])
    const dmarc = { ...row, from_email: 'noreply-dmarc-support@google.com' }
    expect(await processAutoReply(env, account!, dmarc, async () => person)).toBe('skipped')
    const subject = 'Report domain: jawib.io Submitter: google.com Report-ID: 123'
    expect(await processAutoReply(env, account!, { ...row, subject }, async () => person)).toBe('skipped')
  })

  it('goes on to send for a person writing to us', async () => {
    const account = await getAccountRow(env, 'acc')
    const person = await mail([])
    // No SMTP credentials in the test database: reaching the send is the point.
    expect(await processAutoReply(env, account!, row, async () => person)).toBe('error')
  })
})
