import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from '../pack/node_modules/jsdom/lib/api.js';
import { runScan, downloadResults } from '../js/helpers/siteCrawl.js';

const origin = 'https://fixture.example';
const dom = new JSDOM('', { url: origin });
after(() => dom.window.close());
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const xml = urls => '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.map(u => `<url><loc>${u.replaceAll('&', '&amp;')}</loc></url>`).join('') + '</urlset>';

function fixture(pages = {}, overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    url = String(url);
    calls.push({ url, options });
    let spec = pages[url] ?? pages[new URL(url).pathname];
    if (typeof spec === 'function') spec = await spec(url, options);
    if (spec instanceof Response) return spec;
    if (spec == null) spec = { status: 404, body: 'not found', type: 'text/plain' };
    if (typeof spec === 'string') spec = { body: spec };
    const response = new Response(spec.body ?? '', {
      status: spec.status ?? 200,
      headers: { 'content-type': spec.type ?? 'text/html', ...spec.headers }
    });
    Object.defineProperty(response, 'url', { value: spec.finalUrl || url });
    Object.defineProperty(response, 'redirected', { value: Boolean(spec.finalUrl && spec.finalUrl !== url) });
    return response;
  };
  return {
    calls,
    scan: options => runScan({ origin, DOMParser: dom.window.DOMParser, fetchImpl, minDelayMs: 0, maxRetries: 0, timeoutMs: 500, maxDurationMs: 5000, ...overrides, ...options })
  };
}

function reconcile(result) {
  const counts = result.run.counts;
  assert.equal(counts.attempted, counts.fetched + counts.failed + counts.nonHtml + counts.canceled);
  assert.equal(counts.attempted, result.pages.filter(p => p.attempted).length);
  assert.equal(counts.excluded, result.pages.filter(p => p.outcome === 'excluded').length);
  assert.equal(counts.pending, result.pendingUrls.length);
  assert.equal(new Set(result.pages.filter(p => p.attempted).map(p => p.requestedUrl)).size, counts.attempted);
  assert.doesNotThrow(() => JSON.stringify(result));
}

test('full crawl preserves query identity and follows nested dynamic HTML routes', { timeout: 5000 }, async () => {
  const f = fixture({
    '/': '<a href="/docs/">Docs</a>',
    '/docs/': '<a href="child.php?id=1">One</a><a href="child.php?id=2">Two</a>',
    [origin + '/docs/child.php?id=1']: '<h1>One</h1>',
    [origin + '/docs/child.php?id=2']: '<h1>Two</h1>'
  });
  const result = await f.scan();
  assert.equal(result.run.counts.fetched, 4);
  assert.ok(f.calls.some(c => c.url.endsWith('/docs/child.php?id=1')));
  assert.ok(f.calls.some(c => c.url.endsWith('/docs/child.php?id=2')));
  assert.ok(!f.calls.some(c => c.url === origin + '/child.php'));
  reconcile(result);
});

test('redirect final URL is retained and supplies the relative-link base', async () => {
  const f = fixture({ '/': { body: '<a href="child">Child</a>', finalUrl: origin + '/docs/' }, '/docs/child': '<h1>Child</h1>' });
  const result = await f.scan();
  assert.equal(result.pages[0].finalUrl, origin + '/docs/');
  assert.equal(result.pages[0].redirected, true);
  assert.ok(f.calls.some(c => c.url === origin + '/docs/child'));
  reconcile(result);
});

test('late root fanout refills workers without exceeding configured concurrency', async () => {
  let active = 0, peak = 0;
  const pages = { '/': async () => { await pause(10); return Array.from({ length: 10 }, (_, i) => `<a href="/p${i}">P</a>`).join(''); } };
  for (let i = 0; i < 10; i++) pages['/p' + i] = async () => { active++; peak = Math.max(peak, active); await pause(15); active--; return '<h1>Page</h1>'; };
  const f = fixture(pages);
  const result = await f.scan({ concurrency: 6 });
  assert.ok(peak > 1, `expected replenished workers, saw ${peak}`);
  assert.ok(peak <= 6);
  assert.equal(result.run.counts.fetched, 11);
  reconcile(result);
});

