import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { JSDOM } from '../pack/node_modules/jsdom/lib/api.js';
import { createRequestClient } from '../js/helpers/request.js';
import { parseRobots } from '../js/helpers/robots.js';
import { discoverSitemaps } from '../js/helpers/sitemaps.js';

const ORIGIN = 'https://fixture.test';
const NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const parserWindow = new JSDOM('').window;
after(() => parserWindow.close());
const urlset = locations => `<urlset xmlns="${NS}">${locations.map(url => `<url><loc>${url.replace(/&/g, '&amp;')}</loc></url>`).join('')}</urlset>`;
const index = locations => `<sitemapindex xmlns="${NS}">${locations.map(url => `<sitemap><loc>${url}</loc></sitemap>`).join('')}</sitemapindex>`;
const code = expected => error => { assert.equal(error.code, expected); return true; };

function fixture(routes, options = {}) {
  const calls = [];
  const client = createRequestClient({
    minDelayMs: 0, maxRetries: 0, ...options,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const route = routes[url];
      if (!route) throw new Error(`Unexpected fixture request: ${url}`);
      if (route instanceof Error) throw route;
      if (typeof route === 'function') return route(url, init);
      const response = new Response(route.body ?? '', { status: route.status ?? 200, headers: route.headers });
      Object.defineProperty(response, 'url', { value: route.finalUrl || url });
      Object.defineProperty(response, 'redirected', { value: Boolean(route.finalUrl && route.finalUrl !== url) });
      return response;
    }
  });
  return { ...client, calls };
}

function discover(client, options = {}) {
  return discoverSitemaps({ origin: ORIGIN, request: client.request, DOMParser: parserWindow.DOMParser, ...options });
}

test('robots merges matching specific groups without inheriting wildcard restrictions', () => {
  const robots = parseRobots(`
    Disallow: /orphan
    User-agent: *
    Disallow: /
    User-agent: Truth
    Disallow: /less-specific
    User-agent: TruthCrawl
    Disallow: /private
    Allow: /private/public
    Sitemap: ${ORIGIN}/one.xml
    User-agent: truthcrawl
    Disallow: /other
    Disallow: /tie
    Allow: /tie
    Sitemap: ${ORIGIN}/one.xml
  `);
  assert.equal(robots.matchedGroups, 2);
  assert.equal(robots.isAllowed(`${ORIGIN}/private/record`), false);
  assert.equal(robots.isAllowed(`${ORIGIN}/private/public/page`), true);
  assert.equal(robots.isAllowed(`${ORIGIN}/other`), false);
  assert.equal(robots.isAllowed(`${ORIGIN}/tie`), true);
  assert.equal(robots.isAllowed(`${ORIGIN}/orphan`), true);
  assert.equal(robots.isAllowed(`${ORIGIN}/less-specific`), true);
  assert.deepEqual(robots.sitemaps, [`${ORIGIN}/one.xml`]);
  assert.equal(parseRobots('User-agent: *\nDisallow: /\nUser-agent: TruthCrawl\nDisallow:').isAllowed(`${ORIGIN}/open`), true);
  assert.equal(parseRobots('User-agent: SomebodyElse\nDisallow: /\nUser-agent: *\nDisallow: /closed').isAllowed(`${ORIGIN}/closed`), false);
});

