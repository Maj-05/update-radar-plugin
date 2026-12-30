import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRss } from '../lib/sources.mjs'

test('RSS links decode XML once and preserve literal CDATA', () => {
  const [escaped, literal] = parseRss(`<rss>
    <item><guid>42</guid><link> https://example.org/?a=1&amp;b=2 </link></item>
    <item><link><![CDATA[https://example.org/?a=1&amp;b=2]]></link></item>
  </rss>`)
  assert.equal(escaped.url, 'https://example.org/?a=1&b=2')
  assert.equal(escaped.id, '42')
  assert.equal(literal.url, 'https://example.org/?a=1&amp;b=2')
})

test('Atom chooses article links rather than the first API link', () => {
  const [article, implicit, fallback] = parseRss(`<feed>
    <entry><link rel="self" href="/api"/><link href = '/read?a=1&amp;b=2' rel="alternate"/></entry>
    <entry><link rel="enclosure" href="/audio"/><link href="/page"/></entry>
    <entry><link href="/only" rel="self"/></entry>
  </feed>`)
  assert.equal(article.url, '/read?a=1&b=2')
  assert.equal(implicit.url, '/page')
  assert.equal(fallback.url, '/only')
})

test('RSS source uses the subscription address without changing old keys', async t => {
  const url = 'https://example.invalid/feeds/rss'
  const xml = `<rss><channel><item>
    <titleExtra>X</titleExtra><title type="text">&#65; &#x1F680; &amp;#65;</title>
    <description>&#x0; &#55296; &#1114112; &#38;lt;</description>
    <link>../a?q=1&#38;b=2</link>
  </item></channel></rss>`
  const fetch = t.mock.method(globalThis, 'fetch', async target => {
    assert.equal(target, url)
    return new Response(xml)
  })
  const { getSource } = await import('../lib/sources.mjs')
  const [item] = await getSource('rss').fetch('rss:' + url)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(item.id, '../a?q=1&#38;b=2')
  assert.equal(item.url, 'https://example.invalid/a?q=1&b=2')
  assert.equal(item.title, 'A 🚀 &#65;')
  assert.equal(item.desc, '&#x0; &#55296; &#1114112; &lt;')
})

test('Atom bases are scoped to feed, entry and chosen article link', () => {
  const [a,b] = parseRss(`<feed xml:base="/news/">
    <entry xml:base='issue/'><link rel="self" href="api"/>
    <link xml:base = "posts/" href="post&#x31;"/></entry>
    <entry><id>id&#65;</id><link href="next"/></entry>
  </feed>`, 'https://example.invalid/feed')
  assert.equal(a.id, 'post&#x31;')
  assert.equal(a.url, 'https://example.invalid/news/issue/posts/post1')
  assert.equal(b.id, 'id&#65;')
  assert.equal(b.url, 'https://example.invalid/news/next')
})

test('RSS bases, exact names, literal CDATA and legacy title identity', () => {
  const [a,b] = parseRss(`<rss xml:base="https://example.invalid/"><channel xml:base="news/">
    <item xml:base="2026/"><linkExtra>wrong</linkExtra><link xml:base="a/"><![CDATA[post?x=&#65;]]></link></item>
    <item><title>&#65;</title><description><![CDATA[&#65;]]></description></item>
  </channel></rss>`)
  assert.equal(a.url, 'https://example.invalid/news/2026/a/post?x=&#65;')
  assert.equal(b.id, '&#65;')
  assert.equal(b.title, 'A')
  assert.equal(b.desc, '&#65;')
  assert.equal(b.url, '')
})

test('only HTTP(S) schemes are displayed', () => {
  for (const href of ['javascript&#58;void(0)', 'data:text/plain,x', 'file:///tmp/x', 'java&#9;script:x']) {
    const xml = '<feed><entry><link href="' + href + '"/></entry></feed>'
    assert.equal(parseRss(xml)[0].url, '')
    assert.equal(parseRss(xml, 'https://example.invalid/feed')[0].url, '')
  }
})

test('invalid bases are ignored and embedded links are not articles', () => {
  const [item] = parseRss(`<rss xml:base="file:///tmp/"><item>
    <description><![CDATA[<link>/embedded</link>]]></description>
    <link xml:base="https://[">article</link>
  </item></rss>`, 'https://example.invalid/feed')
  assert.equal(item.url, 'https://example.invalid/article')
})
