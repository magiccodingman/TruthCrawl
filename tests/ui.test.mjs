import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from '../pack/node_modules/jsdom/lib/api.js';
import { showPopup } from '../js/popupMenu.js';
import { createLogger } from '../js/helpers/logTools.js';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const emptyCounts = {
  discovered: 0, attempted: 0, fetched: 0, failed: 0, nonHtml: 0,
  excluded: 0, canceled: 0, pending: 0, noindex: 0,
};

function result(status = 'completed', counts = {}) {
  return {
    schemaVersion: 1,
    run: {
      id: 'ui-fixture', origin: 'https://fixture.example', status,
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:00.100Z',
      stopReason: status === 'partial' ? 'max_pages' : null,
      policy: {}, counts: { ...emptyCounts, ...counts }, durationMs: 100,
    },
    pages: [], sitemaps: [], issues: [],
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixture(t, overrides = {}) {
  const dom = new JSDOM('<!doctype html><body><button id="before">Original page control</button></body>', {
    url: 'https://fixture.example/some/current/page', pretendToBeVisual: true,
  });
  const before = dom.window.document.getElementById('before');
  before.focus();
  const session = showPopup({
    targetWindow: dom.window,
    scan: async () => result(),
    download: async () => ({ filename: 'fixture.json', bytes: 100, downloadInitiated: true }),
    ...overrides,
  });
  t.after(() => { session.close(); dom.window.close(); });
  return { dom, session, shadow: session.host.shadowRoot, before };
}

test('opening and repeated activation reuse one controller without starting requests', t => {
  let calls = 0;
  const { dom, session, shadow } = fixture(t, { scan: async () => { calls++; return result(); } });
  const repeated = showPopup({ targetWindow: dom.window, scan: () => assert.fail('wrong controller') });
  assert.equal(repeated, session);
  assert.equal(calls, 0);
  assert.equal(dom.window.document.querySelectorAll('#truthcrawl-root').length, 1);
  assert.equal(session.getState().status, 'ready');
  assert.equal(shadow.querySelector('[role="dialog"]').getAttribute('aria-modal'), 'true');
  assert.equal(shadow.querySelector('#truthcrawl-max-pages').value, '25');
  assert.equal(shadow.querySelector('#truthcrawl-credentials').value, 'omit');
  assert.equal(shadow.querySelector('#truthcrawl-robots').value, 'respect');
  assert.match(shadow.textContent, /raw HTML/);
  assert.match(shadow.textContent, /does not assign an SEO score/);
});

test('shared DOM scripts cannot start/export or silently opt into authenticated/ignore mode', async t => {
  const calls = [];
  const exports = [];
  const { dom, session, shadow } = fixture(t, {
    scan: async options => { calls.push(options); return result(); },
    download: async value => { exports.push(value); return { filename: 'explicit.json', downloadInitiated: true }; },
  });
  const start = shadow.querySelector('#truthcrawl-start');
  const exportButton = shadow.querySelector('#truthcrawl-export');
  const form = shadow.querySelector('form');
  const credentialInput = shadow.querySelector('#truthcrawl-credentials');
  const robotsInput = shadow.querySelector('#truthcrawl-robots');
  const limitInput = shadow.querySelector('#truthcrawl-max-pages');
  credentialInput.value = 'same-origin';
  credentialInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  robotsInput.value = 'ignore';
  robotsInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  limitInput.value = '1000';
  limitInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  start.click();
  start.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, composed: true }));
  let submitWasTrusted;
  form.addEventListener('submit', event => { submitWasTrusted = event.isTrusted; });
  form.requestSubmit();
  await nextTurn();
  assert.equal(submitWasTrusted, true, 'requestSubmit is not a trustworthy user-action gate');
  assert.equal(calls.length, 0);
  assert.equal(exports.length, 0);
  // Also cover value assignments without any event, just before deliberate activation.
  credentialInput.value = 'same-origin';
  robotsInput.value = 'ignore';
  limitInput.value = '1000';
  await session.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].credentials, 'omit');
  assert.equal(calls[0].robotsMode, 'respect');
  assert.equal(calls[0].maxPages, 25);
  assert.equal(credentialInput.value, 'omit');
  assert.equal(robotsInput.value, 'respect');
  exportButton.click();
  exportButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, composed: true }));
  await nextTurn();
  assert.equal(exports.length, 0);
  await session.export();
  assert.equal(exports.length, 1);
});