test('robots wildcard/end rules, octet normalization, literal metacharacters, and case are correct', () => {
  const robots = parseRobots(`User-agent: *
Disallow: /private/*
Allow: /private/public$
Disallow: /*?secret=*
Disallow: /caf%C3%A9
Disallow: /encoded%2Fsegment
Disallow: /tilde/~
Disallow: /literal%2A
Disallow: /money%24
Disallow: /Case
Disallow: /bad%xx
Disallow: /file[1].html$
`);
  for (const path of ['/private/no', '/private/public/extra', '/a?secret=yes', '/café', '/encoded%2fsegment', '/tilde/%7e', '/literal*', '/money$', '/Case', '/bad%xx', '/file[1].html']) {
    assert.equal(robots.isAllowed(ORIGIN + path), false, path);
  }
  for (const path of ['/private/public', '/encoded/segment', '/case', '/file1.html']) {
    assert.equal(robots.isAllowed(ORIGIN + path), true, path);
  }
  assert.equal(parseRobots('User-agent: *\nDisallow: /').isAllowed(`${ORIGIN}/robots.txt`), true);
  assert.equal(robots.isAllowed('data:text/plain,hello'), false);
  assert.equal(robots.isAllowed('https://user:secret@fixture.test/private'), false);
  const manyWildcards = parseRobots(`User-agent: *\nDisallow: /${'*a'.repeat(200)}z$`);
  assert.equal(manyWildcards.isAllowed(ORIGIN + '/' + 'a'.repeat(1000)), true);
});

test('sitemap records do not terminate a robots group', () => {
  const robots = parseRobots(`User-agent: TruthCrawl\nSitemap: ${ORIGIN}/map.xml\nUser-agent: OtherBot\nDisallow: /private`);
  assert.equal(robots.isAllowed(`${ORIGIN}/private`), false);
  assert.equal(robots.isAllowed(`${ORIGIN}/open`), true);
});

test('request metadata preserves query, headers, final URL, charset, and explicit credential policy', async () => {
  const url = `${ORIGIN}/page?id=1&id=2`;
  const client = fixture({ [url]: { body: '<h1>hello</h1>', finalUrl: `${ORIGIN}/final/`, headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex' } } });
  const result = await client.request(url + '#fragment');
  assert.equal(result.requestedUrl, url);
  assert.equal(result.finalUrl, `${ORIGIN}/final/`);
  assert.equal(result.redirected, true);
  assert.equal(result.headers.get('x-robots-tag'), 'noindex');
  assert.equal(result.text, '<h1>hello</h1>');
  assert.equal(result.bytes, 14);
  assert.equal(result.attempts, 1);
  assert.equal(client.calls[0].init.credentials, 'omit');
  assert.equal(client.calls[0].init.referrerPolicy, 'no-referrer');
  assert.equal(client.stats.totalBytes, result.bytes);
  const options = { fetchImpl: async () => new Response('captured'), minDelayMs: 0 };
  const captured = createRequestClient(options);
  options.fetchImpl = () => { throw new Error('must not be called'); };
  assert.equal((await captured.request(url)).text, 'captured');
});

test('request rejects credential-bearing and unsupported URLs before dispatch', async () => {
  let calls = 0;
  const client = createRequestClient({ fetchImpl: () => { calls++; }, minDelayMs: 0 });
  for (const url of ['data:text/plain,x', '/relative', 'https://user:secret@fixture.test/']) {
    await assert.rejects(client.request(url), code('invalid_url'));
  }
  assert.equal(calls, 0);
});

test('stream byte limits apply even to lying Content-Length headers and cancel the reader', async () => {
  let cancelled = false;
  const client = createRequestClient({
    minDelayMs: 0, maxRetries: 0, maxResponseBytes: 10,
    fetchImpl: async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(8)); },
      cancel() { cancelled = true; }
    }), { headers: { 'content-length': '1' } })
  });
  await assert.rejects(client.request(`${ORIGIN}/large`), code('byte_limit'));
  assert.equal(cancelled, true);
  assert.equal(client.stats.receivedBytes, 16);
  assert.equal(client.stats.retries, 0);
  const declared = fixture({ [`${ORIGIN}/large`]: { body: 'small', headers: { 'content-length': '9999' } } }, { maxResponseBytes: 10 });
  await assert.rejects(declared.request(`${ORIGIN}/large`), code('byte_limit'));
  assert.equal(declared.stats.receivedBytes, 0);
});

