import { parseRobots } from './robots.js';
import { RequestError, checkAbort, withSignal } from './request.js';

const SITEMAP_NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const GLOBAL_STOPS = new Set(['total_byte_limit', 'retry_after_limit']);

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer.`);
  return value;
}

function scopedUrl(raw, origins) {
  let url;
  try { url = new URL(raw); }
  catch { throw new RequestError('invalid_url', 'Sitemap locations must be absolute URLs.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new RequestError('invalid_url', 'Sitemap locations must use HTTP(S) without credentials.');
  }
  if (!origins.has(url.origin)) throw new RequestError('out_of_scope', 'The URL is outside the configured origins.');
  url.hash = '';
  return url.href;
}

function publicUrl(raw) {
  try { const url = new URL(raw); url.username = ''; url.password = ''; return url.href; }
  catch { return String(raw).slice(0, 2048); }
}

function parseSitemap(text, Parser) {
  if (typeof Parser !== 'function') throw new RequestError('xml_parser_unavailable', 'An XML DOMParser is required.');
  // External/internal entity declarations have no place in sitemap documents.
  // Reject them before parsing so a parser cannot expand an entity bomb.
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(text)) throw new RequestError('xml_doctype', 'Sitemaps containing DTDs or entity declarations are not accepted.');
  let document;
  try { document = new Parser().parseFromString(text, 'application/xml'); }
  catch (cause) { throw new RequestError('invalid_xml', 'The sitemap could not be parsed as XML.', { cause }); }
  const root = document.documentElement;
  if (!root || root.localName === 'parsererror' || document.getElementsByTagNameNS('*', 'parsererror').length) {
    throw new RequestError('invalid_xml', 'The sitemap contains malformed XML.');
  }
  if (!['urlset', 'sitemapindex'].includes(root.localName)) throw new RequestError('invalid_sitemap_root', 'Expected a urlset or sitemapindex document.');
  if (root.namespaceURI !== SITEMAP_NAMESPACE) throw new RequestError('invalid_sitemap_namespace', 'The sitemap namespace is missing or unsupported.');
  return { root, type: root.localName };
}

/**
 * Discover a bounded set of same-origin page URLs. Sitemap hosts require an
 * explicit allowlist. Browser redirects are checked after fetch, not blocked
 * before dispatch. Callers must apply their own page-queue policy too.
 */
export async function discoverSitemaps({
  origin, request, signal, log = () => {}, maxSitemaps = 32, maxDepth = 8,
  maxUrls = 5000, allowedSitemapOrigins = [origin], robotsMode = 'respect',
  onUrl, onRobots, DOMParser: Parser = globalThis.DOMParser
} = {}) {
  positiveInteger(maxSitemaps, 'maxSitemaps');
  positiveInteger(maxUrls, 'maxUrls');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) throw new TypeError('maxDepth must be a nonnegative integer.');
  if (!['respect', 'ignore'].includes(robotsMode)) throw new TypeError('robotsMode must be respect or ignore.');
  if (typeof request !== 'function') throw new TypeError('A bounded request function is required.');
  const base = new URL(origin);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new TypeError('A valid HTTP(S) origin is required.');
  const pageOrigins = new Set([base.origin]);
  const sitemapOrigins = new Set(allowedSitemapOrigins.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('Invalid sitemap origin.');
    return url.origin;
  }));
  const urls = [];
  const urlSet = new Set();
  const sitemaps = [];
  const issues = [];
  let truncated = false;
  let stopReason;
  let abortDiscovery = false;
  let duplicateReferences = 0;
  const recordIssue = (code, url, message, severity = 'error') => {
    if (issues.length < 100) issues.push({ code, url: publicUrl(url), message, severity });
    else if (issues.length === 100) issues.push({ code: 'issue_limit', message: 'Further discovery issues were omitted.', omitted: 1, severity });
    else issues[100].omitted++;
    if (issues[100] && severity === 'error') issues[100].severity = 'error';
  };
  const truncate = (code, url, message) => {
    truncated = true;
    stopReason ||= code;
    recordIssue(code, url, message, 'warning');
  };
  const finish = robots => ({ urls, robots, sitemaps, issues, truncated, ...(stopReason ? { stopReason } : {}), duplicateReferences });
  const get = (url, options) => {
    checkAbort(signal);
    return withSignal(Promise.resolve().then(() => { checkAbort(signal); return request(url, options); }), signal);
  };

  const robotsUrl = `${base.origin}/robots.txt`;
  let policy = parseRobots('');
  const robots = { mode: robotsMode, state: 'unreachable', status: null, url: robotsUrl, finalUrl: null, defaultDeny: robotsMode === 'respect', overridden: robotsMode === 'ignore', sitemaps: [] };
  try {
  try {
    const response = await get(robotsUrl, { kind: 'robots', maxBytes: 512 * 1024 });
    robots.status = response.status;
    robots.finalUrl = scopedUrl(response.finalUrl || robotsUrl, pageOrigins);
    if (response.ok) {
      policy = parseRobots(response.text);
      robots.state = 'loaded';
      robots.sitemaps = policy.sitemaps;
    } else if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      robots.state = 'unavailable';
      recordIssue('robots_unavailable', robotsUrl, `robots.txt returned HTTP ${response.status}; no rules apply.`, 'info');
    } else {
      recordIssue('robots_unreachable', robotsUrl, `robots.txt returned HTTP ${response.status}; access is denied in respect mode.`);
    }
  } catch (error) {
    if (error.code === 'aborted' || signal?.aborted) throw error;
    recordIssue(error.code || 'robots_network_error', robotsUrl, error.message || 'robots.txt could not be fetched.');
    if (GLOBAL_STOPS.has(error.code)) { truncate(error.code, robotsUrl, 'The scan request budget or rate policy stopped discovery.'); abortDiscovery = true; }
  }
  robots.defaultDeny = robotsMode === 'respect' && robots.state === 'unreachable';
  robots.matchedGroups = policy.matchedGroups;
  robots.ruleCount = policy.ruleCount;
  robots.isAllowed = url => robotsMode === 'ignore' || (!robots.defaultDeny && policy.isAllowed(url));
  if (robotsMode === 'ignore') recordIssue('robots_override', robotsUrl, 'The owner explicitly selected robots override mode.', 'info');
  if (onRobots) await withSignal(Promise.resolve().then(() => onRobots(robots)), signal);
  checkAbort(signal);
  if (robots.defaultDeny) {
    stopReason ||= 'robots_unreachable';
    return finish(robots);
  }
  if (abortDiscovery) return finish(robots);

  const scheduled = new Set();
  const processedFinals = new Set();
  const queue = [];
  function enqueue(raw, depth, source = 'index') {
    let url;
    try { url = scopedUrl(raw, sitemapOrigins); }
    catch (error) { recordIssue(error.code, raw, error.message); return; }
    if (scheduled.has(url) || processedFinals.has(url)) { duplicateReferences++; return; }
    if (robotsMode === 'respect' && new URL(url).origin === base.origin && !robots.isAllowed(url)) {
      recordIssue('robots_disallowed', url, 'The sitemap URL is disallowed by robots.txt.', 'info');
      return;
    }
    if (depth > maxDepth) { truncate('max_depth', url, `Sitemap depth exceeds the limit of ${maxDepth}.`); return; }
    if (scheduled.size >= maxSitemaps) { truncate('max_sitemaps', url, `Sitemap discovery is limited to ${maxSitemaps} documents.`); return; }
    scheduled.add(url); // Reserve before fetching, including self/cross-file cycles.
    queue.push({ url, depth, source });
  }
  if (robots.sitemaps.length) {
    for (const sitemap of robots.sitemaps) enqueue(sitemap, 0, 'robots');
  } else if (robots.state !== 'unreachable') {
    enqueue(`${base.origin}/sitemap.xml`, 0, 'fallback');
  }

  for (let cursor = 0; cursor < queue.length && !abortDiscovery; cursor++) {
    checkAbort(signal);
    const item = queue[cursor];
    if (processedFinals.has(item.url)) { duplicateReferences++; continue; }
    const record = { url: item.url, finalUrl: null, source: item.source, depth: item.depth, status: null, state: 'error', type: null, entries: 0, acceptedUrls: 0 };
    sitemaps.push(record);
    let parsed;
    try {
      log(`Reading sitemap: ${item.url}`);
      const response = await get(item.url, { kind: 'sitemap' });
      record.status = response.status;
      record.finalUrl = scopedUrl(response.finalUrl || item.url, sitemapOrigins);
      if (robotsMode === 'respect' && new URL(record.finalUrl).origin === base.origin && !robots.isAllowed(record.finalUrl)) {
        throw new RequestError('robots_disallowed', 'The final sitemap URL is disallowed by robots.txt.');
      }
      if (!response.ok && item.source === 'fallback' && [404, 410].includes(response.status)) {
        record.state = 'unavailable';
        recordIssue('sitemap_unavailable', item.url, `No fallback sitemap was found (HTTP ${response.status}).`, 'info');
        continue;
      }
      if (!response.ok) throw new RequestError('sitemap_http_error', `The sitemap returned HTTP ${response.status}.`);
      if (processedFinals.has(record.finalUrl)) { record.state = 'duplicate'; duplicateReferences++; continue; }
      processedFinals.add(record.finalUrl);
      parsed = parseSitemap(response.text, Parser);
      record.type = parsed.type;
      record.state = 'empty';
    } catch (error) {
      if (error.code === 'aborted' || signal?.aborted) throw error;
      record.error = error.code || 'sitemap_error';
      recordIssue(record.error, item.url, error.message || 'The sitemap could not be read.');
      if (GLOBAL_STOPS.has(error.code)) { truncate(error.code, item.url, 'The scan request budget or rate policy stopped discovery.'); abortDiscovery = true; }
      continue;
    }

    const entryName = parsed.type === 'sitemapindex' ? 'sitemap' : 'url';
    for (const entry of parsed.root.children) {
      checkAbort(signal);
      // Extension namespaces are permitted, but may not impersonate core entries.
      if (entry.namespaceURI !== SITEMAP_NAMESPACE) {
        if (entry.localName === entryName) recordIssue('invalid_sitemap_entry', item.url, 'A core sitemap entry uses the wrong namespace.');
        continue;
      }
      if (entry.localName !== entryName) { recordIssue('invalid_sitemap_entry', item.url, `Unexpected ${entry.localName} element in ${parsed.type}.`); continue; }
      record.entries++;
      record.state = 'loaded';
      const locations = [...entry.children].filter(child => child.localName === 'loc' && child.namespaceURI === SITEMAP_NAMESPACE);
      if (locations.length !== 1 || locations[0].children.length || !locations[0].textContent.trim()) {
        recordIssue('invalid_sitemap_entry', item.url, 'Each entry must contain exactly one nonempty loc element.');
        continue;
      }
      const location = locations[0].textContent.trim();
      if (location.length >= 2048) { recordIssue('invalid_url', item.url, 'A sitemap loc exceeds the protocol URL length limit.'); continue; }
      if (parsed.type === 'sitemapindex') { enqueue(location, item.depth + 1); continue; }
      let url;
      try { url = scopedUrl(location, pageOrigins); }
      catch (error) { recordIssue(error.code, location, error.message, error.code === 'out_of_scope' ? 'warning' : 'error'); continue; }
      if (urlSet.has(url)) continue;
      if (urls.length >= maxUrls) {
        truncate('max_urls', item.url, `Sitemap URL discovery is limited to ${maxUrls} URLs.`);
        abortDiscovery = true;
        break;
      }
      urlSet.add(url);
      urls.push(url);
      record.acceptedUrls++;
      if (onUrl) {
        const proceed = await withSignal(Promise.resolve().then(() => onUrl(url)), signal);
        if (proceed === false) {
          truncate('consumer_stop', item.url, 'The scan stopped requesting additional sitemap URLs.');
          abortDiscovery = true;
          break;
        }
      }
    }
    if (!abortDiscovery && urls.length >= maxUrls && cursor + 1 < queue.length) {
      truncate('max_urls', item.url, `Sitemap URL discovery is limited to ${maxUrls} URLs.`);
      abortDiscovery = true;
    }
  }
  return finish(robots);
  } catch (caught) {
    const error = caught && typeof caught === 'object' && Object.isExtensible(caught)
      ? caught : new RequestError('discovery_error', 'Sitemap discovery stopped.', { cause: caught });
    error.partialResult = {
      ...finish(robots), truncated: true,
      stopReason: signal?.reason?.code || error.code || 'discovery_error'
    };
    throw error;
  }
}
