/** Keep untrusted crawl output as bounded text, even during long scans. */
export function createLogger(logBox, { maxEntries = 200, maxMessageLength = 2000 } = {}) {
  const document = logBox.ownerDocument;
  const entryLimit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 200;
  const messageLimit = Number.isInteger(maxMessageLength) && maxMessageLength > 0
    ? maxMessageLength
    : 2000;

  const log = (message) => {
    const wasAtBottom = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 24;
    const line = document.createElement('div');
    let text;
    try {
      text = String(message);
    } catch {
      text = '[Unreadable log message]';
    }
    line.textContent = text.length > messageLimit
      ? `${text.slice(0, messageLimit)}… [truncated]`
      : text;
    logBox.appendChild(line);
    while (logBox.childElementCount > entryLimit) {
      logBox.firstElementChild.remove();
    }
    if (wasAtBottom) logBox.scrollTop = logBox.scrollHeight;
  };

  log.clear = () => logBox.replaceChildren();
  return log;
}
