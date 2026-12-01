import { createRequestClient } from './request.js';
import { discoverSitemaps } from './sitemaps.js';
import { classifyUrl, extractPage, isHtmlContentType, normalizeUrl } from './pageTools.js';

export const DEFAULT_LIMITS = Object.freeze({
  maxPages: 25, concurrency: 6, maxUrls: 5000, maxSitemaps: 32, maxDepth: 8,
  maxLinksPerPage: 5000, maxQueryVariantsPerPath: 100,
  timeoutMs: 15000, maxDurationMs: 180000,
  maxResponseBytes: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024,
  minDelayMs: 100, maxRetries: 1, maxRetryDelayMs: 3000
});
const RANGES = {
  maxPages: [1, 10000], concurrency: [1, 12], maxUrls: [1, 20000],
  maxSitemaps: [1, 1000], maxDepth: [0, 32], maxLinksPerPage: [1, 20000],
  maxQueryVariantsPerPath: [1, 1000], timeoutMs: [1, 120000],
  maxDurationMs: [1, 1800000], maxResponseBytes: [1, 10 * 1024 * 1024],
  maxTotalBytes: [1, 64 * 1024 * 1024], minDelayMs: [0, 60000],
  maxRetries: [0, 3], maxRetryDelayMs: [0, 60000]
};
let sequence = 0;
let exportSequence = 0;
const safeCall = (fn, ...args) => { try { fn?.(...args); } catch { /* Observers do not control the scan. */ } };
function makeId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${++sequence}-${Math.random().toString(36).slice(2, 10)}`;
}
function configure(options) {
  const start = normalizeUrl(options.origin || globalThis.location?.origin);
  if (!start) throw new TypeError('Scan origin must be an HTTP(S) URL without credentials.');
  const origin = new URL(start).origin;
  const config = { origin };
  for (const [name, fallback] of Object.entries(DEFAULT_LIMITS)) {
    const value = options[name] ?? fallback;
    const [minimum, maximum] = RANGES[name];
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}.`);
    }
    config[name] = value;
  }
  config.credentials = options.credentials ?? 'omit';
  if (!['omit', 'same-origin'].includes(config.credentials)) throw new TypeError('credentials must be omit or same-origin.');
  config.robotsMode = options.robotsMode ?? 'respect';
  if (!['respect', 'ignore'].includes(config.robotsMode)) throw new TypeError('robotsMode must be respect or ignore.');
  config.stripQueryParameters = options.stripQueryParameters ?? [];
  if (!Array.isArray(config.stripQueryParameters) || config.stripQueryParameters.length > 100 ||
      config.stripQueryParameters.some(key => typeof key !== 'string' || key.length > 100)) {
    throw new TypeError('stripQueryParameters must be a bounded list of parameter names.');
  }
  config.stripQueryParameters = [...config.stripQueryParameters];
  const startPage = classifyUrl(options.startUrl ?? `${origin}/`, { origin, stripQueryParameters: config.stripQueryParameters });
  if (startPage.reason) throw new TypeError('The starting page must be in the scan origin.');
  config.startUrl = startPage.url;
  config.allowedSitemapOrigins = options.allowedSitemapOrigins ?? [origin];
  if (!Array.isArray(config.allowedSitemapOrigins) || config.allowedSitemapOrigins.length > 20) {
    throw new TypeError('allowedSitemapOrigins must be a list of at most 20 HTTP(S) origins.');
  }
  config.allowedSitemapOrigins = [...new Set(config.allowedSitemapOrigins.map(value => {
    const url = normalizeUrl(value);
    if (!url) throw new TypeError('Invalid sitemap origin.');
    return new URL(url).origin;
  }))];
  if (!config.allowedSitemapOrigins.includes(origin)) config.allowedSitemapOrigins.unshift(origin);
  return config;
}
function errorInfo(error, fallback = 'request_failed') {
  return { code: error?.code || fallback, message: String(error?.message || error || fallback).slice(0, 500) };
}
function baseRecord(url, inSitemap, attempted = false) {
  return {
    url, requestedUrl: url, finalUrl: null, success: false, html: null, inSitemap,
    attempted, outcome: 'excluded', status: null, contentType: null,
    bytes: 0, durationMs: 0, attempts: 0, robots: null, error: null
  };
}

