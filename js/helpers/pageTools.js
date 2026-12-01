const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

/** Preserve resource identity. Only an explicit policy may remove query parameters. */
export function normalizeUrl(rawUrl, baseUrl, stripQueryParameters = []) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 8192) return null;
  try {
    const url = new URL(rawUrl, baseUrl);
    if (!HTTP_PROTOCOLS.has(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    if (stripQueryParameters.length && url.search) {
      // Match decoded names without re-encoding the remaining query fields.
      const fields = url.search.slice(1).split('&');
      const kept = fields.filter(field => {
        const name = new URLSearchParams(`?${field}`).keys().next().value;
        return !stripQueryParameters.includes(name);
      });
      if (kept.length !== fields.length) url.search = kept.length ? `?${kept.join('&')}` : '';
    }
    return url.href;
  } catch { return null; }
}

export function classifyUrl(rawUrl, { origin, baseUrl = origin, stripQueryParameters = [] }) {
  const url = normalizeUrl(rawUrl, baseUrl, stripQueryParameters);
  if (!url) return { url: null, reason: 'invalid_url' };
  if (new URL(url).origin !== origin) return { url, reason: 'out_of_scope' };
  return { url, reason: null };
}

function directiveTokens(content) {
  // Keep named values attached: `max-image-preview: none` limits image previews;
  // its value is not the standalone `none` rule (noindex plus nofollow).
  return String(content || '').toLowerCase()
    .replace(/([a-z][a-z0-9_-]*)\s*:\s*([^\s,;]+)/g, '$1:$2')
    .split(/[\s,;]+/).filter(Boolean);
}

/** Indexability and following are independent of successful fetching. */
export function parsePageRobots(doc, headers, userAgent = 'TruthCrawl') {
  const agent = userAgent.toLowerCase();
  const directives = new Set();
  const collect = value => directiveTokens(value).forEach(token => directives.add(token));
  for (const tag of doc.querySelectorAll('meta[name]')) {
    const name = (tag.getAttribute('name') || '').trim().toLowerCase();
    if (name === 'robots' || name === agent) collect(tag.getAttribute('content'));
  }
  let applies = true;
  const valueDirectives = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);
  for (const part of String(headers?.get?.('x-robots-tag') || '').split(',')) {
    let text = part.trim();
    const prefix = text.match(/^([a-z][a-z0-9_-]*):\s*(.*)$/i);
    if (prefix && !valueDirectives.has(prefix[1].toLowerCase())) {
      applies = prefix[1].toLowerCase() === agent || prefix[1] === '*';
      text = prefix[2];
    }
    if (applies) collect(text);
  }
  return {
    noindex: directives.has('noindex') || directives.has('none'),
    nofollow: directives.has('nofollow') || directives.has('none'),
    directives: [...directives].sort()
  };
}

/** Resolve anchors against the final document URL and its first base[href]. */
export function extractPage(html, {
  documentUrl, origin, headers, DOMParser: Parser = globalThis.DOMParser,
  maxLinks = 5000, stripQueryParameters = [], userAgent = 'TruthCrawl'
}) {
  if (typeof Parser !== 'function') throw new Error('A DOMParser implementation is required.');
  const doc = new Parser().parseFromString(html, 'text/html');
  let baseUrl = documentUrl;
  // HTML uses only the first base[href], including when that first value fails.
  // https://html.spec.whatwg.org/multipage/semantics.html#the-base-element
  // data:/javascript: and parse failures retain the document fallback. Other
  // parsed bases are kept for truthful resolution; classifyUrl applies crawl
  // scheme, credential and origin policy afterward. This static HTML parser does
  // not evaluate the fetched document's CSP base-uri restrictions.
  const baseElement = doc.querySelector('base[href]');
  if (baseElement) {
    try {
      const candidate = new URL(baseElement.getAttribute('href'), documentUrl);
      if (!['data:', 'javascript:'].includes(candidate.protocol)) baseUrl = candidate.href;
    } catch { /* Later base elements never replace an invalid first one. */ }
  }
  const robots = parsePageRobots(doc, headers, userAgent);
  const links = new Map();
  let examined = 0;
  let rejectedLinks = 0;
  let linksTruncated = false;
  for (const anchor of doc.querySelectorAll('a[href]')) {
    if (examined++ >= maxLinks) { linksTruncated = true; break; }
    const href = anchor.getAttribute('href');
    if (!href) continue;
    const admitted = classifyUrl(href, { origin, baseUrl, stripQueryParameters });
    if (admitted.reason) { rejectedLinks++; continue; }
    const nofollow = (anchor.getAttribute('rel') || '').toLowerCase().split(/\s+/).includes('nofollow');
    const previous = links.get(admitted.url);
    links.set(admitted.url, { url: admitted.url, nofollow: previous ? previous.nofollow && nofollow : nofollow });
  }
  return {
    robots, links: [...links.values()], linksTruncated, rejectedLinks, baseUrl,
    title: doc.querySelector('title')?.textContent?.trim() || null
  };
}

export function isHtmlContentType(contentType) {
  return ['text/html', 'application/xhtml+xml'].includes(String(contentType || '').split(';', 1)[0].trim().toLowerCase());
}
