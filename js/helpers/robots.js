// RFC 9309 matching, with a logical crawler product token (TruthCrawl).
// A browser extension cannot reliably replace the browser's User-Agent header.
const unreserved = /^[A-Za-z0-9._~-]$/;

function comparable(value, pattern = false) {
  let result = '';
  for (let index = 0; index < value.length;) {
    const character = String.fromCodePoint(value.codePointAt(index));
    if (character === '%' && /^[\da-f]{2}$/i.test(value.slice(index + 1, index + 3))) {
      const hex = value.slice(index + 1, index + 3).toUpperCase();
      const decoded = String.fromCharCode(parseInt(hex, 16));
      result += unreserved.test(decoded) ? decoded : `%${hex}`;
      index += 3;
      continue;
    }
    index += character.length;
    if (character === '*' && pattern) { result += '*'; continue; }
    if (character.codePointAt(0) > 0x7f || /[\s%*$]/u.test(character)) {
      for (const byte of new TextEncoder().encode(character)) result += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    } else result += character;
  }
  return result;
}

function compileRule(value, allow) {
  if (!value || (!value.startsWith('/') && !value.startsWith('*')) || /[\x00-\x1f\x7f]/.test(value)) return null;
  const anchored = value.endsWith('$');
  const normalized = comparable(anchored ? value.slice(0, -1) : value, true);
  const pieces = normalized.split('*');
  const specificity = normalized.replace(/%[\dA-F]{2}/g, 'x').replace(/\*/g, '').length;
  return {
    allow, specificity,
    matches(target) {
      if (!target.startsWith(pieces[0])) return false;
      let offset = pieces[0].length;
      if (pieces.length === 1) return !anchored || offset === target.length;
      // Literal substring searches avoid regex backtracking on untrusted '*'
      // patterns. Only the final literal needs special handling for '$'.
      for (let index = 1; index < pieces.length; index++) {
        const piece = pieces[index];
        if (anchored && index === pieces.length - 1) {
          return target.endsWith(piece) && target.length - piece.length >= offset;
        }
        const found = target.indexOf(piece, offset);
        if (found === -1) return false;
        offset = found + piece.length;
      }
      return true;
    }
  };
}

/** Merge equally specific matching groups; use '*' only without a specific match. */
export function parseRobots(text, userAgent = 'TruthCrawl') {
  const groups = [];
  const sitemapSet = new Set();
  let current = null;
  let hasRules = false;
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)) {
    const line = rawLine.split('#', 1)[0].trim();
    const delimiter = line.indexOf(':');
    if (delimiter < 0) continue;
    const key = line.slice(0, delimiter).trim().toLowerCase();
    const value = line.slice(delimiter + 1).trim();
    if (key === 'sitemap') {
      if (value) sitemapSet.add(value);
      continue; // A sitemap directive never terminates a robots group.
    }
    if (key === 'user-agent') {
      if (!value) continue;
      if (!current || hasRules) {
        current = { agents: [], rules: [] };
        groups.push(current);
        hasRules = false;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current || (key !== 'allow' && key !== 'disallow')) continue;
    hasRules = true;
    const rule = compileRule(value, key === 'allow');
    if (rule) current.rules.push(rule);
  }

  const product = String(userAgent).toLowerCase();
  let best = 0;
  for (const group of groups) {
    group.specificity = group.agents.reduce((length, agent) => {
      return agent !== '*' && product.includes(agent) ? Math.max(length, agent.length) : length;
    }, 0);
    best = Math.max(best, group.specificity);
  }
  const selected = groups.filter(group => best > 0 ? group.specificity === best : group.agents.includes('*'));
  const rules = selected.flatMap(group => group.rules);

  return {
    sitemaps: [...sitemapSet],
    matchedGroups: selected.length,
    ruleCount: rules.length,
    isAllowed(rawUrl) {
      let url;
      try { url = new URL(rawUrl, 'https://robots.invalid'); }
      catch { return false; }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
      if (url.pathname === '/robots.txt') return true;
      const target = comparable(url.pathname + url.search);
      let match = null;
      for (const rule of rules) {
        if ((!match || rule.specificity >= match.specificity) && rule.matches(target)) {
          if (!match || rule.specificity > match.specificity || rule.allow) match = rule;
        }
      }
      return match ? match.allow : true;
    }
  };
}