test('mixed outcomes and a cap have exact counts instead of counting unfetched links', async () => {
  const f = fixture({ '/': '<a href="/hidden">H</a><a href="/broken">B</a><a href="/later">L</a>', '/hidden': '<meta name="robots" content="noindex">', '/broken': { status: 404 } });
  const result = await f.scan({ maxPages: 3, concurrency: 1 });
  assert.equal(result.run.status, 'partial');
  assert.equal(result.run.stopReason, 'page_limit');
  assert.deepEqual(result.run.counts, { discovered: 4, attempted: 3, fetched: 2, failed: 1, nonHtml: 0, excluded: 0, canceled: 0, pending: 1, noindex: 1 });
  assert.equal(result.pages.find(p => p.requestedUrl.endsWith('/broken')).status, 404);
  reconcile(result);
});

test('non-HTML is classified and MIME is authoritative for dynamic suffixes', async () => {
  const f = fixture({ '/': '<a href="/index.php">P</a><a href="/download">PDF</a>', '/index.php': '<h1>PHP</h1>', '/download': { body: '%PDF-1.7', type: 'application/pdf' } });
  const result = await f.scan();
  assert.equal(result.run.counts.fetched, 2);
  assert.equal(result.run.counts.nonHtml, 1);
  const pdf = result.pages.find(p => p.requestedUrl.endsWith('/download'));
  assert.equal(pdf.html, null);
  assert.equal(pdf.success, false);
  assert.equal(pdf.contentType, 'application/pdf');
  reconcile(result);
});

test('invalid seeds never dispatch and cross-origin final responses never get parsed', async () => {
  const f = fixture({ '/': { body: '<a href="/should-not-follow">x</a>', finalUrl: 'https://outside.example/' } });
  const result = await f.scan({ seedUrls: ['https://outside.example/secret', 'data:text/html,hello', 'https://user:pass@fixture.example/x'] });
  assert.ok(f.calls.every(c => new URL(c.url).origin === origin));
  assert.equal(result.run.counts.excluded, 3);
  assert.equal(result.pages.find(p => p.attempted).error.code, 'out_of_scope_redirect');
  assert.ok(!f.calls.some(c => c.url.endsWith('/should-not-follow')));
  assert.ok(!JSON.stringify(result).includes('user:pass'));
  reconcile(result);
});

test('robots disallow and page nofollow are respected; override is explicit in output', async () => {
  const pages = {
    '/robots.txt': { body: 'User-agent: *\nDisallow: /private', type: 'text/plain' },
    '/': '<a href="/private">P</a><a href="/none">N</a>',
    '/private': '<h1>Private</h1>', '/none': '<meta name="robots" content="none"><a href="/hidden">H</a>', '/hidden': '<h1>Hidden</h1>'
  };
  const f = fixture(pages);
  const respected = await f.scan();
  assert.ok(!f.calls.some(c => c.url.endsWith('/private') || c.url.endsWith('/hidden')));
  assert.equal(respected.run.counts.excluded, 1);
  assert.equal(respected.run.counts.noindex, 1);
  reconcile(respected);
  const override = fixture(pages);
  const ignored = await override.scan({ robotsMode: 'ignore' });
  assert.ok(override.calls.some(c => c.url.endsWith('/private')));
  assert.ok(override.calls.some(c => c.url.endsWith('/hidden')));
  assert.equal(ignored.run.policy.robotsMode, 'ignore');
  reconcile(ignored);
});

test('robots network failure fails closed; HTTP 404 permits normal link crawling', async () => {
  const denied = fixture({ '/robots.txt': { status: 503, body: 'unavailable' }, '/': '<h1>Root</h1>' });
  const result = await denied.scan();
  assert.equal(result.run.status, 'failed');
  assert.equal(result.run.stopReason, 'robots_unreachable');
  assert.equal(result.run.counts.attempted, 0);
  assert.ok(!denied.calls.some(c => c.url === origin + '/'));
  const allowed = await fixture({ '/': '<h1>Root</h1>' }).scan();
  assert.equal(allowed.run.counts.fetched, 1);
});

