import { createLogger } from './helpers/logTools.js';
import { runScan, downloadResults } from './helpers/siteCrawl.js';

const SESSION_KEY = '__truthCrawlScan';
const COUNTS = [
  ['discovered', 'Discovered'],
  ['attempted', 'Attempted'],
  ['fetched', 'HTML fetched'],
  ['failed', 'Failed'],
  ['nonHtml', 'Non-HTML'],
  ['excluded', 'Excluded'],
  ['canceled', 'Canceled'],
  ['pending', 'Pending'],
  ['noindex', 'Noindex'],
];

const styles = `
  :host { color-scheme: light; }
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  .backdrop { position: absolute; inset: 0; display: grid; place-items: center; padding: 12px;
    background: rgb(15 23 42 / 65%); }
  .panel { color: #17243b; background: #fff; font: 14px/1.5 system-ui, sans-serif;
    width: min(700px, 100%); max-height: calc(100dvh - 24px); overflow: auto;
    padding: clamp(16px, 4vw, 28px); border: 1px solid #d5deeb; border-radius: 16px;
    box-shadow: 0 18px 65px rgb(0 0 0 / 28%); text-align: left; }
  .panel:focus { outline: none; }
  header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  h1 { margin: 0; font-size: 24px; line-height: 1.2; letter-spacing: -.02em; }
  .subtitle { margin: 4px 0 0; color: #52627b; }
  .site { display: block; margin: 16px 0 8px; font: 13px/1.4 ui-monospace, monospace;
    overflow-wrap: anywhere; color: #174568; }
  p { margin: 10px 0; }
  .muted { color: #52627b; font-size: 13px; }
  fieldset { margin: 18px 0 0; padding: 0; border: 0; }
  legend { font-weight: 650; margin-bottom: 10px; }
  .settings { display: grid; grid-template-columns: minmax(105px, .65fr) minmax(0, 1.4fr) minmax(0, 1.4fr); gap: 12px; }
  label { display: block; font-weight: 600; font-size: 13px; }
  input, select { width: 100%; min-width: 0; margin-top: 6px; padding: 9px 10px; border: 1px solid #9caec5;
    border-radius: 7px; background: #fff; color: #17243b; font: inherit; }
  button { font: inherit; font-weight: 600; cursor: pointer; border-radius: 7px; border: 1px solid #8596ad;
    padding: 9px 14px; color: #21334d; background: #fff; }
  button.primary { background: #145b8d; color: #fff; border-color: #145b8d; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  input:disabled, select:disabled { color: #566278; background: #f2f5f9; }
  button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible, .log:focus-visible {
    outline: 3px solid #1176ba; outline-offset: 3px; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; }
  .status { margin-top: 20px; font-weight: 650; font-size: 16px; }
  .detail { color: #52627b; font-size: 13px; overflow-wrap: anywhere; }
  .error { color: #9c241f; padding: 9px 12px; background: #fff2f1; border-radius: 7px; overflow-wrap: anywhere; }
  dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 14px 0; }
  dl > div { background: #f2f5f9; border-radius: 7px; padding: 9px 12px; }
  dt { color: #52627b; font-size: 12px; }
  dd { margin: 2px 0 0; font-size: 20px; line-height: 1.2; font-variant-numeric: tabular-nums; }
  details { border-top: 1px solid #dce3ed; margin-top: 18px; padding-top: 12px; }
  summary { cursor: pointer; font-weight: 600; }
  .log { max-height: 180px; overflow: auto; margin-top: 8px; padding: 10px; background: #f6f8fb;
    font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  .log > div + div { margin-top: 5px; }
  @media (max-width: 560px) {
    .settings { grid-template-columns: 1fr; }
    dl > div { padding: 8px; }
    .actions > button { flex: 1 1 auto; }
  }
`;

function countValue(value) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function errorText(error) {
  const message = error?.message ?? error;
  return String(message || 'An unexpected error occurred.').slice(0, 600);
}

/**
 * Open the existing isolated-world controller, or create it once for this tab.
 * Dependencies are injectable for deterministic UI/lifecycle tests.
 */