/** One bounded scan. Crawling and cancellation never start a download. */
export async function runScan(options = {}) {
  const config = configure(options);
  const Parser = options.DOMParser || globalThis.DOMParser;
  if (typeof Parser !== 'function') throw new TypeError('A DOMParser implementation is required.');
  const suppliedSeeds = options.seedUrls ?? [];
  if (!Array.isArray(suppliedSeeds)) throw new TypeError('seedUrls must be an array.');
  const controller = new AbortController();
  const externalSignal = options.signal;
  let stopReason = null;
  const partialReasons = new Set();
  const stop = reason => {
    if (stopReason) return;
    stopReason = reason;
    const error = new Error(reason);
    error.code = reason;
    controller.abort(error);
  };
  const onAbort = () => stop('canceled');
  if (externalSignal?.aborted) onAbort();
  else externalSignal?.addEventListener('abort', onAbort, { once: true });
  const startTime = Date.now();
  const counts = { discovered: 0, attempted: 0, fetched: 0, failed: 0, nonHtml: 0, excluded: 0, canceled: 0, pending: 0, noindex: 0 };
  const result = {
    schemaVersion: 1,
    run: {
      id: makeId(), origin: config.origin, startedAt: new Date(startTime).toISOString(),
      endedAt: null, status: 'running', stopReason: null, policy: { ...config }, counts, durationMs: 0
    },
    pages: [], pendingUrls: [], sitemaps: [], issues: []
  };
  const client = createRequestClient({ ...config, fetchImpl: options.fetchImpl, signal: controller.signal });
  const deadline = setTimeout(() => stop('session_timeout'), config.maxDurationMs);
  const queue = [];
  const known = new Map();
  const rejected = new Set();
  const variants = new Map();
  const active = new Set();
  let cursor = 0;
  let wake = null;
  let discoveryDone = false;
  let robotsReady = false;
  let robots = null;
  const notify = () => { const resolve = wake; wake = null; resolve?.(); };
  const log = message => safeCall(options.log, message);
  const issue = entry => {
    if (result.issues.length < 200) result.issues.push(entry);
    else result.run.issuesTruncated = true;
  };
  const progress = phase => {
    counts.pending = queue.length - cursor;
    safeCall(options.onProgress, { phase, counts: { ...counts }, elapsedMs: Date.now() - startTime, limits: { ...config } });
  };
  function reject(rawUrl, reason, inSitemap) {
    let label = typeof rawUrl === 'string' ? rawUrl.slice(0, 8192) : '[invalid URL]';
    try { const u = new URL(label, config.origin); u.username = ''; u.password = ''; label = u.href; } catch { label = label.slice(0, 200); }
    const key = `${reason}:${label}`;
    if (rejected.has(key)) return;
    if (rejected.size >= 200) { result.run.exclusionsTruncated = true; return; }
    rejected.add(key);
    const record = baseRecord(label, inSitemap);
    record.error = { code: reason, message: `Excluded by crawl policy: ${reason}.` };
    result.pages.push(record);
    counts.excluded++;
  }
  function enqueue(rawUrl, inSitemap = false) {
    if (controller.signal.aborted) return;
    const admitted = classifyUrl(rawUrl, { origin: config.origin, stripQueryParameters: config.stripQueryParameters });
    if (admitted.reason) { reject(rawUrl, admitted.reason, inSitemap); return; }
    const existing = known.get(admitted.url);
    if (existing) {
      existing.inSitemap ||= inSitemap;
      if (existing.record) existing.record.inSitemap = existing.inSitemap;
      return;
    }
    if (known.size >= config.maxUrls) { partialReasons.add('url_limit'); reject(admitted.url, 'url_limit', inSitemap); return; }
    const parsed = new URL(admitted.url);
    const pathKey = parsed.origin + parsed.pathname;
    const pathVariants = variants.get(pathKey) || 0;
    if (pathVariants >= config.maxQueryVariantsPerPath) {
      partialReasons.add('query_variant_limit'); reject(admitted.url, 'query_variant_limit', inSitemap); return;
    }
    variants.set(pathKey, pathVariants + 1);
    const entry = { url: admitted.url, inSitemap, record: null };
    known.set(entry.url, entry);
    queue.push(entry);
    counts.discovered = known.size;
    notify();
  }
  async function visit(entry) {
    const record = baseRecord(entry.url, entry.inSitemap, true);
    record.outcome = 'failed';
    entry.record = record;
    result.pages.push(record);
    counts.attempted++;
    log(`Fetching ${entry.url}`);
    try {
      const response = await client.request(entry.url, { kind: 'page' });
      Object.assign(record, {
        finalUrl: response.finalUrl || entry.url, status: response.status,
        contentType: response.contentType || null, bytes: response.bytes,
        durationMs: response.durationMs, attempts: response.attempts,
        redirected: Boolean(response.redirected)
      });
      if (controller.signal.aborted) throw controller.signal.reason;
      const final = classifyUrl(record.finalUrl, { origin: config.origin });
      if (final.reason) {
        record.error = { code: 'out_of_scope_redirect', message: 'The final response URL is outside the page policy.' };
      } else if (!response.ok) {
        record.error = { code: 'http_error', message: `HTTP ${response.status}` };
      } else if (!isHtmlContentType(response.contentType)) {
        record.outcome = 'non_html';
        record.error = { code: 'unsupported_content_type', message: `Not parsed as HTML: ${response.contentType || 'missing Content-Type'}.` };
      } else {
        const parsed = extractPage(response.text, {
          documentUrl: record.finalUrl, origin: config.origin, headers: response.headers,
          DOMParser: Parser, maxLinks: config.maxLinksPerPage, stripQueryParameters: config.stripQueryParameters
        });
        if (controller.signal.aborted) throw controller.signal.reason;
        Object.assign(record, {
          success: true, outcome: 'fetched_html', html: response.text,
          robots: parsed.robots, title: parsed.title, effectiveBaseUrl: parsed.baseUrl
        });
        if (parsed.robots.noindex) counts.noindex++;
        if (parsed.linksTruncated) {
          partialReasons.add('link_limit');
          issue({ code: 'link_limit', url: entry.url, message: 'Per-page link examination limit reached.' });
        }
        if (config.robotsMode === 'ignore' || !parsed.robots.nofollow) {
          for (const link of parsed.links) if (config.robotsMode === 'ignore' || !link.nofollow) enqueue(link.url);
        }
      }
    } catch (error) {
      record.success = false;
      record.html = null;
      record.error = errorInfo(error);
      // Failed reads/timeouts still consumed request attempts and elapsed time.
      // Keep exposed response metadata when headers arrived before the failure.
      for (const field of ['attempts', 'durationMs', 'status', 'finalUrl', 'contentType', 'redirected']) {
        if (error?.[field] !== undefined) record[field] = error[field];
      }
      if (controller.signal.aborted || record.error.code === 'aborted') record.outcome = 'canceled';
      else if (['total_byte_limit', 'retry_after_limit'].includes(record.error.code)) stop(record.error.code);
    } finally {
      if (record.outcome === 'fetched_html') counts.fetched++;
      else if (record.outcome === 'non_html') counts.nonHtml++;
      else if (record.outcome === 'canceled') counts.canceled++;
      else counts.failed++;
      progress('crawling');
    }
  }
  enqueue(config.startUrl);
  for (const seed of suppliedSeeds.slice(0, config.maxUrls + 200)) enqueue(seed);
  if (suppliedSeeds.length > config.maxUrls + 200) partialReasons.add('url_limit');
  progress('discovery');
  const discoveryTask = (async () => {
    try {
      const discovery = await discoverSitemaps({
        ...config, request: client.request, signal: controller.signal, log, DOMParser: Parser,
        onRobots: value => { robots = value; robotsReady = true; notify(); },
        onUrl: url => { enqueue(url, true); progress('discovery'); }
      });
      robots = discovery.robots;
      robotsReady = true;
      for (const url of discovery.urls) enqueue(url, true);
      result.sitemaps = discovery.sitemaps || [];
      for (const entry of discovery.issues || []) issue(entry);
      if (discovery.truncated) partialReasons.add(discovery.stopReason || 'sitemap_limit');
      if (['total_byte_limit', 'retry_after_limit'].includes(discovery.stopReason)) stop(discovery.stopReason);
    } catch (error) {
      // A canceled discovery can still contain successfully read earlier maps.
      // Keep that evidence while preserving the scan's authoritative stop reason.
      if (error?.partialResult) {
        const partial = error.partialResult;
        robots = partial.robots || robots;
        result.sitemaps = partial.sitemaps || [];
        for (const entry of partial.issues || []) issue(entry);
      }
      if (!controller.signal.aborted) {
        issue({ ...errorInfo(error, 'discovery_failed'), stage: 'discovery', severity: 'error' });
        stop('discovery_failed');
      }
    } finally {
      discoveryDone = true;
      notify();
    }
  })();
  try {
    while (true) {
      if (!controller.signal.aborted && robotsReady) {
        if (config.robotsMode === 'respect' && robots?.defaultDeny) stop('robots_unreachable');
        else {
          while (!controller.signal.aborted && active.size < config.concurrency && cursor < queue.length && counts.attempted < config.maxPages) {
            const entry = queue[cursor++];
            if (config.robotsMode === 'respect' && robots && !robots.isAllowed(entry.url)) {
              const record = baseRecord(entry.url, entry.inSitemap);
              record.error = { code: 'robots_disallow', message: 'Excluded by robots.txt policy.' };
              entry.record = record;
              result.pages.push(record);
              counts.excluded++;
              continue;
            }
            const task = visit(entry).finally(() => { active.delete(task); notify(); });
            active.add(task);
          }
        }
      }
      progress(discoveryDone ? 'crawling' : 'discovery');
      if (active.size === 0) {
        if (controller.signal.aborted && discoveryDone) break;
        if (counts.attempted >= config.maxPages && (cursor < queue.length || !discoveryDone)) {
          partialReasons.add('page_limit');
          if (!discoveryDone) stop('page_limit');
          else break;
        }
        if (discoveryDone && cursor >= queue.length) break;
      }
      await new Promise(resolve => { wake = resolve; });
    }
    await discoveryTask;
    await Promise.all(active);
  } finally {
    clearTimeout(deadline);
    externalSignal?.removeEventListener('abort', onAbort);
    wake = null;
  }
  counts.pending = queue.length - cursor;
  result.pendingUrls = queue.slice(cursor).map(({ url, inSitemap }) => ({ url, inSitemap }));
  result.run.endedAt = new Date().toISOString();
  result.run.durationMs = Date.now() - startTime;
  result.run.network = { ...client.stats };
  if (robots) { const { isAllowed, ...summary } = robots; result.run.robots = summary; }
  if (stopReason === 'canceled') {
    result.run.status = 'canceled'; result.run.stopReason = 'canceled';
  } else if (stopReason || partialReasons.size || counts.pending || counts.failed || result.issues.some(entry => entry.severity === 'error')) {
    result.run.status = counts.attempted ? 'partial' : 'failed';
    result.run.stopReason = stopReason || [...partialReasons][0] || (counts.pending ? 'page_limit' : counts.failed ? 'page_errors' : 'discovery_errors');
  } else {
    result.run.status = 'completed'; result.run.stopReason = 'queue_exhausted';
  }
  result.run.partialReasons = [...partialReasons];
  progress('finished');
  log(`${result.run.status}: ${counts.fetched} HTML pages, ${counts.failed} failed, ${counts.pending} pending.`);
  return result;
}