test('concurrent requests share the total body budget and cannot dispatch after exhaustion', async () => {
  let calls = 0;
  const client = createRequestClient({
    minDelayMs: 0, maxRetries: 0, maxTotalBytes: 10,
    fetchImpl: async () => { calls++; return new Response('123456'); }
  });
  const outcomes = await Promise.allSettled([client.request(`${ORIGIN}/a`), client.request(`${ORIGIN}/b`)]);
  assert.ok(outcomes.some(result => result.status === 'rejected' && result.reason.code === 'total_byte_limit'));
  assert.equal(client.stats.totalBytes, 12);
  const before = calls;
  await assert.rejects(client.request(`${ORIGIN}/c`), code('total_byte_limit'));
  assert.equal(calls, before);
});

test('gzip file decoding is bounded and HTTP gzip that Fetch already decoded is not decoded twice', async () => {
  const body = urlset([`${ORIGIN}/one`]);
  const gzip = gzipSync(body);
  const client = fixture({
    [`${ORIGIN}/raw.xml.gz`]: { body: gzip, headers: { 'content-type': 'application/gzip' } },
    [`${ORIGIN}/http.xml`]: { body, headers: { 'content-encoding': 'gzip', 'content-type': 'application/xml' } }
  });
  const raw = await client.request(`${ORIGIN}/raw.xml.gz`, { kind: 'sitemap' });
  assert.equal(raw.text, body);
  assert.equal(raw.bytes, Buffer.byteLength(body));
  assert.equal(client.stats.totalBytes, gzip.length + Buffer.byteLength(body));
  assert.equal((await client.request(`${ORIGIN}/http.xml`)).text, body);
  const bomb = fixture({ [`${ORIGIN}/bomb.gz`]: { body: gzipSync('x'.repeat(5000)) } }, { maxResponseBytes: 256, maxTotalBytes: 10000 });
  await assert.rejects(bomb.request(`${ORIGIN}/bomb.gz`), code('byte_limit'));
  assert.equal(bomb.stats.retries, 0);
  const corrupt = fixture({ [`${ORIGIN}/broken.gz`]: { body: new Uint8Array([0x1f, 0x8b, 0x01, 0x02]) } }, { maxRetries: 1 });
  await assert.rejects(corrupt.request(`${ORIGIN}/broken.gz`), code('decompression_error'));
  assert.equal(corrupt.calls.length, 1);
});

test('declared charset is decoded and unsupported labels are explicit errors', async () => {
  const client = fixture({
    [`${ORIGIN}/latin`]: { body: new Uint8Array([0x63, 0x61, 0x66, 0xe9]), headers: { 'content-type': 'text/html; charset=windows-1252' } },
    [`${ORIGIN}/unsupported`]: { body: 'text', headers: { 'content-type': 'text/html; charset=not-a-real-encoding' } }
  });
  assert.equal((await client.request(`${ORIGIN}/latin`)).text, 'café');
  await assert.rejects(client.request(`${ORIGIN}/unsupported`), code('unsupported_charset'));
});

test('timeouts bound noncooperative fetch promises and stalled stream reads', async () => {
  let fetchSignal;
  const hangingFetch = createRequestClient({
    minDelayMs: 0, maxRetries: 0, timeoutMs: 20,
    fetchImpl: (_url, options) => { fetchSignal = options.signal; return new Promise(() => {}); }
  });
  await assert.rejects(hangingFetch.request(`${ORIGIN}/hang`), code('timeout'));
  assert.equal(fetchSignal.aborted, true);
  let cancelled = false;
  const hangingBody = createRequestClient({
    minDelayMs: 0, maxRetries: 0, timeoutMs: 20,
    fetchImpl: async () => new Response(new ReadableStream({
      pull() { return new Promise(() => {}); },
      cancel() { cancelled = true; }
    }))
  });
  await assert.rejects(hangingBody.request(`${ORIGIN}/body`), code('timeout'));
  assert.equal(cancelled, true);
});

