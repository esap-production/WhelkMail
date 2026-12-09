/**
 * Response headers for a message attachment.
 *
 * An attachment is content chosen by whoever sent the email, served from this
 * origin while the user is signed in. Shown in the browser, an SVG (or HTML, or
 * a type the sender declared as JavaScript) would run script with the user's
 * session, and that session can read every stored mailbox password. So only
 * raster images are shown inline; everything else is a download of
 * `application/octet-stream`, and every attachment response is sandboxed.
 */
const INLINE_IMAGE = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/

export const ATTACHMENT_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox"

export function attachmentHeaders(
  declaredType: string | undefined,
  filename: string,
  inlineRequested: boolean,
): Record<string, string> {
  const type = (declaredType ?? '').split(';')[0].trim().toLowerCase()
  const inline = inlineRequested && INLINE_IMAGE.test(type)
  const safe = filename.replace(/[\r\n"]/g, ' ').trim()
  return {
    'Content-Type': inline ? type : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': inline ? 'private, max-age=300' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': ATTACHMENT_CSP,
  }
}
