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