test('abort guards cancel late fetch bodies and pending rate-gate work', async () => {
  const controller = new AbortController();
  let finishFetch;
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  const client = createRequestClient({ signal: controller.signal, minDelayMs: 0, maxRetries: 0, fetchImpl: () => {
    fetchStarted(); return new Promise(resolve => { finishFetch = resolve; });
  } });
  const pending = client.request(`${ORIGIN}/late`);
  await started;
  controller.abort();
  await assert.rejects(pending, code('aborted'));
  let cancelled = false;
  finishFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(cancelled, true);

  const secondController = new AbortController();
  let calls = 0;
  const spaced = createRequestClient({ signal: secondController.signal, minDelayMs: 1000, maxRetries: 0, fetchImpl: async () => { calls++; return new Response('ok'); } });
  await spaced.request(`${ORIGIN}/first`);
  const waiting = spaced.request(`${ORIGIN}/queued`);
  secondController.abort();
  await assert.rejects(waiting, code('aborted'));
  assert.equal(calls, 1);
});

test('retries share rate spacing and short Retry-After cooldowns with other requests', async () => {
  const starts = [];
  const client = createRequestClient({
    minDelayMs: 8, maxRetries: 1, maxRetryDelayMs: 100,
    fetchImpl: async () => {
      starts.push(Date.now());
      return starts.length === 1 ? new Response('busy', { status: 429, headers: { 'retry-after': '0.04' } }) : new Response('ok');
    }
  });
  const results = await Promise.all([client.request(`${ORIGIN}/a`), client.request(`${ORIGIN}/b`)]);
  assert.ok(results.every(result => result.ok));
  assert.equal(starts.length, 3);
  assert.equal(client.stats.retries, 1);
  assert.ok(starts[1] - starts[0] >= 35, `Retry-After gap was ${starts[1] - starts[0]}ms`);
  assert.ok(starts[2] - starts[1] >= 6, `Rate spacing was ${starts[2] - starts[1]}ms`);
});

test('long Retry-After stops future dispatch rather than retrying earlier than requested', async () => {
  let calls = 0;
  const client = createRequestClient({
    minDelayMs: 0, maxRetryDelayMs: 20, maxRetries: 2,
    fetchImpl: async () => { calls++; return new Response('busy', { status: 429, headers: { 'retry-after': '60' } }); }
  });
  assert.equal((await client.request(`${ORIGIN}/busy`)).status, 429);
  await assert.rejects(client.request(`${ORIGIN}/next`), code('retry_after_limit'));
  assert.equal(calls, 1);
  assert.equal(client.stats.stopReason, 'retry_after_limit');
});

test('concurrent failures own their request metadata and body errors retain response metadata', async () => {
  const rateLimited = createRequestClient({
    minDelayMs: 0, maxRetryDelayMs: 20, maxRetries: 0,
    fetchImpl: async () => new Response('busy', { status: 429, headers: { 'retry-after': '60' } })
  });
  await rateLimited.request(`${ORIGIN}/first`);
  const failures = await Promise.allSettled([rateLimited.request(`${ORIGIN}/a`), rateLimited.request(`${ORIGIN}/b`)]);
  assert.ok(failures.every(result => result.status === 'rejected'));
  assert.notEqual(failures[0].reason, failures[1].reason);
  assert.equal(failures[0].reason.requestedUrl, `${ORIGIN}/a`);
  assert.equal(failures[1].reason.requestedUrl, `${ORIGIN}/b`);
  assert.equal(failures[0].reason.status, 429);
  assert.equal(failures[0].reason.retryAfterMs, 60000);
  assert.equal(failures[0].reason.attempts, 0);
  const oversized = fixture({
    [`${ORIGIN}/source`]: { body: '12345678901', finalUrl: `${ORIGIN}/final/`, headers: { 'content-type': 'text/html; charset=utf-8' } }
  }, { maxResponseBytes: 10 });
  await assert.rejects(oversized.request(`${ORIGIN}/source`), error => {
    assert.equal(error.code, 'byte_limit');
    assert.equal(error.status, 200);
    assert.equal(error.finalUrl, `${ORIGIN}/final/`);
    assert.equal(error.contentType, 'text/html; charset=utf-8');
    assert.equal(error.redirected, true);
    assert.equal(error.attempts, 1);
    assert.equal(typeof error.durationMs, 'number');
    return true;
  });
});

