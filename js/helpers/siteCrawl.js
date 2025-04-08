export async function siteMapSearch(log) {
  try {
    const domain = window.location.origin;
    log(`🔍 Looking for sitemap on ${domain}...`);

    const robotsUrl = `${domain}/robots.txt`;
    const robotsResponse = await fetch(robotsUrl);
    if (!robotsResponse.ok) throw new Error("robots.txt not found");

    const robotsText = await robotsResponse.text();
    const sitemapUrls = Array.from(robotsText.matchAll(/^Sitemap:\s*(.+)$/gmi)).map(m => m[1]);

    if (sitemapUrls.length === 0) throw new Error("No sitemap URL found in robots.txt");

    const allUrls = [];

    for (const sitemapUrl of sitemapUrls) {
      log(`📄 Found sitemap: ${sitemapUrl}`);
      const urls = await fetchSitemapUrls(sitemapUrl, log);
      allUrls.push(...urls);
    }

    return allUrls;
  } catch (e) {
    log(`⚠️ Error during sitemap search: ${e.message}`);
    return [];
  }
}

async function fetchSitemapUrls(sitemapUrl, log) {
  try {
    const response = await fetch(sitemapUrl);
    if (!response.ok) throw new Error("Failed to fetch sitemap");

    const text = await response.text();
    const parser = new DOMParser();
    const xml = parser.parseFromString(text, "application/xml");

    const isIndex = xml.querySelectorAll("sitemap").length > 0;

    if (isIndex) {
      // Sitemap index – iterate each sub-sitemap
      const subSitemaps = Array.from(xml.querySelectorAll("sitemap > loc")).map(el => el.textContent.trim());
      log(`📦 Found sitemap index with ${subSitemaps.length} sub-sitemaps`);

      const allUrls = [];
      for (const subUrl of subSitemaps) {
        const subUrls = await fetchSitemapUrls(subUrl, log); // recursive
        allUrls.push(...subUrls);
      }
      return allUrls;
    } else {
      // Direct sitemap – return URLs
      const urls = Array.from(xml.querySelectorAll("url > loc")).map(el => el.textContent.trim());
      log(`🔗 Found ${urls.length} URL(s) in sitemap`);
      return urls;
    }
  } catch (e) {
    log(`⚠️ Failed to fetch/parse sitemap: ${e.message}`);
    return [];
  }
}

export async function crawlSiteLinks(log, maxPages = 100, concurrency = 6, seedUrls = []) {
  const origin = window.location.origin;
  const domainName = getSafeDomainName(origin);
  const visited = new Set();
  const discovered = new Set();
  const sitemapSet = new Set(seedUrls.map(normalizeUrl));

  const toVisit = seedUrls.length > 0
    ? Array.from(new Set(seedUrls.map(normalizeUrl)))
    : [normalizeUrl(origin)];

  const delayEnabled = maxPages > 100;
  const minDelay = 150;
  const maxDelay = 300;

  let batch = [];
  let batchCount = 1;
  const BATCH_SIZE = 1000;

  log(`🕷️ Concurrent crawl on: ${origin} (max ${maxPages} pages, concurrency ${concurrency})`);

  async function worker(id) {
    while (toVisit.length > 0 && visited.size < maxPages) {
      const currentUrl = toVisit.shift();
      if (!currentUrl || visited.has(currentUrl)) continue;

      visited.add(currentUrl);

      try {
        log(`🤖 Worker ${id}: Fetching ${currentUrl}`);
        const res = await fetch(currentUrl);

        if (!res.ok) {
          log(`❌ Worker ${id}: ${currentUrl} returned status ${res.status}`);
          batch.push({
            url: currentUrl,
            success: false,
            html: null,
            inSitemap: sitemapSet.has(currentUrl)
          });
          await maybeFlushBatch();
          continue;
        }

        const html = await res.text();
        const { noindex, nofollow, links } = extractMetaAndLinksFromHtml(html, origin);

        batch.push({
          url: currentUrl,
          success: true,
          html,
          inSitemap: sitemapSet.has(currentUrl)
        });

        if (!noindex) {
          discovered.add(currentUrl);
        }

        if (!nofollow) {
          for (const rawLink of links) {
            const normalizedLink = normalizeUrl(rawLink);
            if (!discovered.has(normalizedLink) && !visited.has(normalizedLink)) {
              discovered.add(normalizedLink);
              toVisit.push(normalizedLink);
            }
          }
        } else {
          log(`🚫 Worker ${id}: Not following links from ${currentUrl} (meta nofollow)`);
        }

        if (delayEnabled) {
          await sleep(randomDelay(minDelay, maxDelay));
        }

        await maybeFlushBatch();

      } catch (e) {
        log(`⚠️ Worker ${id}: Failed to fetch ${currentUrl}: ${e.message}`);
        batch.push({
          url: currentUrl,
          success: false,
          html: null,
          inSitemap: sitemapSet.has(currentUrl)
        });
        await maybeFlushBatch();
      }
    }
  }

  async function maybeFlushBatch() {
    if (batch.length >= BATCH_SIZE) {
      await downloadBatch(batch, batchCount);
      batch = [];
      batchCount++;
    }
  }

  function getSafeDomainName(originUrl) {
    try {
      const url = new URL(originUrl);
      return url.hostname
        .replace(/^www\./, '')       // strip www.
        .replace(/[^\w\d-]/g, '-')   // replace anything weird with -
        .replace(/\-+/g, '-');       // remove double dashes
    } catch {
      return 'unknown-domain';
    }
  }

  async function downloadBatch(data, batchNumber) {
    const safeFilename = `${domainName}-crawl-results-batch-${batchNumber}.json`;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = safeFilename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
  

  const workers = [];
  for (let i = 0; i < concurrency; i++) {
    workers.push(worker(i + 1));
  }

  await Promise.all(workers);

  if (batch.length > 0) {
    await downloadBatch(batch, batchCount);
  }

  return discovered;
}



function hasExtension(pathname) {
  // Matches things like /something.pdf or /folder/file.js
  return /\.[a-z0-9]+$/i.test(pathname);
}

function extractMetaAndLinksFromHtml(html, baseOrigin) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  const metaRobots = doc.querySelector('meta[name="robots"]');
  let noindex = false;
  let nofollow = false;

  if (metaRobots) {
    const content = (metaRobots.getAttribute("content") || "").toLowerCase();
    noindex = content.includes("noindex");
    nofollow = content.includes("nofollow");
  }

  const anchors = Array.from(doc.querySelectorAll("a[href]"));
  const base = new URL(baseOrigin);
  const sameDomainLinks = new Set();

  for (const a of anchors) {
    try {
      const href = a.getAttribute("href");
      if (!href) continue;

      const url = new URL(href, base);

      if (url.origin === base.origin && url.hostname === base.hostname) {
        const pathname = url.pathname.toLowerCase();
        
        // Only include links without an extension OR explicitly .html/.htm
        const isLikelyHtml = !hasExtension(pathname) || pathname.endsWith('.html') || pathname.endsWith('.htm');
        if (isLikelyHtml) {
          sameDomainLinks.add(url.href);
        }
      }
    } catch {
      continue;
    }
  }

  return { noindex, nofollow, links: sameDomainLinks };
}


function normalizeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return rawUrl;
  }
}

function compressHtml(html) {
  try {
    const utf8Bytes = new TextEncoder().encode(html);
    const compressed = pako.deflate(utf8Bytes);
    return btoa(String.fromCharCode(...compressed));
  } catch (e) {
    console.error("Compression failed:", e);
    return null;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomDelay(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}