test('cancel during discovery settles even if the mocked fetch ignores its signal', async () => {
  const controller = new AbortController();
  const f = fixture({ '/robots.txt': () => new Promise(() => {}) });
  const promise = f.scan({ signal: controller.signal });
  await pause(5); controller.abort();
  const result = await promise;
  assert.equal(result.run.status, 'canceled');
  assert.equal(result.run.counts.attempted, 0);
  assert.equal(f.calls.length, 1);
  reconcile(result);
});

test('cancel in-flight pages stops further scheduling and returns honest partial records', async () => {
  const controller = new AbortController();
  const f = fixture({ '/': '<a href="/a">A</a><a href="/b">B</a>', '/a': () => new Promise(() => {}), '/b': '<h1>B</h1>' });
  const promise = f.scan({ signal: controller.signal, concurrency: 1 });
  for (let i = 0; i < 100 && !f.calls.some(c => c.url.endsWith('/a')); i++) await pause(2);
  controller.abort();
  const result = await promise;
  assert.equal(result.run.status, 'canceled');
  assert.equal(result.run.counts.canceled, 1);
  assert.equal(result.run.counts.pending, 1);
  assert.ok(!f.calls.some(c => c.url.endsWith('/b')));
  reconcile(result);
});

test('session deadline is bounded independently of per-request timeout', async () => {
  const f = fixture({ '/robots.txt': () => new Promise(() => {}) });
  const result = await f.scan({ timeoutMs: 2000, maxDurationMs: 25 });
  assert.equal(result.run.stopReason, 'session_timeout');
  assert.equal(result.run.status, 'failed');
  assert.ok(result.run.durationMs < 1000);
});

test('sitemap self-cycle and malformed XML terminate with visible diagnostics', async () => {
  const f = fixture({ '/robots.txt': { body: 'Sitemap: ' + origin + '/loop.xml', type: 'text/plain' }, '/loop.xml': { body: '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>' + origin + '/loop.xml</loc></sitemap></sitemapindex>', type: 'application/xml' }, '/': '<h1>Root</h1>' });
  const result = await f.scan();
  assert.equal(f.calls.filter(c => c.url.endsWith('/loop.xml')).length, 1);
  assert.equal(result.run.counts.fetched, 1);
  const invalid = await fixture({ '/robots.txt': { body: 'Sitemap: ' + origin + '/bad.xml', type: 'text/plain' }, '/bad.xml': { body: '<urlset><url>', type: 'application/xml' }, '/': '<h1>Root</h1>' }).scan();
  assert.ok(invalid.issues.length > 0);
  assert.ok(invalid.sitemaps.some(s => s.state === 'error'));
  assert.equal(invalid.run.status, 'partial');
  assert.equal(invalid.run.stopReason, 'discovery_errors');
});

test('incremental discovery lets pages run before later sitemap requests finish', async () => {
  let release;
  const f = fixture({
    '/robots.txt': { body: `Sitemap: ${origin}/one.xml\nSitemap: ${origin}/two.xml`, type: 'text/plain' },
    '/one.xml': { body: xml([origin + '/one']), type: 'application/xml' },
    '/two.xml': () => new Promise(resolve => { release = resolve; }),
    '/': '<h1>Root</h1>', '/one': '<h1>One</h1>'
  });
  const promise = f.scan();
  for (let i = 0; i < 100 && !f.calls.some(c => c.url.endsWith('/one')); i++) await pause(2);
  assert.ok(f.calls.some(c => c.url.endsWith('/one')));
  assert.ok(release);
  release({ body: xml([]), type: 'application/xml' });
  const result = await promise;
  assert.equal(result.pages.find(p => p.requestedUrl.endsWith('/one')).inSitemap, true);
  reconcile(result);
});

