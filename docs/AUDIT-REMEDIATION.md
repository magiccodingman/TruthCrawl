# Audit remediation and follow-up review

This change set follows the November 30, 2026 audit of `magiccodingman/TruthCrawl` at main commit `82d1c008df16afe9f44d4876b78f603c326cb445`. It repairs the crawler, extension lifecycle, export behavior, and build/verification setup. The source remains a raw HTML crawler; it does not add an SEO scoring model.

## Finding map

| Audit finding | Repair | Main regression evidence |
| --- | --- | --- |
| 1. Relative links use the origin instead of their document | Use final response URL and first base element semantics | `tests/pageTools.test.mjs`, redirected/nested crawl tests |
| 2. All query strings are deleted | Preserve query identity; optional stripping must name parameters explicitly | Query variants and duplicate/order normalization tests |
| 3. Close/restart leaves hidden work and mixed globals | One isolated controller, shared abort signal, settle before restart, retained partial results | UI lifecycle and noncooperative request cancellation tests |
| 4. Sitemap/network work is unbounded | Visited sets; URL/document/depth/body/time/frontier limits; shared request gate and bounded retries | Protocol limit, cycle, gzip, timeout, and retry tests |
| 5. Main-world tampering, CSP coupling, silent startup failures | Direct isolated injection, captured fetch, constructed shadow styles, explicit startup handshake/errors, trusted controls | UI contract tests; actual strict-CSP/page-tampering browser fixture |
| 6. Sitemap seeds bypass page scope | Validate source sitemap hosts, every page seed/link, credentials, and final response scope | Sitemap scope and rejected seed/redirect tests |
| 7. Workers retire before later links arrive | Replenish the dispatcher while discovery/active tasks can add work | Delayed root fanout and incremental discovery tests |
| 8. Discovered links appear as successes; insufficient outcome evidence | Separate counters, structured status/outcomes, request/final URLs, pending URLs, partial reasons | Exact mixed-outcome/cap accounting and export tests |
| 9. Dynamic HTML routes are excluded by suffix | Admit routes independent of suffix, classify response MIME | Dynamic `.php` and non-HTML response tests |
| 10. Robots controls are incomplete | Parse robots groups, merge meta/header directives, handle `none`/nofollow, explicit override mode | Robots precedence/encoding and page policy tests |
| 11. Invalid/gzip sitemap failures look empty | Bounded gzip decoding, strict XML/root/namespace checks, normal-absence versus failure diagnostics, root/fallback crawling | Raw/already-decoded gzip and malformed/declared/fallback tests |
| 12. Concurrent batch exports duplicate rows/files | Remove worker-triggered batch export; serialize one settled snapshot only on explicit request | 1,002-URL exactly-once regression and distinct concurrent explicit-export filenames |

The 1,002-URL regression intentionally crosses the old 1,000-row batching boundary. It verifies each requested URL appears once per snapshot. Two deliberate exports are two complete snapshots with distinct names; a crawl never creates downloads on its own.

## Additional maintenance and reliability work

- Clear TruthCrawl naming and description; remove obsolete content/bootstrap/background files and the unused root bundle.
- Reduce extension permissions to `activeTab` and `scripting`; remove broad host access and web-accessible script resources.
- Use one native-JavaScript webpack build for Chrome 120+, remove Babel/runtime overhead, pin build/test dependencies, and align package licensing with the existing AGPL license.
- Add accessible controls, keyboard focus handling, mobile layout, bounded text logging, actionable errors, and explicit public/signed-in and robots choices.
- Hold policy settings in isolated controller state and require trusted start/export interactions; page scripts cannot activate those actions with ordinary synthetic DOM events.
- Preserve completed discovery evidence on cancellation and report declared sitemap failures as incomplete discovery, rather than claiming completion.
- Preserve retry/timing/response metadata for failed body reads; avoid mutating shared abort/quota error objects between concurrent requests.
- Add CI, unit/contract tests, actual installed-extension browser fixtures, deterministic generated-artifact checks, dependency audit, and this build/use/review documentation.

## Deliberate behavior changes

Opening TruthCrawl displays controls; it no longer immediately starts a scan. Export is explicit and includes structured metadata. Consumers of the former array-only export must switch to `result.pages` and inspect `result.run.status` and `stopReason`.

Queries are preserved, which can expose more real routes and crawl traps than the former queryless crawler. Frontier, per-path variant, page, byte, and time limits keep this bounded and report partial outcomes.

