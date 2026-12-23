import { describe, expect, it } from 'vitest'

import { htmlPreviewResponse, renderEmailDocument } from '../src/services/html-email'

const png = Uint8Array.from([137, 80, 78, 71]).buffer

describe('isolated HTML email documents', () => {
  it('adds readable typography and spacing without overriding sender styles', () => {
    const html = renderEmailDocument(
      '<div>Hello from a support reply.</div><img src="https://example.test/screen.png">',
      [],
    )
    expect(html).toContain(
      ':where(body){margin:0;padding:20px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.6',
    )
    expect(html).toContain(':where(img){max-width:100%;height:auto}')
  })

  it('preserves email layout and resolves only raster inline images', () => {
    const html = renderEmailDocument(
      '<style>.offer{color:red}</style><table cellpadding="8"><tr><td style="background:#abc"><strong>Offer</strong><img src="cid:logo"><img src="https://images.example.test/logo.png"><img src="cid:vector"></td></tr></table>',
      [
        {
          filename: 'logo.png',
          mimeType: 'image/png',
          disposition: 'inline',
          contentId: '<logo>',
          content: png,
        },
        {
          filename: 'vector.svg',
          mimeType: 'image/svg+xml',
          disposition: 'inline',
          contentId: '<vector>',
          content: png,
        },
      ],
    )
    expect(html).toContain('<style>.offer{color:red}</style>')
    expect(html).toContain('cellpadding="8"')
    expect(html).toContain('style="background:#abc"')
    expect(html).toContain('<strong>Offer</strong>')
    expect(html).toContain('src="data:image/png;base64,iVBORw=="')
    expect(html).toContain('src="https://images.example.test/logo.png"')
    expect(html).not.toContain('cid:')
    expect(html).not.toContain('data:image/svg')
  })

  it('preserves complete newsletter styles, body attributes and button presentation', () => {
    const html = renderEmailDocument(
      `<!doctype html><html lang="en" class="newsletter"><head>
      <style>body.newsletter-body .cta{background:#ff9900}@media(max-width:480px){.cta{padding:10px!important}}</style>
      </head><body class="newsletter-body" style="margin:0;padding:0;background:#eee" onload="evil()">
      <table role="presentation"><tr><td><a class="cta" id="action" href="https://example.test/settings" target="_top" onclick="evil()" style="display:inline-block;font-weight:800;color:#151515;text-decoration:none;padding:15px 30px;border-radius:7px">Manage settings</a></td></tr></table>
      <a href="javascript:evil()" class="disabled" style="color:red">Disabled</a></body></html>`,
      [],
    )
    expect(html).toContain('<html lang="en" class="newsletter">')
    expect(html).toContain(
      '<body class="newsletter-body" style="margin:0;padding:0;background:#eee">',
    )
    expect(html).toContain('body.newsletter-body .cta{background:#ff9900}')
    expect(html).toContain('@media(max-width:480px)')
    expect(html).toContain('class="cta" id="action"')
    expect(html).toContain(
      'style="display:inline-block;font-weight:800;color:#151515;text-decoration:none;padding:15px 30px;border-radius:7px"',
    )
    expect(html).toContain('target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('<a class="disabled" style="color:red">Disabled</a>')
    expect(html).not.toMatch(/onload|onclick|javascript:|_top/u)
    expect(html.match(/<body\b/gu)).toHaveLength(1)
    expect(html.indexOf(':where(body)')).toBeLessThan(html.indexOf('body.newsletter-body'))
  })

  it('removes active elements, relative resources, event handlers and navigation overrides', () => {
    const html = renderEmailDocument(
      `
      <base href="https://attacker.example.test"><meta http-equiv="refresh" content="0;url=https://attacker.example.test">
      <script nonce="attacker">parent.compromised=true</script><iframe srcdoc="evil"></iframe>
      <form action="/api/v1/messages"><input autofocus onfocus="evil()"></form>
      <object data="evil"></object><svg><script>evil()</script></svg>
      <img src="/api/v1/auth/verify" onerror="evil()"><img src="data:image/svg+xml;base64,AAAA">
      <a href="javascript:evil()" target="_top">Bad</a><a href="/inbox">Relative</a>
      <a href="https://example.test/path" onclick="evil()" target="_top">Good</a>
    `,
      [],
    )
    expect(html).not.toMatch(/<(?:script|iframe|form|input|object|svg|base)\b/iu)
    expect(html).not.toContain('http-equiv="refresh"')
    expect(html).not.toMatch(/onerror|onclick|onfocus|javascript:|srcdoc|_top|\/api\/v1\/auth/iu)
    expect(html).not.toContain('src="data:image/svg')
    expect(html).toContain(
      'href="https://example.test/path" target="_blank" rel="noopener noreferrer"',
    )
  })

  it('restricts execution to the fixed sizing helper and applies sandboxing even to direct visits', async () => {
    const response = htmlPreviewResponse(
      renderEmailDocument(
        '<style>.example::after{content:"</body></html>"}</style><p>Hello</p>',
        [],
      ),
    )
    const policy = response.headers.get('content-security-policy')!
    expect(policy).toContain('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    expect(policy).not.toContain('allow-same-origin')
    expect(policy).toContain("connect-src 'none'")
    expect(policy).toContain("form-action 'none'")
    expect(policy).toContain("frame-ancestors 'self'")
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const nonce = /script-src 'nonce-([^']+)'/u.exec(policy)![1]
    const html = await response.text()
    expect(html).toContain(`<p>Hello</p><script nonce="${nonce}">`)
    expect(html.match(/<script\b/gu)).toHaveLength(1)
    expect(html).toContain("type:'simple-inbox-html',ok:true")
  })

  it('renders unpaired surrogates and very deep nesting instead of throwing', () => {
    expect(renderEmailDocument('<p>\uDC00\uDC00 text</p>', [])).toContain(' text</p>')
    expect(renderEmailDocument(`${'<div>'.repeat(10_000)}deep`, [])).toContain('<div>deep</div>')
  })

  it('keeps a CDATA marker in a stylesheet selector as sent', () => {
    const rule = 'p[title="<![CDATA[amount]]>"]{display:block}'
    expect(renderEmailDocument(`<style>${rule}</style><p>Total due</p>`, [])).toContain(rule)
  })

  it('keeps a CDATA marker in a stylesheet background image as sent', () => {
    const rule =
      '.stamp{background-image:url("data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\'><text><![CDATA[PAID]]></text></svg>")}'
    expect(renderEmailDocument(`<style>${rule}</style><p>Receipt</p>`, [])).toContain(rule)
  })

  it('gives a CDATA marker in a stylesheet no extra weight at the size limit', () => {
    const marked = '<style>/*<![CDATA[*/p{color:navy}/*]]>*/</style><p>Invoice</p>'
    const unmarked = marked.replace('<![CDATA[', '123456789')
    const room = ' '.repeat(4_000_000 - renderEmailDocument(unmarked, []).length)
    expect(renderEmailDocument(unmarked + room, [])).toHaveLength(4_000_000)
    expect(renderEmailDocument(marked + room, [])).toHaveLength(4_000_000)
  })

  it('keeps a literal escaped CDATA marker escaped in text and attributes', () => {
    const literal = '&lt;!&amp;#91;CDATA['
    const html = renderEmailDocument(`<p title="${literal}">${literal}</p>`, [])
    expect(html).toContain(`<p title="${literal}">${literal}</p>`)
  })

  it('falls back for absent HTML and refuses oversized previews', async () => {
    expect(await htmlPreviewResponse(null, 404).text()).toContain('ok:false')
    expect(() => renderEmailDocument('x'.repeat(4_000_001), [])).toThrow('request_too_large')
  })
})
