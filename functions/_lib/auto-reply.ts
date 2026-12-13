import type { Email } from 'postal-mime'
import type { AccountRow } from './db'
import type { Env } from './env'
import { appendToSent } from './mail/imap'
import { loadRaw } from './mail/load'
import { parseFull } from './mail/parse'
import { sendWithAccount } from './mail/smtp'
import { buildMime } from './mime'
import { SmtpError } from './smtp/client'

/** Wait at most this long before replying to the same sender again. */
const SENDER_COOLDOWN_MS = 24 * 60 * 60 * 1000
/** Never auto-reply to mail older than this, even if it is the first sync. */
const MAX_MESSAGE_AGE_MS = 7 * 24 * 60 * 60 * 1000

const DEFAULT_BODY =
  'I am currently out of the office and will get back to you as soon as possible.'

/** A no-reply word anywhere before the @: noreply-dmarc-support@, workspace-noreply@. */
const NO_REPLY_WORD = /no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon/i
/** Words, between . _ + -, that only machines send from: dmarcreport@, bounces+123@. */
const MACHINE_WORD = /^(postmaster|bounces?|notifications?|dmarc(reports?|help|support)?)$/i
/**
 * Automatic replies, and DMARC and SMTP TLS reports: RFC 7489 and RFC 8460
 * both give their reports the subject "Report Domain: ... Submitter: ...".
 */
const AUTO_REPLY_SUBJECT =
  /^((auto(matic)?[ -]?reply|out of office|fuori sede|risposta automatica)\b|report[ -]?domain:)/i

/** Whether an address belongs to a machine that nobody reads replies to. */
export function machineSender(address: string): boolean {
  const local = address.trim().toLowerCase().split('@')[0] ?? ''
  return NO_REPLY_WORD.test(local) || local.split(/[-_.+]/).some((word) => MACHINE_WORD.test(word))
}

/** Precedence values that mark list, bulk and machine mail (RFC 2076, RFC 3834). */
const BULK_PRECEDENCE = /^(bulk|list|junk|auto[_-]?reply)$/i

/**
 * Why a received message must not get an automatic reply, or null when it may.
 *
 * Sender and subject patterns alone answered newsletters, mailing lists, alert
 * mail, Bcc'd mail and spam, and sent backscatter to forged senders. RFC 3834
 * says not to answer mail marked automatic or sent to a list, and only to
 * answer mail addressed to us. `ownAddresses` are this installation's accounts:
 * mail to any of them, or to another address at their domains (an alias such as
 * hello@ delivered into support@), counts as addressed to us.
 */
export function automatedReason(email: Email, ownAddresses: string[]): string | null {
  const header = (name: string): string[] =>
    (email.headers ?? [])
      .filter((item) => item.key?.toLowerCase() === name)
      .map((item) => String(item.value ?? '').trim())
  const has = (name: string): boolean => header(name).length > 0

  const autoSubmitted = header('auto-submitted')
  if (autoSubmitted.some((value) => value.toLowerCase().split(';')[0].trim() !== 'no')) {
    return 'auto-submitted'
  }
  if (header('precedence').some((value) => BULK_PRECEDENCE.test(value))) {
    return 'bulk or list precedence'
  }
  if ((email.headers ?? []).some((item) => item.key?.toLowerCase().startsWith('list-'))) {
    return 'mailing list'
  }
  for (const name of ['x-autoreply', 'x-autorespond', 'feedback-id', 'x-auto-response-suppress']) {
    if (has(name)) {
      return name
    }
  }
  if (header('return-path').some((value) => value.replace(/\s/g, '') === '<>')) {
    return 'bounce (empty return path)'
  }
  if (header('content-type').some((value) => /^multipart\/report\b/i.test(value))) {
    // Delivery status notifications and feedback reports (RFC 6522).
    return 'delivery or feedback report'
  }
  if (has('tls-report-domain') || has('tls-report-submitter')) {
    return 'TLS report'
  }
  if (header('x-spam-flag').some((value) => /^yes/i.test(value))) {
    return 'marked as spam'
  }
  const own = ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean)
  const domains = new Set(own.map((address) => address.split('@')[1]).filter(Boolean))
  const recipients = [...(email.to ?? []), ...(email.cc ?? [])]
    .flatMap((item) => ('group' in item && item.group ? item.group : [item]))
    .map((item) => String(item.address ?? '').trim().toLowerCase())
    .filter(Boolean)
  const addressedToUs = recipients.some(
    (address) => own.includes(address) || domains.has(address.split('@')[1] ?? ''),
  )
  if (!addressedToUs) {
    return 'not addressed to us'
  }
  return null
}