test('start snapshots settings and duplicate calls remain a single run', async t => {
  const pending = deferred();
  const calls = [];
  let exports = 0;
  const { session, shadow } = fixture(t, {
    scan: options => { calls.push(options); return pending.promise; },
    download: async () => { exports++; return { downloadInitiated: true }; },
  });
  const first = session.start({ maxPages: 41, credentials: 'same-origin', robotsMode: 'ignore' });
  const second = session.start();
  assert.equal(first, second);
  await nextTurn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].origin, 'https://fixture.example');
  assert.equal(calls[0].startUrl, 'https://fixture.example/');
  assert.equal(calls[0].maxPages, 41);
  assert.equal(calls[0].credentials, 'same-origin');
  assert.equal(calls[0].robotsMode, 'ignore');
  assert.match(shadow.querySelector('#truthcrawl-detail').textContent, /Ignoring robots\.txt and nofollow/);
  assert.match(shadow.querySelector('#truthcrawl-robots-help').textContent, /pages, response headers, and links/);
  assert.equal(calls[0].concurrency, 6);
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(shadow.querySelector('#truthcrawl-max-pages').matches(':disabled'), true);
  calls[0].onProgress({ phase: 'crawling', counts: { attempted: 2, fetched: 1, failed: 1, pending: 4 } });
  assert.equal(shadow.querySelector('#truthcrawl-count-attempted').textContent, '2');
  assert.equal(shadow.querySelector('#truthcrawl-status').textContent, 'Crawling pages…');
  pending.resolve(result('partial', { discovered: 6, attempted: 2, fetched: 1, failed: 1, pending: 4 }));
  await first;
  assert.equal(session.getState().status, 'partial');
  assert.match(shadow.querySelector('#truthcrawl-detail').textContent, /incomplete result/);
  assert.equal(shadow.querySelector('#truthcrawl-count-pending').textContent, '4');
  assert.equal(exports, 0);
  assert.doesNotMatch(shadow.querySelector('#truthcrawl-status').textContent, /success|Set/);
});

test('closing aborts and reopening cannot overlap; canceled results need an explicit export', async t => {
  const pending = deferred();
  const options = [];
  const exports = [];
  const { dom, session, shadow, before } = fixture(t, {
    scan: value => { options.push(value); return pending.promise; },
    download: async value => { exports.push(value); return { filename: 'partial.json', bytes: 15, downloadInitiated: true }; },
  });
  const finished = session.start();
  await nextTurn();
  shadow.querySelector('#truthcrawl-close').click();
  assert.equal(options[0].signal.aborted, true);
  assert.equal(session.getState().visible, false);
  assert.equal(dom.window.document.activeElement, before);
  assert.equal(exports.length, 0);
  assert.equal(showPopup({ targetWindow: dom.window }), session);
  assert.equal(session.getState().visible, true);
  assert.equal(shadow.querySelector('#truthcrawl-start').disabled, true);
  session.start();
  assert.equal(options.length, 1);
  options[0].onProgress({ phase: 'crawling', counts: { fetched: 999 } });
  options[0].log('This obsolete message must not render.');
  assert.equal(shadow.querySelector('#truthcrawl-count-fetched').textContent, '0');
  assert.doesNotMatch(shadow.querySelector('#truthcrawl-log').textContent, /obsolete/);
  const canceled = result('canceled', { discovered: 3, attempted: 1, canceled: 1, pending: 2 });
  pending.resolve(canceled);
  await finished;
  assert.equal(exports.length, 0, 'settling cancellation must not create a download');
  assert.equal(session.getState().status, 'canceled');
  assert.equal(shadow.querySelector('#truthcrawl-export').disabled, false);
  await session.export();
  assert.deepEqual(exports, [canceled]);
  assert.match(shadow.querySelector('#truthcrawl-export-status').textContent, /Download requested: partial.json/);
  assert.match(shadow.querySelector('#truthcrawl-export-status').textContent, /Check your browser/);
});