test('network and HTTP retries have a finite attempt limit', async () => {
  let calls = 0;
  const network = createRequestClient({ minDelayMs: 0, maxRetryDelayMs: 0, maxRetries: 1, fetchImpl: async () => { calls++; throw new Error('network down'); } });
  await assert.rejects(network.request(`${ORIGIN}/network`), code('network_error'));
  assert.equal(calls, 2);
  const http = fixture({ [`${ORIGIN}/http`]: { status: 503, body: 'busy' } }, { maxRetryDelayMs: 0, maxRetries: 1 });
  const result = await http.request(`${ORIGIN}/http`);
  assert.equal(result.status, 503);
  assert.equal(result.attempts, 2);
  assert.equal(http.calls.length, 2);
});

test('robots 4xx allows fallback discovery, while missing fallback 404 is informational', async () => {
  const client = fixture({ [`${ORIGIN}/robots.txt`]: { status: 404 }, [`${ORIGIN}/sitemap.xml`]: { status: 404 } });
  const result = await discover(client);
  assert.equal(result.robots.state, 'unavailable');
  assert.equal(result.robots.isAllowed(`${ORIGIN}/anything`), true);
  assert.equal(result.sitemaps[0].state, 'unavailable');
  assert.equal(result.sitemaps[0].source, 'fallback');
  assert.equal(result.issues.some(issue => issue.severity === 'error'), false);
  assert.equal(result.truncated, false);
});

test('robots server/network/429 failures deny respect mode and never trigger fallback', async () => {
  for (const route of [{ status: 503 }, { status: 429 }, new Error('offline')]) {
    const client = fixture({ [`${ORIGIN}/robots.txt`]: route }, { maxRetryDelayMs: 0 });
    const result = await discover(client);
    assert.equal(result.robots.defaultDeny, true);
    assert.equal(result.robots.isAllowed(`${ORIGIN}/page`), false);
    assert.equal(client.calls.length, 1);
    assert.ok(result.issues.some(issue => issue.severity === 'error'));
  }
  const ignored = fixture({ [`${ORIGIN}/robots.txt`]: { status: 503 } }, { maxRetryDelayMs: 0 });
  const overridden = await discover(ignored, { robotsMode: 'ignore' });
  assert.equal(overridden.robots.defaultDeny, false);
  assert.equal(overridden.robots.isAllowed(`${ORIGIN}/page`), true);
  assert.equal(overridden.robots.overridden, true);
  assert.ok(overridden.issues.some(issue => issue.code === 'robots_override' && issue.severity === 'info'));
  assert.equal(ignored.calls.length, 1);
});

test('sitemap discovery waits for robots policy, preserves query semantics, and filters unsafe locs', async () => {
  const client = fixture({
    [`${ORIGIN}/robots.txt`]: { body: `User-agent: *\nDisallow: /private\nSitemap: ${ORIGIN}/map.xml` },
    [`${ORIGIN}/map.xml`]: { body: urlset([`${ORIGIN}/product?id=1`, `${ORIGIN}/product?id=2`, `${ORIGIN}/product?id=1#fragment`, 'https://foreign.test/one', 'data:text/plain,bad', 'https://user:secret@fixture.test/private']) }
  });
  let policyKnown = false;
  const emitted = [];
  const result = await discover(client, {
    onRobots(robots) { assert.equal(robots.isAllowed(`${ORIGIN}/private`), false); policyKnown = true; },
    onUrl(url) { assert.equal(policyKnown, true); emitted.push(url); }
  });
  assert.deepEqual(result.urls, [`${ORIGIN}/product?id=1`, `${ORIGIN}/product?id=2`]);
  assert.deepEqual(emitted, result.urls);
  assert.equal(client.calls.length, 2);
  assert.ok(result.issues.some(issue => issue.code === 'out_of_scope'));
  assert.ok(result.issues.filter(issue => issue.code === 'invalid_url').length >= 2);
  assert.ok(!JSON.stringify(result).includes('user:secret'));
});

