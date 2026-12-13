/**
 * Helpers for an auto-reply written as a whole HTML email (tables, inline
 * styles, colours) rather than in the text editor.
 *
 * The text editor keeps only the tags an email composer produces
 * (`sanitizeComposeHtml` in ./rich-text): it would strip a designed email to
 * plain paragraphs. So an auto-reply with more than that opens in HTML mode,
 * is edited as source, previewed in a sandboxed frame, and sent as written.
 *
 * No DOM here, so the helpers run (and are tested) outside a browser.
 */

/** What the text editor keeps (mirrors ALLOWED_TAGS in ./rich-text). */
const EDITOR_TAGS = new Set([
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'br', 'p', 'div', 'ul', 'ol', 'li', 'a', 'blockquote',
])

const TAG = /<\s*([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g
const ATTRIBUTE = /([^\s=/]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g

/**
 * True when the text editor would lose part of `html`: a doctype, a comment,
 * a tag it doesn't keep, or any attribute other than a link's href (and the
 * signature marker). Such an auto-reply is edited in HTML mode.
 */
export function needsHtmlMode(html: string): boolean {
  if (!html.trim()) {
    return false
  }
  if (/<!/.test(html)) {
    return true
  }
  for (const match of html.matchAll(TAG)) {
    const tag = match[1].toLowerCase()
    if (!EDITOR_TAGS.has(tag)) {
      return true
    }
    const attributes = [...(match[2] ?? '').replace(/\/\s*$/, '').matchAll(ATTRIBUTE)].map((item) =>
      item[1].toLowerCase(),
    )
    for (const name of attributes) {
      const kept = (tag === 'a' && name === 'href') || (tag === 'div' && name === 'data-signature')
      if (!kept) {
        return true
      }
    }
  }
  return false
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", middot: '·', bull: '•', rarr: '→',
  larr: '←', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™', laquo: '«',
  raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole
  })
}

const BLOCK = /<\/?\s*(p|div|h[1-6]|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|blockquote|section|header|footer|article|hr)\b[^>]*>/gi

/**
 * The plain-text part sent beside an HTML auto-reply: the words, one block
 * per line (a table cell is a block), without the head, styles or scripts.
 */
export function emailHtmlToPlainText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<!doctype[^>]*>/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(BLOCK, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
}