test('cancel retains the dialog, handles rejected aborts, and ignores callbacks from previous runs', async t => {
  const first = deferred();
  const second = deferred();
  const options = [];
  const { session, shadow } = fixture(t, {
    scan: value => { options.push(value); return options.length === 1 ? first.promise : second.promise; },
  });
  const firstRun = session.start();
  await nextTurn();
  shadow.querySelector('#truthcrawl-cancel').click();
  assert.equal(session.getState().visible, true);
  assert.equal(session.getState().status, 'canceling');
  assert.equal(shadow.querySelector('#truthcrawl-cancel').disabled, true);
  const abort = new Error('Aborted');
  abort.name = 'AbortError';
  first.reject(abort);
  await firstRun;
  assert.equal(session.getState().status, 'canceled');
  assert.equal(session.getState().resultReady, false);
  assert.equal(shadow.querySelector('#truthcrawl-export').disabled, true);
  const secondRun = session.start();
  await nextTurn();
  options[1].onProgress({ phase: 'crawling', counts: { attempted: 1, fetched: 1 } });
  options[0].onProgress({ phase: 'discovery', counts: { attempted: 999, fetched: 999 } });
  options[0].log('Stale previous scan');
  assert.equal(shadow.querySelector('#truthcrawl-count-fetched').textContent, '1');
  assert.equal(shadow.querySelector('#truthcrawl-status').textContent, 'Crawling pages…');
  assert.doesNotMatch(shadow.querySelector('#truthcrawl-log').textContent, /Stale previous scan/);
  second.resolve(result('completed', { attempted: 1, fetched: 1 }));
  await secondRun;
});

test('a rejected scan gives a visible failure and permits a deliberate retry', async t => {
  let calls = 0;
  let exports = 0;
  const { session, shadow } = fixture(t, {
    scan: async () => { if (++calls === 1) throw new Error('Fixture network failure'); return result(); },
    download: async () => { exports++; return { downloadInitiated: true }; },
  });
  await session.start();
  assert.equal(session.getState().status, 'failed');
  assert.match(shadow.querySelector('#truthcrawl-detail').textContent, /Fixture network failure/);
  assert.equal(shadow.querySelector('#truthcrawl-start').disabled, false);
  assert.equal(shadow.querySelector('#truthcrawl-export').disabled, true);
  assert.equal(exports, 0);
  await session.start();
  assert.equal(session.getState().status, 'completed');
  assert.equal(calls, 2);
});

test('invalid page limits never reach the crawler', async t => {
  let calls = 0;
  const { session, shadow } = fixture(t, { scan: async () => { calls++; return result(); } });
  const input = shadow.querySelector('#truthcrawl-max-pages');
  for (const value of ['', '0', '1001', '2.5', '-2']) {
    input.value = value;
    await session.start({ maxPages: value });
    assert.equal(calls, 0);
    assert.equal(shadow.querySelector('#truthcrawl-input-error').hidden, false);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
  }
  input.value = '1000';
  await session.start({ maxPages: 1000 });
  assert.equal(calls, 1);
  assert.equal(shadow.querySelector('#truthcrawl-input-error').hidden, true);
});

test('exports are explicit, cannot overlap, acknowledge only a browser request, and allow retry', async t => {
  const pending = deferred();
  let exportCalls = 0;
  const { session, shadow } = fixture(t, {
    download: async () => {
      exportCalls++;
      if (exportCalls === 1) return pending.promise;
      return { filename: 'retry.json', bytes: 77, downloadInitiated: true };
    },
  });
  await session.start();
  assert.equal(exportCalls, 0);
  const firstExport = session.export();
  await session.export();
  assert.equal(exportCalls, 1);
  assert.equal(shadow.querySelector('#truthcrawl-start').disabled, true);
  assert.equal(shadow.querySelector('#truthcrawl-export').disabled, true);
  pending.reject(new Error('Fixture download failure'));
  await firstExport;
  assert.match(shadow.querySelector('#truthcrawl-export-status').textContent, /Export failed: Fixture download failure/);
  assert.equal(shadow.querySelector('#truthcrawl-export').disabled, false);
  await session.export();
  assert.equal(exportCalls, 2);
  assert.match(shadow.querySelector('#truthcrawl-export-status').textContent, /Download requested: retry.json/);
  assert.doesNotMatch(shadow.querySelector('#truthcrawl-export-status').textContent, /saved|persisted/i);
});

test('modal traps keyboard focus and Escape cancels and restores the page control', async t => {
  const pending = deferred();
  let signal;
  const { dom, session, shadow, before } = fixture(t, {
    scan: options => { signal = options.signal; return pending.promise; },
  });
  const close = shadow.querySelector('#truthcrawl-close');
  close.focus();
  const backwards = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  dom.window.document.dispatchEvent(backwards);
  assert.equal(backwards.defaultPrevented, true);
  assert.equal(shadow.activeElement.tagName, 'SUMMARY');
  const forwards = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  dom.window.document.dispatchEvent(forwards);
  assert.equal(shadow.activeElement, close);
  before.focus();
  assert.equal(shadow.activeElement, shadow.querySelector('[role="dialog"]'));
  const running = session.start();
  await nextTurn();
  const escape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  dom.window.document.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(signal.aborted, true);
  assert.equal(session.getState().visible, false);
  assert.equal(dom.window.document.activeElement, before);
  pending.resolve(result('canceled'));
  await running;
});