test('sitemap cycles and duplicate references terminate without refetching documents', async () => {
  const client = fixture({
    [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/a.xml\nSitemap: ${ORIGIN}/a.xml` },
    [`${ORIGIN}/a.xml`]: { body: index([`${ORIGIN}/a.xml`, `${ORIGIN}/b.xml`, `${ORIGIN}/b.xml`]) },
    [`${ORIGIN}/b.xml`]: { body: index([`${ORIGIN}/a.xml`, `${ORIGIN}/pages.xml`]) },
    [`${ORIGIN}/pages.xml`]: { body: urlset([`${ORIGIN}/one`]) }
  });
  const result = await discover(client);
  assert.deepEqual(result.urls, [`${ORIGIN}/one`]);
  assert.equal(client.calls.length, 4);
  assert.ok(result.duplicateReferences >= 3);
  assert.equal(result.truncated, false);
});

test('sitemap depth, document, URL and consumer budgets are explicit and bounded', async () => {
  const routes = {
    [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/a.xml` },
    [`${ORIGIN}/a.xml`]: { body: index([`${ORIGIN}/b.xml`, `${ORIGIN}/c.xml`]) },
    [`${ORIGIN}/b.xml`]: { body: urlset([`${ORIGIN}/one`, `${ORIGIN}/two`, `${ORIGIN}/three`]) },
    [`${ORIGIN}/c.xml`]: { body: urlset([`${ORIGIN}/four`]) }
  };
  const documents = fixture(routes);
  const bounded = await discover(documents, { maxSitemaps: 2 });
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.stopReason, 'max_sitemaps');
  assert.equal(documents.calls.length, 3);
  const depth = fixture(routes);
  assert.equal((await discover(depth, { maxDepth: 0 })).stopReason, 'max_depth');
  assert.equal(depth.calls.length, 2);
  const urls = fixture(routes);
  const limited = await discover(urls, { maxUrls: 2 });
  assert.deepEqual(limited.urls, [`${ORIGIN}/one`, `${ORIGIN}/two`]);
  assert.equal(limited.stopReason, 'max_urls');
  assert.equal(urls.calls.length, 3);
  const consumer = fixture(routes);
  const stopped = await discover(consumer, { onUrl: () => false });
  assert.equal(stopped.stopReason, 'consumer_stop');
  assert.equal(stopped.urls.length, 1);
});

