const scanButton = document.getElementById('scan');
const popupStatus = document.getElementById('popup-status');
let opening = false;

function setStatus(message, isError = false) {
  popupStatus.textContent = message;
  popupStatus.dataset.error = String(isError);
}

function supportedPage(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return ['http:', 'https:'].includes(url.protocol)
      && url.hostname !== 'chromewebstore.google.com'
      && !(url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'));
  } catch {
    return false;
  }
}

scanButton.addEventListener('click', async () => {
  if (opening) return;
  opening = true;
  scanButton.disabled = true;
  setStatus('Opening crawler…');
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || !Number.isInteger(tab.id)) {
      throw new Error('No active tab is available. Select a website tab and try again.');
    }
    if (!supportedPage(tab.url)) {
      throw new Error('Open a regular HTTP or HTTPS website. Browser settings, extension pages, and the Chrome Web Store cannot be scanned.');
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'ISOLATED',
      files: ['seoTools/sayouSeoExtension.js'],
    });
    const responses = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'ISOLATED',
      func: () => {
        const session = globalThis.__truthCrawlScan;
        if (session?.version !== 1 || typeof session.getState !== 'function') return { ready: false };
        return { ready: true, ...session.getState() };
      },
    });
    const response = responses.find(item => item.frameId === 0)?.result ?? responses[0]?.result;
    if (!response?.ready || !response.visible) {
      throw new Error('The crawler did not open. Reload the website and try again.');
    }
    setStatus(response.running
      ? 'The existing crawl is open on the page. Reopening it does not start another run.'
      : 'Crawler opened on the page. Choose settings and select Start crawl when ready.');
  } catch (error) {
    const message = String(error?.message || error || 'The crawler could not be opened.').slice(0, 600);
    setStatus(message, true);
  } finally {
    opening = false;
    scanButton.disabled = false;
  }
});