test('crawl logger is text-only and bounded by message count and length', () => {
  const dom = new JSDOM('<!doctype html><div id="log"></div>');
  try {
    const box = dom.window.document.getElementById('log');
    const log = createLogger(box, { maxEntries: 3, maxMessageLength: 40 });
    log('first');
    log('second');
    log('third');
    log('<img src=x onerror=alert(1)>');
    assert.equal(box.childElementCount, 3);
    assert.equal(box.firstElementChild.textContent, 'second');
    assert.equal(box.querySelector('img'), null);
    assert.match(box.lastElementChild.textContent, /<img/);
    log('x'.repeat(5000));
    assert.ok(box.lastElementChild.textContent.length < 70);
    assert.match(box.lastElementChild.textContent, /truncated/);
    log.clear();
    assert.equal(box.childElementCount, 0);
  } finally {
    dom.window.close();
  }
});

const popupHtml = await readFile(new URL('../pack/extension/popup.html', import.meta.url), 'utf8');
const popupScript = await readFile(new URL('../pack/extension/popup.js', import.meta.url), 'utf8');

function popupFixture(t, chrome) {
  const dom = new JSDOM(popupHtml, { url: 'chrome-extension://fixture/popup.html', runScripts: 'outside-only' });
  dom.window.chrome = chrome;
  dom.window.eval(popupScript);
  t.after(() => dom.window.close());
  return {
    dom, button: dom.window.document.getElementById('scan'),
    status: dom.window.document.getElementById('popup-status'),
  };
}

test('toolbar popup handles missing or unsupported tabs before attempting injection', async t => {
  for (const tab of [null, { id: 1, url: 'chrome://settings/' }, { id: 1, url: 'https://chromewebstore.google.com/detail/fixture' }]) {
    let injections = 0;
    const { button, status } = popupFixture(t, {
      tabs: { query: async () => tab ? [tab] : [] },
      scripting: { executeScript: async () => { injections++; } },
    });
    button.click();
    await nextTurn();
    assert.equal(injections, 0);
    assert.equal(status.dataset.error, 'true');
    assert.ok(status.textContent.length > 10);
    assert.equal(button.disabled, false);
  }
});

test('toolbar popup directly injects once in ISOLATED world and awaits readiness', async t => {
  const query = deferred();
  let queryCalls = 0;
  const injections = [];
  const { dom, button, status } = popupFixture(t, {
    tabs: { query: () => { queryCalls++; return query.promise; } },
    scripting: { executeScript: async options => {
      injections.push(options);
      return options.files ? [{ frameId: 0, result: null }] : [{ frameId: 0, result: { ready: true, visible: true, running: false } }];
    } },
  });
  button.click();
  button.dispatchEvent(new dom.window.Event('click'));
  assert.equal(queryCalls, 1);
  assert.equal(button.disabled, true);
  query.resolve([{ id: 8, url: 'https://fixture.example/' }]);
  await nextTurn();
  assert.equal(injections.length, 2, 'one bundle injection and one readiness check');
  assert.equal(injections[0].files[0], 'seoTools/sayouSeoExtension.js');
  assert.equal(injections[0].world, 'ISOLATED');
  assert.equal(injections[0].target.tabId, 8);
  assert.equal(injections[1].world, 'ISOLATED');
  assert.equal(typeof injections[1].func, 'function');
  assert.equal(status.dataset.error, 'false');
  assert.match(status.textContent, /select Start crawl/);
});

test('toolbar injection errors and failed startup handshakes are visible and recoverable', async t => {
  for (const failure of ['reject', 'no_session']) {
    const { button, status } = popupFixture(t, {
      tabs: { query: async () => [{ id: 3, url: 'https://fixture.example/' }] },
      scripting: { executeScript: async options => {
        if (failure === 'reject') throw new Error('Cannot access this page');
        return options.files ? [{ frameId: 0 }] : [{ frameId: 0, result: { ready: false } }];
      } },
    });
    button.click();
    await nextTurn();
    assert.equal(status.dataset.error, 'true');
    assert.match(status.textContent, failure === 'reject' ? /Cannot access/ : /did not open/);
    assert.equal(button.disabled, false);
  }
});