The default crawl always includes the origin root, even when a sitemap exists. The UI defaults to public requests without credentials and respecting robots/nofollow. Override and signed-in behavior are explicit per-run choices. Robots matching uses the logical product token TruthCrawl while network requests retain the browser User-Agent.

Ordinary missing robots/fallback sitemap responses are informational. Unreachable robots stops crawling in respect mode. A malformed or failed declared sitemap makes an otherwise useful crawl partial. Cancellation preserves earlier results without silently downloading them.

## Verification strategy

Unit and integration fixtures exercise real source modules with controlled HTTP responses and streams. They verify URL identity, relative resolution, scope, robots rules, MIME, exact counters, concurrency, discovery interleaving, retries, cancellation, quotas, gzip/charset, export snapshots, and controller lifecycle. UI unit tests use jsdom and injected scan/download boundaries; they do not establish actual Chrome permission or download behavior.

The separate browser suite installs the unchanged unpacked extension in the pinned Playwright Chromium build, invokes the real toolbar action through CDP, and clicks the extension popup. It uses a loopback server, real fetches, actual browser downloads, a strict-CSP page, forged main-world globals, and a hanging robots response. Missing Chromium or failed activation fails the suite; it is not silently skipped.

CI also rebuilds the committed runtime bundle and fails if it differs from source. Actions are pinned to verified commit SHAs, dependencies are locked, and the workflow token has read-only repository access.

### Executed local checks

| Check | Result |
| --- | --- |
| `npm test` | 66 passing tests, no failures or skipped tests |
| `npm run build` | Production webpack build succeeded |
| `npm run check:build` | Generated artifacts match the committed snapshot |
| `npm audit --json` | Zero affected dependencies at every severity; 107 installed development dependencies |
| Browser harness and popup syntax | Passed Node syntax checks |
| Installed Chromium suite | Not executed locally; standard browser download returned HTTP 403 |

These are implementation checks, not a claim of testing against arbitrary live sites. The PR checks report CI execution independently.

The local execution environment rejected the standard Playwright Chromium download with HTTP 403 during implementation. Browser execution must therefore be checked in CI or another environment. The PR's validation section records the final executed checks separately from checks only implemented. A passing current-Chromium suite does not establish testing on actual Chrome 120.

## Focus for the next reviewing agent

1. Run the installed-extension suite and inspect its saved JSON and failure screenshots. Exercise toolbar activation on normal pages, strict CSP, and restricted browser tabs. Confirm actual downloaded files after completed and canceled runs.
2. Test the declared Chrome 120 minimum or deliberately raise the supported floor based on a browser compatibility decision. The CI browser is the current pinned Playwright Chromium.
3. Try signed-in mode against a disposable local authenticated fixture, including redirects and browser cookie rules. Confirm that public mode sends no session credentials and that exported private content is expected.
4. Use production-shaped sitemap trees, large bodies, alternate encodings, repeated query routes, slow streams, and mixed robots policies. Confirm caps produce explainable partial results and useful pending URLs.
5. Check accessibility with keyboard and assistive technology, zoom/mobile sizes, host-page CSS, and pages that alter shared DOM. Isolation protects JavaScript state; it is not a claim of complete interface integrity against a hostile page.
6. Review consumer compatibility for the structured schema, explicit export behavior, default credentials, root inclusion, query preservation, and robots policy changes.

## Remaining architectural limits

Fetch follows browser redirects before final URL validation. The final response is rejected when out of scope, but the redirect request itself may already have reached another origin. Preventing all such dispatch would require a different network architecture and an explicit redirect policy.

The crawler examines fetched static HTML. It does not execute page JavaScript, evaluate CSP `base-uri` during static parsing, perform a rendering audit, emulate a search-engine crawler's entire robots behavior, or implement a complete browser encoding-sniffing algorithm. Non-HTML bodies are classified rather than parsed, and unsupported declared charsets fail visibly.

Fetch coalesces repeated `X-Robots-Tag` header fields, so their original line boundaries are unavailable. The parser preserves an agent scope until another agent prefix; an originally separate generic field following a scoped field may be indistinguishable in the combined string.

Results live in the active tab until explicitly exported; navigation or tab closure discards that in-memory session. Browser permission restrictions, CORS, server behavior, and browser download policy can still prevent a request or download, with failures surfaced in the controls or exported evidence.