/** The received message, parsed, or null when it is no longer available. */
async function inspectMessage(env: Env, id: string): Promise<Email | null> {
  const loaded = await loadRaw(env, id, false)
  return loaded ? parseFull(loaded.bytes) : null
}

interface AutoReplyConfig {
  enabled: boolean
  subject: string
  body: string
  bodyHtml: string
}

interface MessageRowLike {
  account_id: string
  folder: string
  message_id: string | null
  from_name: string | null
  from_email: string
  subject: string
  sent_at: string
  id: string
}

export async function autoReplyConfig(env: Env, account: AccountRow): Promise<AutoReplyConfig> {
  const result = await env.DB.prepare(
    'SELECT key, value FROM app_settings WHERE key IN (?, ?, ?, ?, ?)',
  )
    .bind(
      'auto_reply_mode',
      'auto_reply_enabled',
      'auto_reply_subject',
      'auto_reply_body',
      'auto_reply_body_html',
    )
    .all<{ key: string; value: string }>()
  const values = new Map(result.results.map((row) => [row.key, row.value]))
  const perAccount = values.get('auto_reply_mode') === 'per_account'
  if (perAccount) {
    return {
      enabled: Boolean(account.auto_reply_enabled),
      subject: account.auto_reply_subject ?? '',
      body: account.auto_reply_body ?? '',
      bodyHtml: account.auto_reply_body_html ?? '',
    }
  }
  return {
    enabled: values.get('auto_reply_enabled') === '1',
    subject: values.get('auto_reply_subject') ?? '',
    body: values.get('auto_reply_body') ?? '',
    bodyHtml: values.get('auto_reply_body_html') ?? '',
  }
}

/**
 * Send the vacation responder for one incoming message.
 *
 * The unique `(account_id, message_id)` row is inserted before sending: a
 * retried sync chunk or a second cron run cannot reply twice. A sender cooldown
 * prevents a loop with another auto-responder.
 */
