# TruthCrawl

TruthCrawl is an opt-in Chrome extension that collects raw HTML and crawl evidence from the current website. It starts at the site's root, discovers sitemaps, and follows same-origin links. It records HTTP outcomes, redirects, robots directives, exclusions, and unfinished URLs in a JSON export.

The crawler does not render fetched pages with JavaScript or calculate an SEO score. Its results describe the responses available to a bounded browser crawl.

## Build and install

Use Node.js 24 or newer and Chrome 120 or newer.

```sh
cd pack
npm ci --ignore-scripts
npm test
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select `pack/extension`. The repository includes the generated runtime bundle; rebuilding is required after source changes. Reload the unpacked extension and the target tab when testing an updated version.

The extension requests only `activeTab` and `scripting`. It activates on the tab you select through the extension's toolbar action. Restricted pages, including Chrome's own settings pages, cannot be crawled.

## Run a crawl

1. Open an HTTP or HTTPS website, click the TruthCrawl toolbar icon, and choose **Open crawler**.
2. Choose the page limit, page access mode, and robots policy.
3. Click **Start crawl**. Opening the controls alone sends no crawl requests.
4. Keep the tab open while it runs. **Cancel crawl**, **Close**, and Escape stop the active scan. Opening the extension again restores that tab's controls and retained result.
5. After the run settles, choose **Export JSON** to request a download. Canceled and failed runs can also be exported for diagnosis. A new crawl replaces the previous in-memory result.

The page limit defaults to 25; the controls permit 1–1,000 pages. The limit counts page attempts, including HTTP errors and non-HTML responses. Robots and sitemap requests are tracked separately.

**Public (no credentials)** is the default and uses `credentials: 'omit'`. **Signed-in session** uses `credentials: 'same-origin'`; responses and exports may contain private content available to your browser session. Chrome's cookie and origin rules still apply.

**Respect directives** follows robots.txt rules and page, response-header, and link-level `nofollow` instructions. **Ignore directives** is an explicit override for that run. `noindex` is recorded in both modes; it does not mean the page failed to fetch. Robots group matching uses the logical product token `TruthCrawl`; the network User-Agent remains the browser's User-Agent.

There are no automatic exports. “Download requested” confirms initiation, not that the browser saved the file. Check the browser's downloads for persistence.

## What the crawler does

- Preserves query strings, duplicate parameters, and parameter order; fragments do not create distinct requests. Optional query stripping is an explicit programmatic policy.
- Resolves links against the final response URL and the document's first `base[href]` element. Dynamic routes such as `.php`, `.aspx`, and `.jsp` are eligible. Response MIME type determines whether a response is parsed as HTML.
- Validates all page candidates, including sitemap URLs, before queue admission. HTTP(S), origin, and embedded-credential checks apply consistently.
- Starts page work once robots policy is known, while later sitemaps can continue to arrive. A replenishing dispatcher keeps page concurrency available when a root page discovers new links.
- Handles sitemap indexes, cycles, duplicate references, raw gzip files, and already-decoded HTTP gzip. Missing fallback sitemaps are distinguished from malformed or failed declared sitemaps.
- Merges generic and TruthCrawl-specific robots meta tags with applicable `X-Robots-Tag` directives, including `none`.
- Uses shared request spacing, bounded retries, request and session deadlines, and response and aggregate body limits. Cancellation reaches discovery, requests, waiting tasks, and retries.

## Limits and scope

The UI uses the following defaults. Programmatic callers of `runScan` can set validated values within the ranges in `js/helpers/siteCrawl.js`.

| Control | Default |
| --- | ---: |
| Page attempts | 25 |
| Concurrent page tasks | 6 |
| Minimum interval between request starts, including discovery and retries | 100 ms |
| Per-request timeout, after rate-gate admission | 15 seconds |
| Whole-run deadline | 3 minutes |
| Response body cap | 2 MiB |
| Shared body budget | 20 MiB |
| Robots body cap | 512 KiB |
| Sitemap documents / nested depth | 32 / 8 |
| Accepted URL frontier | 5,000 |
| Anchors examined per page | 5,000 |
| URL variants per origin and path | 100 |
| Retries after the initial attempt | 1 |
| Maximum supported retry pause | 3 seconds |
| Export size cap | 64 MiB |

The page dispatcher can run alongside one sitemap request. All network starts share the same rate gate. A server's `Retry-After` is respected; if it exceeds the supported pause, the client stops further dispatch instead of retrying early. The session deadline still bounds the run.

Byte counters describe body bytes visible to Fetch, not compressed wire traffic. Browser-decoded responses count once. A raw gzip file consumes its compressed input plus its expanded output in the shared budget. An incoming chunk can cross the numeric threshold before it is rejected; the oversized payload is not retained or parsed.

Page crawling is limited to the starting origin. Sitemap source hosts are also limited to that origin unless a programmatic caller explicitly supplies `allowedSitemapOrigins`. Browser Fetch follows redirects; final URLs are checked before parsing. This rejects out-of-scope responses and links but does **not** prevent the browser from making an intermediate or final cross-origin redirect request. Browser CORS and cookie restrictions remain in force.

Robots network failures and 5xx/429 responses stop page crawling in respect mode. Ordinary unavailable robots responses (other 4xx statuses) permit crawling without rules. When robots is available or ordinarily absent but declares no sitemap, `/sitemap.xml` is tried once. HTTP 404/410 for that fallback is informational; failures of declared sitemaps remain visible errors.

Static HTML parsing does not execute scripts, evaluate page CSP `base-uri`, or reproduce browser rendering and HTML encoding sniffing. Response charset declarations are decoded when supported; otherwise decoding defaults to UTF-8. Unsupported declared encodings fail explicitly. Page-level `nofollow` controls link expansion, and an independent sitemap seed can still identify the same URL.

The controller and fetch implementation run in Chrome's isolated world. DOM start/export events require a trusted user interaction, and policy choices are held by the controller. The overlay still shares a DOM with the page: a page can alter, hide, remove, or visually interfere with it. The extension does not promise an untamperable interface on hostile pages.

## JSON result contract

Version 0.2 introduces structured export schema version 1. This replaces the earlier array-only, automatically downloaded batches.

```json
{
  "schemaVersion": 1,
  "run": {
    "id": "unique-run-id",
    "origin": "https://example.com",
    "status": "partial",
    "stopReason": "page_limit",
    "counts": {
      "discovered": 26,
      "attempted": 25,
      "fetched": 23,
      "failed": 1,
      "nonHtml": 1,
      "excluded": 0,
      "canceled": 0,
      "pending": 1,
      "noindex": 2
    }
  },
  "pages": [],
  "pendingUrls": [],
  "sitemaps": [],
  "issues": []
}
```

The example shows the run summary; the arrays are abbreviated. Actual exports include policy values, timestamps, duration, network counters, robots status, and populated evidence arrays.

| Field | Meaning |
| --- | --- |
| `run.status` | `completed`, `partial`, `canceled`, or `failed`; `running` cannot be exported |
| `run.stopReason` | Why the run ended, such as `queue_exhausted`, `page_limit`, `canceled`, `session_timeout`, `robots_unreachable`, `page_errors`, or `discovery_errors` |
| `run.partialReasons` | Additional frontier, link, query-variant, and sitemap budget reasons |
| `pages` | One record per attempted URL plus bounded policy-exclusion records; includes requested/final URL, HTTP status, MIME, attempts, timing, outcome, and errors |
| `pages[].html` | Raw decoded response for successfully fetched HTML; otherwise `null` |
| `pages[].robots` | Index/follow decisions and collected applicable directives |
| `pages[].inSitemap` | Whether discovery found this requested URL in a sitemap, including a late discovery after its page fetch |
| `pendingUrls` | Accepted URLs that had not started a page attempt when the run ended |
| `sitemaps` | Per-document source, status, state, type, and accepted URL evidence; retained on interruption |
| `issues` | Bounded discovery/limit diagnostics with codes and severity where applicable |

At settlement, `attempted = fetched + failed + nonHtml + canceled`. An attempt is a page task admitted to the dispatcher; cancellation can occur while it waits for its network slot. `run.network.attempts` counts actual request attempts across pages, discovery, and retries. `noindex` is a subset of successfully fetched HTML, not an additional outcome. `discovered` counts valid accepted same-origin URLs; rejected URLs can contribute exclusion records without being included in that count. Bounded omitted diagnostics are indicated by truncation flags.

Each explicit export serializes one settled snapshot and uses a run-specific, unique filename. Workers never flush or download shared batches.

## Verification and development

```sh
cd pack
npm test
npm run build
npm run check:build
npm audit --audit-level=moderate
npx playwright install --with-deps --no-shell chromium
xvfb-run -a npm run test:browser
```

`check:build` compares generated runtime artifacts with `HEAD`, so commit a reviewed rebuilt bundle before expecting that check to pass. CI installs the locked dependencies, runs unit/contract tests, rebuilds, checks committed artifacts, audits dependencies, and runs the installed extension in Chromium.

The browser suite uses the real unpacked extension, toolbar activation and `activeTab` grant, a loopback fixture server, and saved JSON downloads. It tests the current Chromium bundled with the pinned Playwright version, not the historical Chrome 120 support floor. Browser failures produce diagnostic screenshots under `test-results/browser`.

See [the audit remediation and follow-up guide](docs/AUDIT-REMEDIATION.md) for the finding-by-finding map and review priorities.

## License

GNU Affero General Public License v3; see [LICENSE](LICENSE).
