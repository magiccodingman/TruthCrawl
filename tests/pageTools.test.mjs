import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from '../pack/node_modules/jsdom/lib/api.js';
import { normalizeUrl, classifyUrl, extractPage, parsePageRobots } from '../js/helpers/pageTools.js';

const dom = new JSDOM();
after(() => dom.window.close());
const origin = 'https://fixture.example';
const options = { origin, documentUrl: origin + '/docs/', DOMParser: dom.window.DOMParser };

test('semantic queries, duplicate keys and order survive normalization; fragments do not', () => {
  assert.equal(normalizeUrl(origin + '/product?id=1#top'), origin + '/product?id=1');
  assert.notEqual(normalizeUrl(origin + '/product?id=1'), normalizeUrl(origin + '/product?id=2'));
  assert.equal(normalizeUrl(origin + '/p?b=2&a=1&a=3'), origin + '/p?b=2&a=1&a=3');
  assert.equal(normalizeUrl(origin + '/p?id=1&utm_source=ad', undefined, ['utm_source']), origin + '/p?id=1');
  const rawQuery = origin + '/p?q=a%20b&flag&tag=~&tag=%2f';
  assert.equal(normalizeUrl(rawQuery + '#top', undefined, ['utm_source']), rawQuery);
  assert.equal(normalizeUrl(rawQuery + '&utm_source=ad&%75tm_source=other', undefined, ['utm_source']), rawQuery);
  assert.equal(normalizeUrl(origin + '/p?utm_source=ad&', undefined, ['utm_source']), origin + '/p?');
});

test('relative, query-only and base links use the containing final document URL', () => {
  const page = extractPage('<a href="child">C</a><a href="?page=2">P</a><a href="../sibling">S</a>', options);
  assert.deepEqual(page.links.map(x => x.url), [origin + '/docs/child', origin + '/docs/?page=2', origin + '/sibling']);
  const base = extractPage('<base href="../catalog/"><a href="product.php?id=2">P</a>', options);
  assert.equal(base.links[0].url, origin + '/catalog/product.php?id=2');
  assert.equal(extractPage('<base href="https://outside.example/"><a href="child">C</a>', options).links.length, 0);
});

test('only the first base href counts, including invalid and forbidden first values', () => {
  const later = '<base href="/must-not-win/"><a href="child">Child</a>';
  for (const first of ['http://[invalid]', 'data:text/html,hello', 'javascript:alert(1)', '']) {
    const page = extractPage(`<base href="${first}">${later}`, options);
    assert.equal(page.baseUrl, options.documentUrl, `fallback for first base ${first}`);
    assert.deepEqual(page.links.map(link => link.url), [origin + '/docs/child']);
  }
  const valid = extractPage('<base href="/first/"><base href="/second/"><a href="child">Child</a>', options);
  assert.deepEqual(valid.links.map(link => link.url), [origin + '/first/child']);
  const targetOnly = extractPage('<base target="_blank"><base href="/first-href/"><a href="child">Child</a>', options);
  assert.deepEqual(targetOnly.links.map(link => link.url), [origin + '/first-href/child']);
});

test('unsupported or credential-bearing first bases do not invent local HTTP targets', () => {
  for (const first of ['ftp://files.example/pub/', 'mailto:owner@example.com', 'https://user:pass@fixture.example/private/']) {
    const page = extractPage(`<base href="${first}"><base href="/must-not-win/"><a href="child">Relative</a><a href="${origin}/explicit">Absolute</a>`, options);
    assert.equal(page.baseUrl, first);
    assert.deepEqual(page.links.map(link => link.url), [origin + '/explicit']);
    assert.equal(page.rejectedLinks, 1);
  }
});

test('every path suffix can be HTML; scope and credentials still reject unsafe candidates', () => {
  const page = extractPage('<a href="a.php">P</a><a href="b.aspx">A</a><a href="c.jsp">J</a><a href="asset.pdf">PDF</a>', options);
  assert.equal(page.links.length, 4);
  assert.equal(classifyUrl('https://outside.example/a', { origin }).reason, 'out_of_scope');
  for (const url of ['data:text/html,hello', 'javascript:alert(1)', 'https://user:pass@fixture.example/private']) {
    assert.equal(classifyUrl(url, { origin }).reason, 'invalid_url');
  }
});

test('restrictive meta values, headers, none and matching agent directives are merged', () => {
  const doc = new dom.window.DOMParser().parseFromString('<meta name="ROBOTS" content="index, follow"><meta name="robots" content="none">', 'text/html');
  assert.equal(parsePageRobots(doc, new Headers()).noindex, true);
  assert.equal(parsePageRobots(doc, new Headers()).nofollow, true);
  const empty = new dom.window.DOMParser().parseFromString('', 'text/html');
  assert.equal(parsePageRobots(empty, new Headers({ 'x-robots-tag': 'noindex, nofollow' })).nofollow, true);
  assert.equal(parsePageRobots(empty, new Headers({ 'x-robots-tag': 'googlebot: noindex' })).noindex, false);
  assert.equal(parsePageRobots(empty, new Headers({ 'x-robots-tag': 'truthcrawl: noindex, nofollow' })).nofollow, true);
  assert.equal(parsePageRobots(empty, new Headers({ 'x-robots-tag': 'max-snippet: 0, noindex' })).noindex, true);
});

test('a value directive does not turn its none value into page-wide noindex or nofollow', () => {
  const parser = new dom.window.DOMParser();
  const empty = parser.parseFromString('', 'text/html');
  for (const value of [
    'max-image-preview: none', 'max-image-preview:none', 'MAX-IMAGE-PREVIEW:   NONE',
    'max-snippet: 0, max-video-preview: -1, max-image-preview: none'
  ]) {
    const meta = parser.parseFromString(`<meta name="robots" content="${value}">`, 'text/html');
    for (const robots of [parsePageRobots(meta, new Headers()), parsePageRobots(empty, new Headers({ 'x-robots-tag': value }))]) {
      assert.equal(robots.noindex, false, value);
      assert.equal(robots.nofollow, false, value);
      assert.ok(robots.directives.includes('max-image-preview:none'));
    }
  }
  const mixed = parsePageRobots(empty, new Headers({ 'x-robots-tag': 'truthcrawl: max-image-preview: none, nofollow' }));
  assert.equal(mixed.noindex, false);
  assert.equal(mixed.nofollow, true);
});

test('link examination is bounded and a followable duplicate overrides link nofollow', () => {
  const page = extractPage('<a href="x" rel="nofollow">A</a><a href="x">B</a><a href="y">C</a>', { ...options, maxLinks: 2 });
  assert.equal(page.linksTruncated, true);
  assert.deepEqual(page.links, [{ url: origin + '/docs/x', nofollow: false }]);
});