export function showPopup({
  targetWindow = window,
  scan = runScan,
  download = downloadResults,
} = {}) {
  const existing = targetWindow[SESSION_KEY];
  if (existing) {
    if (existing.version !== 1 || typeof existing.activate !== 'function') {
      throw new Error('Reload this tab before opening the updated TruthCrawl extension.');
    }
    existing.activate();
    return existing;
  }

  const document = targetWindow.document;
  const location = new URL(targetWindow.location.href);
  if (!['http:', 'https:'].includes(location.protocol)) {
    throw new Error('Open a regular HTTP or HTTPS website to use TruthCrawl.');
  }
  if (!document.documentElement) throw new Error('This page is not ready. Reload it and try again.');

  const host = document.createElement('div');
  host.id = 'truthcrawl-root';
  host.style.cssText = 'all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; display: none !important;';
  const shadow = host.attachShadow({ mode: 'open' });
  // Constructed stylesheets avoid depending on the host page's inline-style CSP.
  if (typeof targetWindow.CSSStyleSheet?.prototype.replaceSync === 'function'
      && 'adoptedStyleSheets' in shadow) {
    const sheet = new targetWindow.CSSStyleSheet();
    sheet.replaceSync(styles);
    shadow.adoptedStyleSheets = [sheet];
  } else {
    const style = document.createElement('style');
    style.textContent = styles;
    shadow.appendChild(style);
  }

  function element(tag, attributes = {}, text) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const backdrop = element('div', { class: 'backdrop' });
  const panel = element('section', {
    class: 'panel', role: 'dialog', 'aria-modal': 'true',
    'aria-labelledby': 'truthcrawl-title', 'aria-describedby': 'truthcrawl-description', tabindex: '-1',
  });
  const header = element('header');
  const heading = element('div');
  heading.append(element('h1', { id: 'truthcrawl-title' }, 'TruthCrawl'));
  heading.append(element('p', { class: 'subtitle' }, 'Website crawler'));
  const closeButton = element('button', {
    id: 'truthcrawl-close', type: 'button', 'aria-label': 'Close crawler and cancel any active crawl',
  }, 'Close');
  header.append(heading, closeButton);
  panel.append(header, element('code', { class: 'site' }, location.origin));
  panel.append(element('p', { id: 'truthcrawl-description', class: 'muted' },
    'Collect raw HTML from this site’s root and sitemaps. JavaScript is not rendered, and TruthCrawl does not assign an SEO score.'));

  const form = element('form', { novalidate: '' });
  const settings = element('fieldset', { id: 'truthcrawl-settings' });
  settings.append(element('legend', {}, 'Crawl settings'));
  const settingsGrid = element('div', { class: 'settings' });
  const limitLabel = element('label', { for: 'truthcrawl-max-pages' }, 'Maximum pages');
  const maxPages = element('input', {
    id: 'truthcrawl-max-pages', type: 'number', min: '1', max: '1000', step: '1', value: '25', required: '',
    'aria-describedby': 'truthcrawl-settings-help',
  });
  limitLabel.append(maxPages);
  const credentialLabel = element('label', { for: 'truthcrawl-credentials' }, 'Page access');
  const credentials = element('select', { id: 'truthcrawl-credentials' });
  credentials.append(element('option', { value: 'omit' }, 'Public (no credentials)'),
    element('option', { value: 'same-origin' }, 'Signed-in session'));
  credentialLabel.append(credentials);
  const robotsLabel = element('label', { for: 'truthcrawl-robots' }, 'Robots & nofollow');
  const robots = element('select', { id: 'truthcrawl-robots', 'aria-describedby': 'truthcrawl-robots-help' });
  robots.append(element('option', { value: 'respect' }, 'Respect directives'),
    element('option', { value: 'ignore' }, 'Ignore directives'));
  robotsLabel.append(robots);
  settingsGrid.append(limitLabel, credentialLabel, robotsLabel);
  settings.append(settingsGrid);
  form.append(settings, element('p', { id: 'truthcrawl-settings-help', class: 'muted' },
    'Choose 1–1,000 pages. Signed-in mode uses your current session and may include private pages in the export.'));
  form.append(element('p', { id: 'truthcrawl-robots-help', class: 'muted' },
    'Respect mode follows robots.txt and nofollow instructions from pages, response headers, and links. Ignore mode bypasses those controls for this run. Noindex is recorded in both modes.'));
  const inputError = element('p', { id: 'truthcrawl-input-error', role: 'alert', class: 'error', hidden: '' });
  form.append(inputError);
  const actions = element('div', { class: 'actions' });
  const startButton = element('button', { id: 'truthcrawl-start', class: 'primary', type: 'button' }, 'Start crawl');
  const cancelButton = element('button', { id: 'truthcrawl-cancel', type: 'button', hidden: '' }, 'Cancel crawl');
  const exportButton = element('button', { id: 'truthcrawl-export', type: 'button', disabled: '' }, 'Export JSON');
  actions.append(startButton, cancelButton, exportButton);
  form.append(actions);
  panel.append(form);
  const status = element('p', { id: 'truthcrawl-status', class: 'status', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, 'Ready to crawl');
  const detail = element('p', { id: 'truthcrawl-detail', class: 'detail' }, 'Nothing is requested until you start.');
  panel.append(status, detail);
  const counters = element('dl', { 'aria-label': 'Crawl counts' });
  const countNodes = {};
  for (const [key, title] of COUNTS) {
    const cell = element('div');
    const value = element('dd', { id: `truthcrawl-count-${key}` }, '0');
    countNodes[key] = value;
    cell.append(element('dt', {}, title), value);
    counters.append(cell);
  }
  panel.append(counters, element('p', { class: 'muted' },
    'Attempted = HTML fetched + failed + non-HTML + canceled. Discovered and pending URLs are not successful fetches.'));
  const exportStatus = element('p', { id: 'truthcrawl-export-status', class: 'detail', role: 'status', 'aria-live': 'polite' },
    'Results stay in this tab until you explicitly export them.');
  panel.append(exportStatus);
  const activity = element('details');
  activity.append(element('summary', {}, 'Crawl activity'));
  const logBox = element('div', { id: 'truthcrawl-log', class: 'log', role: 'log', 'aria-label': 'Latest crawl activity', 'aria-live': 'off', tabindex: '0' });
  activity.append(logBox, element('p', { class: 'muted' }, 'Shows the latest 200 messages.'));
  panel.append(activity);
  backdrop.append(panel);
  shadow.append(backdrop);
  document.documentElement.append(host);

  const log = createLogger(logBox);
  let visible = false;
  let running = false;
  let exporting = false;
  let cancelRequested = false;
  let currentStatus = 'ready';
  let abortController = null;
  let runPromise = null;
  let result = null;
  let generation = 0;
  let previousFocus = null;
  // The DOM is shared with the page; it is not the authority for selected policy.
  const selectedSettings = { maxPages: '25', credentials: 'omit', robotsMode: 'respect' };

  function syncSettings() {
    maxPages.value = selectedSettings.maxPages;
    credentials.value = selectedSettings.credentials;
    robots.value = selectedSettings.robotsMode;
  }

  function selectSetting(event, key, control) {
    if (!event.isTrusted || running || exporting) {
      syncSettings();
      return;
    }
    selectedSettings[key] = control.value;
  }

  function renderCounts(counts = {}) {
    for (const [key] of COUNTS) countNodes[key].textContent = String(countValue(counts[key]));
  }

  function renderControls() {
    settings.disabled = running || exporting;
    startButton.disabled = running || exporting;
    cancelButton.hidden = !running;
    cancelButton.disabled = cancelRequested;
    exportButton.disabled = running || exporting || !result;
    startButton.textContent = result || currentStatus === 'failed' || currentStatus === 'canceled'
      ? 'Start new crawl'
      : 'Start crawl';
    exportButton.textContent = exporting ? 'Preparing export…' : 'Export JSON';
  }

  function focusable() {
    return Array.from(shadow.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]'))
      .filter(node => !node.matches(':disabled') && node.tabIndex >= 0 && !node.closest('[hidden]'))
      .filter(node => {
        const closedDetails = node.closest('details:not([open])');
        return !closedDetails || node.tagName === 'SUMMARY';
      });
  }

  function onKeydown(event) {
    if (!visible) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const nodes = focusable();
    const active = shadow.activeElement;
    const index = nodes.indexOf(active);
    if (!nodes.length) {
      event.preventDefault();
      panel.focus();
    } else if (event.shiftKey && index <= 0) {
      event.preventDefault();
      nodes.at(-1).focus();
    } else if (!event.shiftKey && (index === nodes.length - 1 || index < 0)) {
      event.preventDefault();
      nodes[0].focus();
    }
  }

  function onFocusin(event) {
    if (visible && event.target !== host && !host.contains(event.target)) {
      panel.focus({ preventScroll: true });
    }
  }

  function activate() {
    if (!visible) {
      previousFocus = document.activeElement;
      visible = true;
      document.addEventListener('keydown', onKeydown, true);
      document.addEventListener('focusin', onFocusin, true);
    }
    if (!host.isConnected) document.documentElement.append(host);
    host.style.setProperty('display', 'block', 'important');
    host.hidden = false;
    panel.focus({ preventScroll: true });
  }

  function cancel() {
    if (!running || cancelRequested) return;
    cancelRequested = true;
    currentStatus = 'canceling';
    status.textContent = 'Canceling crawl…';
    detail.textContent = 'Stopping requests and settling the current run. A new crawl can start after it stops.';
    log('Cancellation requested.');
    abortController.abort();
    renderControls();
  }

  function close() {
    cancel();
    if (!visible) return;
    visible = false;
    document.removeEventListener('keydown', onKeydown, true);
    document.removeEventListener('focusin', onFocusin, true);
    host.style.setProperty('display', 'none', 'important');
    host.hidden = true;
    if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') {
      previousFocus.focus({ preventScroll: true });
    }
  }

  function showResult(value) {
    if (!value?.run || !Array.isArray(value.pages)) {
      throw new Error('The crawl did not return a valid result. No export was created.');
    }
    result = value;
    renderCounts(value.run.counts);
    const labels = {
      completed: 'Crawl finished', partial: 'Partial crawl', canceled: 'Crawl canceled', failed: 'Crawl failed',
    };
    currentStatus = Object.hasOwn(labels, value.run.status) ? value.run.status : 'failed';
    status.textContent = labels[currentStatus];
    const seconds = Number.isFinite(value.run.durationMs) ? (value.run.durationMs / 1000).toFixed(1) : null;
    const parts = [];
    if (value.run.stopReason) parts.push(`Reason: ${String(value.run.stopReason).slice(0, 300)}.`);
    if (seconds !== null) parts.push(`Total run time: ${seconds}s.`);
    parts.push(currentStatus === 'completed'
      ? 'Review the counts and issues in the JSON export.'
      : 'This is an incomplete result. You can explicitly export the available records.');
    detail.textContent = parts.join(' ');
    exportStatus.textContent = 'Result ready. Export JSON to request a browser download.';
  }

  function start(overrides = {}) {
    if (running || exporting) return runPromise;
    // Explicit overrides are an isolated-world API for trusted callers/tests.
    // DOM activation uses only the settings captured from trusted user events.
    const chosen = { ...selectedSettings, ...overrides };
    const limitText = typeof chosen.maxPages === 'number' || typeof chosen.maxPages === 'string'
      ? String(chosen.maxPages) : '';
    const pageLimit = Number(limitText);
    syncSettings();
    if (!limitText.trim() || !Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 1000) {
      inputError.textContent = 'Enter a whole number of pages from 1 to 1,000.';
      inputError.hidden = false;
      maxPages.setAttribute('aria-invalid', 'true');
      maxPages.focus();
      return Promise.resolve(null);
    }
    if (!['omit', 'same-origin'].includes(chosen.credentials) || !['respect', 'ignore'].includes(chosen.robotsMode)) {
      inputError.textContent = 'Choose a supported page-access mode and robots policy.';
      inputError.hidden = false;
      return Promise.resolve(null);
    }
    selectedSettings.maxPages = String(pageLimit);
    selectedSettings.credentials = chosen.credentials;
    selectedSettings.robotsMode = chosen.robotsMode;
    syncSettings();
    inputError.hidden = true;
    maxPages.removeAttribute('aria-invalid');
    result = null;
    running = true;
    cancelRequested = false;
    currentStatus = 'running';
    const runGeneration = ++generation;
    abortController = new targetWindow.AbortController();
    const signal = abortController.signal;
    const options = {
      origin: location.origin,
      startUrl: `${location.origin}/`,
      maxPages: pageLimit,
      concurrency: 6,
      credentials: chosen.credentials,
      robotsMode: chosen.robotsMode,
      signal,
      log: message => {
        if (runGeneration === generation && running && !signal.aborted) log(message);
      },
      onProgress: progress => {
        if (runGeneration !== generation || !running || signal.aborted) return;
        if (progress?.counts) renderCounts(progress.counts);
        if (progress?.phase === 'discovery') status.textContent = 'Discovering sitemaps…';
        else if (progress?.phase === 'crawling') status.textContent = 'Crawling pages…';
      },
    };
    log.clear();
    log(`Starting at ${location.origin}/ with a ${pageLimit}-page limit.`);
    renderCounts();
    status.textContent = 'Starting crawl…';
    detail.textContent = `Page limit: ${pageLimit}. ${chosen.credentials === 'omit' ? 'Public mode, no credentials.' : 'Signed-in session mode.'} ${chosen.robotsMode === 'respect' ? 'Respecting robots.txt and nofollow directives.' : 'Ignoring robots.txt and nofollow directives for this run.'}`;
    exportStatus.textContent = 'No download is created automatically.';
    renderControls();

    // Defer invocation so synchronous errors and immediate cancellation follow the
    // same lifecycle path. This promise never rejects into a DOM event handler.
    runPromise = Promise.resolve().then(() => scan(options)).then(value => {
      if (runGeneration === generation) showResult(value);
      return value;
    }).catch(error => {
      if (runGeneration !== generation) return null;
      if (signal.aborted || error?.name === 'AbortError') {
        currentStatus = 'canceled';
        status.textContent = 'Crawl canceled';
        detail.textContent = 'The crawl stopped without returning an exportable result.';
      } else {
        currentStatus = 'failed';
        status.textContent = 'Crawl failed';
        detail.textContent = errorText(error);
        log(`Error: ${errorText(error)}`);
      }
      result = null;
      exportStatus.textContent = 'No download was created.';
      return null;
    }).finally(() => {
      if (runGeneration === generation) {
        running = false;
        abortController = null;
        renderControls();
      }
    });
    return runPromise;
  }

  async function exportResult() {
    if (running || exporting || !result) return;
    exporting = true;
    const snapshot = result;
    renderControls();
    exportStatus.textContent = 'Preparing the JSON download…';
    try {
      const exported = await download(snapshot, {
        document,
        URL: targetWindow.URL,
        Blob: targetWindow.Blob,
      });
      if (!exported?.downloadInitiated) throw new Error('The browser download could not be started.');
      const filename = String(exported.filename || 'crawl result').slice(0, 250);
      const size = Number.isFinite(exported.bytes) ? ` (${exported.bytes.toLocaleString()} bytes)` : '';
      exportStatus.textContent = `Download requested: ${filename}${size}. Check your browser’s downloads.`;
    } catch (error) {
      exportStatus.textContent = `Export failed: ${errorText(error)} You can retry Export JSON.`;
    } finally {
      exporting = false;
      renderControls();
    }
  }

  // requestSubmit() can produce a trusted submit event without a user click.
  // Never start from form submission; native button activation covers pointer,
  // keyboard and accessibility activation while synthetic .click() stays blocked.
  form.addEventListener('submit', event => event.preventDefault());
  startButton.addEventListener('click', event => {
    if (event.isTrusted) start();
  });
  maxPages.addEventListener('input', event => selectSetting(event, 'maxPages', maxPages));
  maxPages.addEventListener('change', event => selectSetting(event, 'maxPages', maxPages));
  credentials.addEventListener('change', event => selectSetting(event, 'credentials', credentials));
  robots.addEventListener('change', event => selectSetting(event, 'robotsMode', robots));
  closeButton.addEventListener('click', close);
  cancelButton.addEventListener('click', cancel);
  exportButton.addEventListener('click', event => {
    if (event.isTrusted) exportResult();
  });

  const session = Object.freeze({
    version: 1,
    host,
    activate,
    close,
    cancel,
    start,
    export: exportResult,
    whenSettled: () => runPromise || Promise.resolve(result),
    getState: () => ({ version: 1, status: currentStatus, visible, running, exporting, cancelRequested, resultReady: !!result }),
  });
  targetWindow[SESSION_KEY] = session;
  activate();
  return session;
}