test('cancel keeps completed sitemap records and the interrupted discovery record', async () => {
  const controller = new AbortController();
  const f = fixture({
    '/robots.txt': { body: `Sitemap: ${origin}/one.xml\nSitemap: ${origin}/two.xml`, type: 'text/plain' },
    '/one.xml': { body: xml([origin + '/one']), type: 'application/xml' },
    '/two.xml': () => new Promise(() => {}),
    '/': '<h1>Root</h1>', '/one': '<h1>One</h1>'
  });
  const promise = f.scan({ signal: controller.signal });
  for (let i = 0; i < 100 && (!f.calls.some(c => c.url.endsWith('/two.xml')) || !f.calls.some(c => c.url.endsWith('/one'))); i++) await pause(2);
  controller.abort();
  const result = await promise;
  assert.equal(result.run.status, 'canceled');
  assert.equal(result.sitemaps.length, 2);
  assert.equal(result.sitemaps[0].state, 'loaded');
  assert.equal(result.sitemaps[0].acceptedUrls, 1);
  assert.equal(result.sitemaps[1].url, origin + '/two.xml');
  assert.ok(result.pages.some(p => p.requestedUrl.endsWith('/one') && p.inSitemap));
  reconcile(result);
});

test('failed requests retain retry and duration metadata', async () => {
  const f = fixture({ '/': () => new Promise(() => {}) });
  const result = await f.scan({ timeoutMs: 5, maxRetries: 1, maxRetryDelayMs: 0 });
  const page = result.pages.find(p => p.attempted);
  assert.equal(page.error.code, 'timeout');
  assert.equal(page.attempts, 2);
  assert.ok(page.durationMs >= 5);
  assert.equal(result.run.counts.failed, 1);
  reconcile(result);
});

test('large crawls keep exactly one record per URL and export unique immutable snapshots', { timeout: 20000 }, async () => {
  const urls = Array.from({ length: 1002 }, (_, i) => origin + '/p' + i);
  const pages = { '/robots.txt': { body: 'Sitemap: ' + origin + '/map.xml', type: 'text/plain' }, '/map.xml': { body: xml(urls), type: 'application/xml' } };
  for (const u of urls) pages[u] = { status: 404, body: '' };
  const f = fixture(pages);
  const result = await f.scan({ startUrl: urls[0], maxPages: 2000, maxDurationMs: 15000 });
  assert.equal(result.run.counts.attempted, 1002);
  assert.equal(result.pages.length, 1002);
  reconcile(result);
  const blobs = [];
  const names = [];
  const oldClick = dom.window.HTMLAnchorElement.prototype.click;
  dom.window.HTMLAnchorElement.prototype.click = function () { names.push(this.download); };
  try {
    const fakeURL = { createObjectURL: blob => { blobs.push(blob); return 'blob:fixture/' + blobs.length; }, revokeObjectURL() {} };
    await Promise.all([downloadResults(result, { document: dom.window.document, URL: fakeURL, Blob, revokeDelayMs: 0 }), downloadResults(result, { document: dom.window.document, URL: fakeURL, Blob, revokeDelayMs: 0 })]);
    assert.equal(names.length, 2);
    assert.equal(new Set(names).size, 2);
    for (const blob of blobs) {
      const data = JSON.parse(await blob.text());
      assert.equal(data.pages.length, 1002);
      assert.equal(new Set(data.pages.map(p => p.requestedUrl)).size, 1002);
    }
  } finally { dom.window.HTMLAnchorElement.prototype.click = oldClick; }
});

test('frontier and query variant budgets produce explicit partial results', async () => {
  const f = fixture({ '/': Array.from({ length: 10 }, (_, i) => `<a href="/p?id=${i}">P</a>`).join(''), '/p': '<h1>Page</h1>' });
  const result = await f.scan({ maxQueryVariantsPerPath: 2, maxUrls: 3 });
  assert.equal(result.run.counts.discovered, 3);
  assert.equal(result.run.status, 'partial');
  assert.ok(result.run.partialReasons.length > 0);
  reconcile(result);
});

test('invalid configuration fails before issuing requests or export', async () => {
  const f = fixture();
  await assert.rejects(f.scan({ maxPages: 0 }), /maxPages/);
  await assert.rejects(f.scan({ concurrency: Infinity }), /concurrency/);
  await assert.rejects(f.scan({ credentials: 'include' }), /credentials/);
  await assert.rejects(downloadResults({ run: { status: 'running' } }), /settled/);
  assert.equal(f.calls.length, 0);
});
