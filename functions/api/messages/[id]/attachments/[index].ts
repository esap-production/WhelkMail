import type { Env } from '../../../../_lib/env'
import { attachmentHeaders } from '../../../../_lib/attachment-headers'
import { fail } from '../../../../_lib/http'
import { loadRaw } from '../../../../_lib/mail/load'
import { parseFull } from '../../../../_lib/mail/parse'

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const id = context.params.id as string
  const index = Number(context.params.index)
  if (!Number.isInteger(index) || index < 0) {
    return fail('Invalid attachment', 400, undefined, 'invalid_request')
  }
  const loaded = await loadRaw(context.env, id, false)
  if (!loaded) {
    return fail('Message not found', 404, undefined, 'message_not_found')
  }
  const email = await parseFull(loaded.bytes)
  const attachment = email.attachments?.[index]
  if (!attachment) {
    return fail('Attachment not found', 404, undefined, 'attachment_not_found')
  }
  const filename = attachment.filename || `allegato-${index + 1}`
  const inlineRequested = new URL(context.request.url).searchParams.get('inline') === '1'
  return new Response(attachment.content, {
    headers: attachmentHeaders(attachment.mimeType, filename, inlineRequested),
  })
}
