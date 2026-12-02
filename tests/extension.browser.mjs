// Real installed-Chromium smoke test. Run separately from Node/DOM unit tests:
//   cd pack && npx playwright install --with-deps --no-shell chromium
//   xvfb-run -a npm run test:browser
// Uses a disposable profile, an unchanged unpacked extension, and loopback HTTP.
// No browser APIs, request/response bodies, permissions, or downloads are mocked.
// CDP Extensions.triggerAction invokes the actual toolbar action (and activeTab
// grant), then the actual popup button is clicked in its own browser target.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '../pack/node_modules/playwright/index.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const extensionPath = path.join(repository, 'pack', 'extension');
const artifacts = path.join(repository, 'test-results', 'browser');

async function waitUntil(probe, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Browser action popups are not guaranteed to appear as Playwright Page objects.
// Attach through the documented Target domain without modifying their source.
async function attachPopup(browserCdp, targetId) {
  const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: false });
  let sequence = 0;
  const pending = new Map();
  const onMessage = ({ sessionId: incoming, message }) => {
    if (incoming !== sessionId) return;
    const packet = JSON.parse(message);
    const call = pending.get(packet.id);
    if (!call) return;
    pending.delete(packet.id);
    clearTimeout(call.timer);
    if (packet.error) call.reject(new Error(packet.error.message));
    else call.resolve(packet.result);
  };
  browserCdp.on('Target.receivedMessageFromTarget', onMessage);
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Popup protocol call timed out: ${method}`));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    browserCdp.send('Target.sendMessageToTarget', {
      sessionId, message: JSON.stringify({ id, method, params })
    }).catch(error => {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    });
  });
  return {
    async evaluate(expression) {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
      return response.result.value;
    },
    async close() {
      browserCdp.off('Target.receivedMessageFromTarget', onMessage);
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error('Popup closed'));
      }
      pending.clear();
      await browserCdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      await browserCdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  };
}

function createSite() {
  const requests = [];
  const heldRobots = new Set();
  let holdRobots = false;
  let origin;
  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
    res.end(body);
  };
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, cookie: req.headers.cookie || null, mode: req.headers['sec-fetch-mode'] });
    const parsed = new URL(req.url, origin);
    if (parsed.pathname === '/robots.txt') {
      if (holdRobots) {
        heldRobots.add(res);
        res.once('close', () => heldRobots.delete(res));
        return;
      }
      send(res, 200, 'text/plain', `User-agent: *\nDisallow: /private\nSitemap: ${origin}/sitemap.xml\n`);
      return;
    }
    if (parsed.pathname === '/sitemap.xml') {
      const urls = ['/', '/docs/', '/product?id=1', '/product?id=2', '/media', '/missing', '/header', '/redirect', '/private'];
      send(res, 200, 'application/xml', `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(url => `<url><loc>${origin}${url}</loc></url>`).join('')}</urlset>`);
      return;
    }
    if (parsed.pathname === '/') {
      send(res, 200, 'text/html', '<!doctype html><title>TruthCrawl fixture</title><h1>ORIGIN HTML</h1><a href="/docs/">Docs</a><a href="/product?id=1">Product 1</a><a href="/product?id=2">Product 2</a>', {
        'Content-Security-Policy': "default-src 'self'; script-src 'none'; style-src 'self'; connect-src 'self'; object-src 'none'"
      });
      return;
    }
    if (parsed.pathname === '/docs/') return send(res, 200, 'text/html', '<h1>Docs</h1><a href="child">Nested child</a>');
    if (parsed.pathname === '/docs/child') return send(res, 200, 'text/html', '<h1>NESTED CHILD</h1>');
    if (parsed.pathname === '/product') return send(res, 200, 'text/html', `<h1>PRODUCT ${parsed.searchParams.get('id')}</h1>`);
    if (parsed.pathname === '/media') return send(res, 200, 'application/pdf', '%PDF-1.7 fixture');
    if (parsed.pathname === '/header') return send(res, 200, 'text/html', '<a href="/header-child">Must not follow</a>', { 'X-Robots-Tag': 'noindex, nofollow' });
    if (parsed.pathname === '/redirect') return send(res, 302, 'text/plain', '', { Location: '/docs/' });
    if (parsed.pathname === '/private') return send(res, 200, 'text/html', '<h1>ROBOTS SHOULD EXCLUDE THIS</h1>');
    return send(res, 404, 'text/html', '<h1>Not found</h1>');
  });
  return {
    server, requests, heldRobots,
    async listen() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origin = `http://127.0.0.1:${server.address().port}`;
      return origin;
    },
    hold() { holdRobots = true; },
    release() {
      holdRobots = false;
      for (const res of heldRobots) {
        if (!res.destroyed) send(res, 200, 'text/plain', 'User-agent: *\nAllow: /\n');
      }
      heldRobots.clear();
    },
    async close() {
      this.release();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

async function overlayReady(page) {
  await page.locator('#truthcrawl-root').waitFor({ state: 'visible' });
  await page.waitForFunction(() => Boolean(document.querySelector('#truthcrawl-root')?.shadowRoot?.querySelector('#truthcrawl-start')));
}

async function exportReady(page) {
  await page.waitForFunction(() => {
    const button = document.querySelector('#truthcrawl-root')?.shadowRoot?.querySelector('#truthcrawl-export');
    return button && !button.disabled;
  });
}

async function saveExport(page, name) {
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#truthcrawl-root').locator('#truthcrawl-export').click();
  const download = await downloadEvent;
  assert.equal(await download.failure(), null, 'browser must finish saving the export');
  await mkdir(artifacts, { recursive: true });
  await download.saveAs(path.join(artifacts, name));
  return JSON.parse(await readFile(path.join(artifacts, name), 'utf8'));
}

test('installed extension: real activation, isolated crawl/export, restart and cancellation', { timeout: 120000 }, async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'truthcrawl-browser-'));
  const site = createSite();
  let context;
  let page;
  const captureFailure = async name => {
    try {
      await mkdir(artifacts, { recursive: true });
      const filename = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 100) + '.png';
      if (page && !page.isClosed()) await page.screenshot({ path: path.join(artifacts, filename), fullPage: true });
    } catch { /* Diagnostic output must not replace the original test failure. */ }
  };
  // Node records failed subtests without rejecting the parent's await, so each
  // subtest needs its own diagnostic capture rather than only the outer catch.
  const runScenario = (name, body) => t.test(name, async () => {
    try { await body(); }
    catch (error) { await captureFailure(name); throw error; }
  });
  try {
    const origin = await site.listen();
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      // Headed under Xvfb in CI exercises the actual toolbar action popup.
      // Chromium 159 no longer requires --enable-unsafe-extension-debugging;
      // the Extensions domain is exposed to this trusted CDP client.
      headless: process.env.TRUTHCRAWL_HEADLESS === '1',
      acceptDownloads: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
    });
    context.setDefaultTimeout(15000);
    page = context.pages()[0] || await context.newPage();
    const browserCdp = await context.browser().newBrowserCDPSession();
    const extensions = await browserCdp.send('Extensions.getExtensions');
    const loaded = extensions.extensions.find(item => path.resolve(item.path) === extensionPath);
    assert.ok(loaded?.enabled, 'the unchanged unpacked TruthCrawl extension must be enabled');
    const popupUrl = `chrome-extension://${loaded.id}/popup.html`;
    const openPopup = async targetPage => {
      await targetPage.bringToFront();
      const targets = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }, { exclude: true }] });
      const tab = targets.targetInfos.find(info => info.type === 'tab' && info.url === targetPage.url());
      assert.ok(tab, 'actual tab target required for activeTab action grant');
      await browserCdp.send('Extensions.triggerAction', { id: loaded.id, targetId: tab.targetId });
      const popup = await waitUntil(async () => {
        const { targetInfos } = await browserCdp.send('Target.getTargets');
        return targetInfos.find(info => info.url === popupUrl);
      }, 'real extension popup');
      const remote = await attachPopup(browserCdp, popup.targetId);
      await waitUntil(() => remote.evaluate("Boolean(document.getElementById('scan'))"), 'popup control');
      return remote;
    };
    const activate = async () => {
      const popup = await openPopup(page);
      try {
        await popup.evaluate("document.getElementById('scan').click(); true");
        await overlayReady(page);
      } finally {
        await popup.close();
      }
      await page.bringToFront();
    };

    await runScenario('strict-CSP page cannot forge the scan; export has actual responses and URL identity', async () => {
      await context.addCookies([{ name: 'audit-session', value: 'fixture-only', url: origin }]);
      await page.goto(origin + '/');
      // Main-world interference is deliberate. Isolated extension fetch must ignore it.
      await page.evaluate(() => {
        window.fetch = async () => new Response('<h1>FORGED PAGE CONTENT</h1>', { headers: { 'Content-Type': 'text/html' } });
        window.__truthCrawlScan = { activate() { throw new Error('page global must never run'); } };
      });
      const downloadEvents = [];
      const recordDownload = download => downloadEvents.push(download);
      page.on('download', recordDownload);
      const beforeActivation = site.requests.length;
      await activate();
      await activate();
      const appearance = await page.locator('#truthcrawl-root').locator('[role=dialog]').evaluate(dialog => {
        const css = getComputedStyle(dialog);
        const box = dialog.getBoundingClientRect();
        return { background: css.backgroundColor, width: box.width, height: box.height };
      });
      assert.equal(appearance.background, 'rgb(255, 255, 255)', 'strict page style CSP must not strip the dialog stylesheet');
      assert.ok(appearance.width >= 280 && appearance.width <= 720 && appearance.height > 200, 'the dialog is visibly laid out');
      await page.setViewportSize({ width: 320, height: 740 });
      const narrow = await page.locator('#truthcrawl-root').locator('[role=dialog]').evaluate(dialog => {
        const box = dialog.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width, height: box.height };
      });
      assert.ok(narrow.left >= 0 && narrow.right <= 321 && narrow.width >= 280 && narrow.height <= 740, 'dialog fits a 320px viewport');
      await page.setViewportSize({ width: 1280, height: 900 });
      assert.equal(await page.locator('#truthcrawl-root').count(), 1, 'repeated toolbar activation reuses one UI');
      assert.equal(site.requests.slice(beforeActivation).filter(req => req.url === '/robots.txt').length, 0, 'opening settings does not start network work');
      const synthetic = await page.evaluate(() => {
        const shadow = document.querySelector('#truthcrawl-root').shadowRoot;
        for (const [id, value] of [
          ['truthcrawl-max-pages', '1'], ['truthcrawl-credentials', 'same-origin'], ['truthcrawl-robots', 'ignore']
        ]) {
          const control = shadow.getElementById(id);
          control.value = value;
          control.dispatchEvent(new Event('input', { bubbles: true }));
          control.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const start = shadow.getElementById('truthcrawl-start');
        start.click();
        shadow.querySelector('form').requestSubmit();
        return {
          started: start.disabled,
          maxPages: shadow.getElementById('truthcrawl-max-pages').value,
          credentials: shadow.getElementById('truthcrawl-credentials').value,
          robots: shadow.getElementById('truthcrawl-robots').value
        };
      });
      assert.deepEqual(synthetic, { started: false, maxPages: '25', credentials: 'omit', robots: 'respect' }, 'page-generated activation and setting events cannot authorize a scan');
      assert.equal(site.requests.slice(beforeActivation).filter(req => req.url === '/robots.txt').length, 0, 'synthetic Start and requestSubmit do not dispatch a crawl');
      // A page can change shared DOM values without firing events. A real click
      // must still use the user's stored policy, not those forged DOM values.
      await page.evaluate(() => {
        const shadow = document.querySelector('#truthcrawl-root').shadowRoot;
        shadow.getElementById('truthcrawl-max-pages').value = '1';
        shadow.getElementById('truthcrawl-credentials').value = 'same-origin';
        shadow.getElementById('truthcrawl-robots').value = 'ignore';
      });
      await page.locator('#truthcrawl-root').locator('#truthcrawl-start').click();
      await exportReady(page);
      const syntheticExportStarted = await page.evaluate(() => {
        const button = document.querySelector('#truthcrawl-root').shadowRoot.getElementById('truthcrawl-export');
        button.click();
        return button.disabled;
      });
      assert.equal(syntheticExportStarted, false, 'page-generated Export cannot start a download');
      assert.equal(downloadEvents.length, 0, 'finished scan and synthetic Export do not download');
      const exported = await saveExport(page, 'mixed-results.json');
      assert.equal(downloadEvents.length, 1, 'only the trusted Export click downloads');
      assert.equal(exported.schemaVersion, 1);
      assert.equal(exported.run.policy.maxPages, 25, 'DOM tampering does not change the selected page limit');
      assert.equal(exported.run.policy.credentials, 'omit', 'DOM tampering cannot opt into credentialed requests');
      assert.equal(exported.run.policy.robotsMode, 'respect', 'DOM tampering cannot override robots policy');
      assert.equal(exported.run.status, 'partial', 'the deliberate HTTP 404 must remain visible in run status');
      assert.equal(exported.run.stopReason, 'page_errors');
      const byUrl = new Map(exported.pages.map(record => [record.requestedUrl, record]));
      assert.match(byUrl.get(origin + '/')?.html ?? '', /ORIGIN HTML/);
      assert.match(byUrl.get(origin + '/docs/child')?.html ?? '', /NESTED CHILD/);
      assert.match(byUrl.get(origin + '/product?id=1')?.html ?? '', /PRODUCT 1/);
      assert.match(byUrl.get(origin + '/product?id=2')?.html ?? '', /PRODUCT 2/);
      assert.equal(byUrl.get(origin + '/media')?.outcome, 'non_html');
      assert.equal(byUrl.get(origin + '/missing')?.status, 404);
      assert.equal(byUrl.get(origin + '/redirect')?.finalUrl, origin + '/docs/');
      assert.equal(byUrl.get(origin + '/header')?.robots.nofollow, true);
      assert.equal(exported.pages.some(record => record.html?.includes('FORGED PAGE CONTENT')), false);
      assert.equal(site.requests.some(req => req.url === '/private'), false, 'robots disallow respected');
      assert.equal(site.requests.some(req => req.url === '/header-child'), false, 'HTTP nofollow respected');
      const scanRequests = site.requests.slice(beforeActivation).filter(req => req.mode !== 'navigate' && req.url !== '/favicon.ico');
      assert.equal(scanRequests.every(req => req.cookie === null), true, 'public crawl omits existing browser credentials');
      assert.deepEqual(exported.run.counts, {
        discovered: 10, attempted: 9, fetched: 7, failed: 1, nonHtml: 1,
        excluded: 1, canceled: 0, pending: 0, noindex: 1
      });
      page.off('download', recordDownload);
    });

    await runScenario('reopening a running scan does not duplicate it; close cancels before page fetch/export', async () => {
      await page.reload();
      await activate();
      site.hold();
      const beforeStart = site.requests.length;
      const downloads = [];
      const recordDownload = download => downloads.push(download);
      page.on('download', recordDownload);
      await page.locator('#truthcrawl-root').locator('#truthcrawl-start').click();
      await waitUntil(() => site.heldRobots.size === 1, 'pending robots response');
      await activate();
      assert.equal(site.requests.slice(beforeStart).filter(req => req.url === '/robots.txt').length, 1);
      assert.equal(await page.locator('#truthcrawl-root').locator('#truthcrawl-start').isDisabled(), true);
      await page.locator('#truthcrawl-root').locator('#truthcrawl-close').click();
      await page.locator('#truthcrawl-root').waitFor({ state: 'hidden' });
      await waitUntil(() => site.heldRobots.size === 0, 'canceled robots connection to close');
      site.release();
      await activate();
      await exportReady(page);
      assert.equal(downloads.length, 0, 'cancellation never automatically downloads');
      assert.deepEqual(site.requests.slice(beforeStart).filter(req => req.url !== '/favicon.ico').map(req => req.url), ['/robots.txt']);
      const exported = await saveExport(page, 'canceled.json');
      assert.equal(exported.run.status, 'canceled');
      assert.equal(exported.run.counts.attempted, 0);
      page.off('download', recordDownload);
    });

    await runScenario('signed-in selection sends the local session cookie through a same-origin redirect', async () => {
      await page.reload();
      await activate();
      const overlay = page.locator('#truthcrawl-root');
      const access = overlay.locator('#truthcrawl-credentials');
      await access.focus();
      await access.press('End');
      await access.press('Tab');
      const beforeStart = site.requests.length;
      await overlay.locator('#truthcrawl-start').click();
      await exportReady(page);
      const exported = await saveExport(page, 'signed-in.json');
      assert.equal(exported.run.policy.credentials, 'same-origin');
      const requests = site.requests.slice(beforeStart);
      for (const url of ['/robots.txt', '/sitemap.xml', '/redirect', '/docs/']) {
        const matching = requests.filter(request => request.url === url);
        assert.ok(matching.length > 0, `expected a request for ${url}`);
        assert.ok(matching.every(request => request.cookie === 'audit-session=fixture-only'),
          `expected the session cookie for ${url}`);
      }
      assert.equal(exported.pages.find(record => record.requestedUrl === origin + '/redirect')?.finalUrl,
        origin + '/docs/');
    });

    await runScenario('restricted pages show a visible startup error', async () => {
      await page.goto('chrome://version/');
      const popup = await openPopup(page);
      try {
        await popup.evaluate("document.getElementById('scan').click(); true");
        const status = await waitUntil(async () => {
          const text = await popup.evaluate("document.getElementById('popup-status').textContent");
          return /https?|not supported|cannot|unavailable|restricted/i.test(text) ? text : false;
        }, 'restricted-page error');
        assert.match(status, /https?|not supported|cannot|unavailable|restricted/i);
      } finally {
        await popup.close();
      }
    });
  } catch (error) {
    await captureFailure('browser-setup-or-top-level-failure');
    throw error;
  } finally {
    if (context) await context.close();
    await site.close();
    await rm(profile, { recursive: true, force: true });
  }
});
