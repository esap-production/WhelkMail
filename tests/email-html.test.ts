import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { emailHtmlToPlainText, needsHtmlMode } from '../src/lib/email-html'

const DESIGNED = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Acme - Message Received</title>
  <style>p { margin: 0 }</style>
</head>
<body style="margin:0;background-color:#f0f3f1;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
  <tr>
    <td style="font-size:28px;color:#ffffff;">Acme <span style="color:#20d99b;">Co</span></td>
    <td align="right"><a href="https://acme.test" style="color:#a7c6b9;">acme.test</a></td>
  </tr>
  <tr><td height="4" bgcolor="#10bf84" style="font-size:0;">&nbsp;</td></tr>
  <tr>
    <td style="padding:32px;">
      <h1 style="margin:0">Thank you for<br>reaching out.</h1>
      <p style="color:#34423c;">
        We've received your email and will reply within <strong>one business day.</strong>
      </p>
      <p>Sunday &ndash; Thursday &middot; 9 AM &ndash; 6 PM &#10003;</p>
      <!-- a comment -->
      <p lang="ar" dir="rtl">شكراً لتواصلك معنا</p>
      <script>alert(1)</script>
    </td>
  </tr>
</table>
<p>&copy; 2026 Acme. Visit &rarr; <a href="mailto:sales@acme.test">sales@acme.test</a></p>
</body>
</html>`

describe('needsHtmlMode', () => {
  it('keeps what the text editor writes in the text editor', () => {
    expect(needsHtmlMode('')).toBe(false)
    expect(needsHtmlMode('Out of office until Monday.')).toBe(false)
    expect(needsHtmlMode('Hello &quot;there&quot;<br>Back <b>soon</b>, <a href="https://x.test">see</a>')).toBe(false)
    expect(needsHtmlMode('<p>One</p><ul><li><em>two</em></li></ul><div data-signature="1">Sig</div>')).toBe(false)
  })

  it('sends a designed email to HTML mode', () => {
    expect(needsHtmlMode(DESIGNED)).toBe(true)
    expect(needsHtmlMode('<table><tr><td>x</td></tr></table>')).toBe(true)
    expect(needsHtmlMode('<p style="color:red">x</p>')).toBe(true)        // an attribute the editor drops
    expect(needsHtmlMode('<b class="x">x</b>')).toBe(true)
    expect(needsHtmlMode('<a href="https://x.test" target="_blank">x</a>')).toBe(true)
    expect(needsHtmlMode('<span>x</span>')).toBe(true)
    expect(needsHtmlMode('<!-- note -->x')).toBe(true)
  })
})

describe('emailHtmlToPlainText', () => {
  const text = emailHtmlToPlainText(DESIGNED)

  it('keeps the words, a block per line', () => {
    expect(text.split('\n')).toEqual([
      'Acme Co',
      'acme.test',
      'Thank you for',
      'reaching out.',
      "We've received your email and will reply within one business day.",
      'Sunday – Thursday · 9 AM – 6 PM ✓',
      'شكراً لتواصلك معنا',
      '© 2026 Acme. Visit → sales@acme.test',
    ])
  })

  it('leaves out the head, styles, scripts and comments', () => {
    expect(text).not.toMatch(/Message Received|margin|alert|comment|DOCTYPE/i)
  })

  it('leaves an unknown entity as written', () => {
    expect(emailHtmlToPlainText('a &unknown; b &#0; c')).toBe('a &unknown; b &#0; c')
  })
})

describe('auto-reply editor', () => {
  const settings = readFileSync('src/components/Settings.tsx', 'utf8')

  it('previews HTML in a frame with no permissions', () => {
    expect(settings).toMatch(/<iframe[^>]*\bsandbox=""/)
    expect(settings).not.toMatch(/sandbox="[^"]*allow-scripts/)
  })

  it('hands the text editor only what it keeps', () => {
    expect(settings).toContain('onChange(sanitizeComposeHtml(html))')
    expect(settings).toContain("useState<'text' | 'html'>(() => (needsHtmlMode(html) ? 'html' : 'text'))")
  })
})