/** One immutable settled snapshot; workers never mutate or flush an export batch. */
export async function downloadResults(result, {
  document: doc = globalThis.document, URL: Url = globalThis.URL, Blob: BlobClass = globalThis.Blob,
  maxExportBytes = 64 * 1024 * 1024, revokeDelayMs = 60000
} = {}) {
  if (!result?.run || !['completed', 'partial', 'canceled', 'failed'].includes(result.run.status)) {
    throw new TypeError('Only a settled scan result can be exported.');
  }
  if (!doc?.body || !Url?.createObjectURL || !BlobClass) throw new Error('Downloads require a browser document.');
  const json = JSON.stringify(result, null, 2);
  const blob = new BlobClass([json], { type: 'application/json' });
  if (blob.size > maxExportBytes) throw new Error('The JSON export exceeds the configured byte limit.');
  const hostname = new URL(result.run.origin).hostname.replace(/^www\./, '').replace(/[^a-z0-9-]/gi, '-');
  const runId = String(result.run.id).replace(/[^a-z0-9-]/gi, '-');
  const filename = `${hostname}-truthcrawl-${runId}-${++exportSequence}.json`;
  const url = Url.createObjectURL(blob);
  const link = doc.createElement('a');
  try {
    link.href = url; link.download = filename; link.hidden = true;
    doc.body.appendChild(link); link.click();
  } catch (error) { Url.revokeObjectURL(url); throw error; }
  finally { link.remove(); }
  // A click proves initiation, not persistence. Allow time for browser consumption.
  const timer = setTimeout(() => Url.revokeObjectURL(url), revokeDelayMs);
  timer?.unref?.();
  return { filename, bytes: blob.size, downloadInitiated: true };
}