test('valid empty sitemap differs from malformed XML, wrong root/namespace, and declared HTTP failure', async () => {
  const cases = [
    [urlset([]), null],
    ['<urlset><url></urlset>', 'invalid_xml'],
    ['<html><body>login page</body></html>', 'invalid_sitemap_root'],
    ['<urlset xmlns="urn:wrong"/>', 'invalid_sitemap_namespace'],
    ['<urlset/>', 'invalid_sitemap_namespace'],
    ['<!DOCTYPE urlset [<!ENTITY x "bad">]><urlset/>', 'xml_doctype']
  ];
  for (const [body, expected] of cases) {
    const client = fixture({ [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/map.xml` }, [`${ORIGIN}/map.xml`]: { body } });
    const result = await discover(client);
    if (expected) {
      assert.equal(result.sitemaps[0].error, expected);
      assert.ok(result.issues.some(issue => issue.code === expected && issue.severity === 'error'));
    } else {
      assert.equal(result.sitemaps[0].state, 'empty');
      assert.equal(result.issues.length, 0);
    }
  }
  const missing = fixture({ [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/map.xml` }, [`${ORIGIN}/map.xml`]: { status: 404 } });
  const result = await discover(missing);
  assert.ok(result.issues.some(issue => issue.code === 'sitemap_http_error' && issue.severity === 'error'));
  assert.equal(missing.calls.length, 2); // Declared failure does not silently become fallback success.
});

test('sitemap sources and final redirects require allowed origins and no credentials', async () => {
  const sources = fixture({ [`${ORIGIN}/robots.txt`]: { body: 'Sitemap: https://foreign.test/map.xml\nSitemap: data:text/plain,bad\nSitemap: https://user:secret@fixture.test/map.xml' } });
  const blocked = await discover(sources);
  assert.equal(sources.calls.length, 1);
  assert.equal(blocked.issues.length, 3);
  const redirected = fixture({ [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/map.xml` }, [`${ORIGIN}/map.xml`]: { body: urlset([`${ORIGIN}/one`]), finalUrl: 'https://foreign.test/map.xml' } });
  const rejected = await discover(redirected);
  assert.equal(rejected.urls.length, 0);
  assert.equal(rejected.sitemaps[0].error, 'out_of_scope');
  const allowed = fixture({ [`${ORIGIN}/robots.txt`]: { body: 'Sitemap: https://cdn.test/map.xml' }, 'https://cdn.test/map.xml': { body: urlset([`${ORIGIN}/one`, 'https://cdn.test/not-a-page']) } });
  const approved = await discover(allowed, { allowedSitemapOrigins: [ORIGIN, 'https://cdn.test'] });
  assert.deepEqual(approved.urls, [`${ORIGIN}/one`]);
  const robotsRedirect = fixture({ [`${ORIGIN}/robots.txt`]: { body: 'User-agent: *\nAllow: /', finalUrl: 'https://foreign.test/robots.txt' } });
  assert.equal((await discover(robotsRedirect)).robots.defaultDeny, true);
});

test('gzip sitemap files use the bounded request decoder during discovery', async () => {
  const client = fixture({ [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/map.xml.gz` }, [`${ORIGIN}/map.xml.gz`]: { body: gzipSync(urlset([`${ORIGIN}/one`])), headers: { 'content-type': 'application/gzip' } } });
  assert.deepEqual((await discover(client)).urls, [`${ORIGIN}/one`]);
});

test('canceling discovery retains completed and in-flight sitemap records in partialResult', async () => {
  const controller = new AbortController();
  const client = fixture({
    [`${ORIGIN}/robots.txt`]: { body: `Sitemap: ${ORIGIN}/first.xml\nSitemap: ${ORIGIN}/hanging.xml` },
    [`${ORIGIN}/first.xml`]: { body: urlset([`${ORIGIN}/one`]) },
    [`${ORIGIN}/hanging.xml`]: () => { controller.abort(); return new Promise(() => {}); }
  }, { signal: controller.signal });
  await assert.rejects(discover(client, { signal: controller.signal }), error => {
    assert.equal(error.code, 'aborted');
    assert.deepEqual(error.partialResult.urls, [`${ORIGIN}/one`]);
    assert.equal(error.partialResult.sitemaps.length, 2);
    assert.equal(error.partialResult.sitemaps[0].state, 'loaded');
    assert.equal(error.partialResult.sitemaps[1].url, `${ORIGIN}/hanging.xml`);
    assert.equal(error.partialResult.truncated, true);
    return true;
  });
});

test('global request budget stops sitemap discovery with an explicit partial result', async () => {
  const robots = `Sitemap: ${ORIGIN}/map.xml`;
  const client = fixture({ [`${ORIGIN}/robots.txt`]: { body: robots }, [`${ORIGIN}/map.xml`]: { body: urlset([`${ORIGIN}/one`]) } }, { maxTotalBytes: robots.length + 5 });
  const result = await discover(client);
  assert.equal(result.truncated, true);
  assert.equal(result.stopReason, 'total_byte_limit');
  assert.ok(result.issues.some(issue => issue.code === 'total_byte_limit'));
});