export async function processAutoReply(
  env: Env,
  account: AccountRow,
  row: MessageRowLike,
  inspect: (env: Env, id: string) => Promise<Email | null> = inspectMessage,
): Promise<'sent' | 'skipped' | 'error' | 'unknown'> {
  if (account.kind !== 'imap' || row.folder !== 'inbox') {
    return 'skipped'
  }
  const messageId = row.message_id?.trim() || row.id
  const sender = row.from_email?.trim().toLowerCase() ?? ''
  // A sender with whitespace or angle brackets is not a plain address; it goes
  // into the SMTP envelope, so it is never answered.
  if (!sender || !sender.includes('@') || /[\s<>]/.test(sender) || machineSender(sender)) {
    return 'skipped'
  }
  if (AUTO_REPLY_SUBJECT.test(row.subject ?? '')) {
    return 'skipped'
  }
  const sentAt = Date.parse(row.sent_at)
  if (Number.isFinite(sentAt) && Date.now() - sentAt > MAX_MESSAGE_AGE_MS) {
    return 'skipped'
  }
  const config = await autoReplyConfig(env, account)
  if (!config.enabled) {
    return 'skipped'
  }
  const own = await env.DB.prepare('SELECT lower(email) AS email FROM accounts').all<{
    email: string
  }>()
  if (own.results.some((item) => item.email === sender)) {
    return 'skipped'
  }
  const now = Date.now()
  // `unknown` counts as replied: the first answer may already have been
  // delivered, so a second message from the same sender inside the cooldown
  // must not trigger another reply.
  const cooldown = await env.DB.prepare(
    "SELECT id FROM auto_reply_log WHERE account_id = ? AND lower(sender_email) = ? AND status IN ('sent', 'unknown') AND created_at >= ? LIMIT 1",
  )
    .bind(account.id, sender, new Date(now - SENDER_COOLDOWN_MS).toISOString())
    .first<{ id: string }>()
  if (cooldown) {
    return 'skipped'
  }

  // Headers decide the rest: list, bulk, automatic, bounce, spam, or not sent
  // to us. Read last, as it may fetch the message from the server.
  const inspected = await inspect(env, row.id)
  if (!inspected || automatedReason(inspected, own.results.map((item) => item.email))) {
    return 'skipped'
  }

  // A previous attempt may have failed (definite error) and is retried by the
  // automation queue. `sent` and `unknown` are terminal: never reply twice.
  const existing = await env.DB.prepare(
    'SELECT id, status FROM auto_reply_log WHERE account_id = ? AND message_id = ?',
  )
    .bind(account.id, messageId)
    .first<{ id: string; status: string }>()
  if (existing?.status === 'sent') {
    return 'sent'
  }
  if (existing?.status === 'unknown') {
    return 'unknown'
  }
  const logId = existing?.id ?? crypto.randomUUID()
  const createdAt = new Date(now).toISOString()
  if (existing) {
    await env.DB.prepare(
      "UPDATE auto_reply_log SET status = 'pending', error = NULL, created_at = ? WHERE id = ?",
    )
      .bind(createdAt, logId)
      .run()
  } else {
    await env.DB.prepare(
      'INSERT INTO auto_reply_log (id, account_id, message_id, sender_email, status, error, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    )
      .bind(logId, account.id, messageId, sender, 'pending', createdAt)
      .run()
  }

  const body = config.body.trim() || DEFAULT_BODY
  const bodyHtml = config.bodyHtml.trim()
  const subject = (config.subject.trim() || `Re: ${row.subject || 'your message'}`).slice(0, 200)
  const domain = account.email.split('@')[1] ?? 'localhost'
  const outboundId = `<auto-${crypto.randomUUID()}@${domain}>`
  const mime = buildMime({
    from: { name: account.display_name, email: account.email },
    to: [{ name: row.from_name ?? null, email: row.from_email }],
    cc: [],
    bcc: [],
    subject,
    text: body,
    html: bodyHtml || undefined,
    attachments: [],
    messageId: outboundId,
    inReplyTo: row.message_id,
    references: null,
    date: new Date(now),
    // RFC 3834: another auto-responder must not answer this reply.
    headers: ['Auto-Submitted: auto-replied', 'X-Auto-Response-Suppress: All'],
  })
  try {
    await sendWithAccount(env, account, mime, [row.from_email])
  } catch (error) {
    const unknown = error instanceof SmtpError && error.unknownOutcome === true
    await env.DB.prepare('UPDATE auto_reply_log SET status = ?, error = ? WHERE id = ?')
      .bind(
        unknown ? 'unknown' : 'error',
        error instanceof Error ? error.message : String(error),
        logId,
      )
      .run()
      .catch(() => undefined)
    return unknown ? 'unknown' : 'error'
  }

  // The reply was accepted by SMTP. The sent copy and the log update are best
  // effort: a failure here must not mark an accepted reply as failed, which the
  // queue would retry and send twice.
  if (!account.auto_saves_sent) {
    await appendToSent(env, account, mime).catch(() => undefined)
  }
  await env.DB.prepare('UPDATE auto_reply_log SET status = ? WHERE id = ?')
    .bind('sent', logId)
    .run()
    .catch((error) => {
      console.error('[auto-reply] sent but could not record the result', error)
    })
  return 'sent'
}
