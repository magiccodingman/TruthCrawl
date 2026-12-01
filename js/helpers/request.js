// Capture once: a running scan must not switch to a subsequently replaced fetch.
const defaultFetch = typeof globalThis.fetch === 'function'
  ? globalThis.fetch.bind(globalThis) : null;
const GzipDecoder = globalThis.DecompressionStream;
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export class RequestError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TruthCrawlRequestError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function abortError(signal) {
  if (signal?.reason instanceof RequestError) return signal.reason;
  return new RequestError('aborted', 'The scan was cancelled.', { cause: signal?.reason });
}

export function checkAbort(signal) {
  if (signal?.aborted) throw abortError(signal);
}

// Some injected fetch implementations and stream readers ignore AbortSignal.
// Racing their promise still lets the scan finish; late fetch bodies are cancelled.
export function withSignal(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortError(signal)); };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      value => { cleanup(); signal.aborted ? reject(abortError(signal)) : resolve(value); },
      error => { cleanup(); reject(signal.aborted ? abortError(signal) : error); }
    );
  });
}

function scope(signals, timeoutMs) {
  const controller = new AbortController();
  const listeners = [];
  for (const signal of signals.filter(Boolean)) {
    const onAbort = () => controller.abort(abortError(signal));
    if (signal.aborted) onAbort();
    else { signal.addEventListener('abort', onAbort, { once: true }); listeners.push([signal, onAbort]); }
  }
  const timer = timeoutMs === undefined ? null : setTimeout(() => {
    controller.abort(new RequestError('timeout', `The request exceeded ${timeoutMs} ms.`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    abort: error => controller.abort(error),
    dispose() {
      if (timer !== null) clearTimeout(timer);
      for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener);
    }
  };
}

function sleep(ms, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, ms));
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(abortError(signal)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function limit(value, fallback, name, minimum = 0) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < minimum) {
    throw new TypeError(`${name} must be an integer of at least ${minimum}.`);
  }
  return result;
}

function cancelBody(body) {
  try { Promise.resolve(body?.cancel()).catch(() => {}); } catch { /* already locked */ }
}

function retryAfter(headers) {
  const value = headers.get('retry-after')?.trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function readStream(body, cap, attempt, account, failureCode = 'network_error') {
  if (body === null) return new Uint8Array();
  if (!body || typeof body.getReader !== 'function') {
    throw new RequestError('unsupported_body', 'The response does not expose a bounded readable stream.');
  }
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  let finished = false;
  try {
    while (true) {
      checkAbort(attempt.signal);
      const { done, value } = await withSignal(reader.read(), attempt.signal);
      if (done) { finished = true; break; }
      if (!(value instanceof Uint8Array)) {
        throw new RequestError('unsupported_body', 'The response stream did not contain bytes.');
      }
      account(value.byteLength);
      length += value.byteLength;
      if (length > cap) {
        throw new RequestError('byte_limit', `The response exceeds the ${cap}-byte limit.`, { limit: cap, observedBytes: length });
      }
      chunks.push(value);
    }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return result;
  } catch (caught) {
    const error = caught instanceof RequestError ? caught : new RequestError(failureCode, 'Reading the response failed.', { cause: caught });
    attempt.abort(error);
    throw error;
  } finally {
    // Do not await cancel(): a broken implementation can stall cancellation too.
    if (!finished) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* detached */ } }
    try { reader.releaseLock(); } catch { /* a noncooperative read is still pending */ }
  }
}

/**
 * All GETs, including retries, share one rate gate and byte budget.
 * `bytes` is decoded payload size. stats.totalBytes accounts stream input plus
 * extra gzip-expanded bytes (plain responses count once). Browser Fetch already
 * removes HTTP Content-Encoding, so these are observable body bytes, not wire bytes.
 */
export function createRequestClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');
  const timeoutMs = limit(options.timeoutMs, 15000, 'timeoutMs', 1);
  const maxResponseBytes = limit(options.maxResponseBytes, 2 * 1024 * 1024, 'maxResponseBytes', 1);
  const maxTotalBytes = limit(options.maxTotalBytes, 20 * 1024 * 1024, 'maxTotalBytes', 1);
  const minDelayMs = limit(options.minDelayMs, 100, 'minDelayMs');
  const maxRetries = limit(options.maxRetries, 1, 'maxRetries');
  const maxRetryDelayMs = limit(options.maxRetryDelayMs, 3000, 'maxRetryDelayMs');
  const credentials = options.credentials ?? 'omit';
  if (!['omit', 'same-origin', 'include'].includes(credentials)) throw new TypeError('Invalid credentials policy.');

  const stats = { requests: 0, attempts: 0, retries: 0, completed: 0, failed: 0, httpErrors: 0, receivedBytes: 0, decodedBytes: 0, totalBytes: 0 };
  const quota = new AbortController();
  let gate = Promise.resolve();
  let nextStart = 0;
  let cooldownUntil = 0;
  let dispatchError = null;

  function account(bytes, decoded = false) {
    if (decoded) stats.decodedBytes += bytes;
    else stats.receivedBytes += bytes;
    stats.totalBytes += bytes;
    if (stats.totalBytes > maxTotalBytes) {
      const error = new RequestError('total_byte_limit', `The scan exceeds the ${maxTotalBytes}-byte budget.`, { limit: maxTotalBytes, observedBytes: stats.totalBytes });
      stats.stopReason = error.code;
      quota.abort(error);
      throw error;
    }
  }

  function dispatchWhenReady(signal, dispatch) {
    const turn = gate.then(async () => {
      while (true) {
        checkAbort(signal);
        if (dispatchError) throw dispatchError;
        if (stats.totalBytes >= maxTotalBytes) {
          throw new RequestError('total_byte_limit', 'The scan byte budget has been consumed.');
        }
        const wait = Math.max(nextStart, cooldownUntil) - performance.now();
        if (wait <= 0) break;
        await sleep(wait, signal);
      }
      dispatch();
    });
    gate = turn.catch(() => {});
    return withSignal(turn, signal);
  }

  async function readResponse(response, headers, cap, attempt) {
    const declared = headers.get('content-length');
    if (declared && /^\d+$/.test(declared) && Number(declared) > cap) {
      cancelBody(response.body);
      throw new RequestError('byte_limit', `The declared response exceeds the ${cap}-byte limit.`, { limit: cap, observedBytes: Number(declared) });
    }
    let bytes = await readStream(response.body, cap, attempt, size => account(size));
    // Inspect bytes, not Content-Encoding: browsers transparently decode HTTP gzip.
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (typeof GzipDecoder !== 'function') throw new RequestError('gzip_unsupported', 'This browser cannot decode gzip sitemap files.');
      const compressed = bytes;
      const stream = new ReadableStream({ start(controller) { controller.enqueue(compressed); controller.close(); } });
      try {
        bytes = await readStream(stream.pipeThrough(new GzipDecoder('gzip')), cap, attempt, size => account(size, true), 'decompression_error');
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError('decompression_error', 'The gzip response is invalid.', { cause: error });
      }
    } else stats.decodedBytes += bytes.byteLength;
    const contentType = headers.get('content-type') || '';
    const charset = /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(contentType);
    const label = (charset?.[1] || charset?.[2] || charset?.[3] || 'utf-8').trim();
    let decoder;
    try { decoder = new TextDecoder(label); }
    catch { throw new RequestError('unsupported_charset', `Unsupported response charset: ${label}.`); }
    checkAbort(attempt.signal);
    return { text: decoder.decode(bytes), bytes: bytes.byteLength, contentType };
  }

  async function request(rawUrl, { kind = 'page', maxBytes } = {}) {
    let parsed;
    try { parsed = new URL(rawUrl); }
    catch { throw new RequestError('invalid_url', 'The request URL must be absolute.'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new RequestError('invalid_url', 'Only HTTP(S) URLs without credentials are allowed.');
    }
    parsed.hash = '';
    const requestedUrl = parsed.href;
    const cap = Math.min(maxResponseBytes, limit(maxBytes, maxResponseBytes, 'maxBytes', 1));
    const started = Date.now();
    const call = scope([options.signal, quota.signal]);
    let attempts = 0;
    let responseMetadata = null;
    stats.requests++;
    try {
      while (true) {
        let attempt;
        let responsePromise;
        try {
          await dispatchWhenReady(call.signal, () => {
            attempt = scope([call.signal], timeoutMs);
            attempts++;
            stats.attempts++;
            responseMetadata = null;
            responsePromise = (async () => {
              nextStart = performance.now() + minDelayMs;
              const response = await fetchImpl(requestedUrl, {
                method: 'GET', signal: attempt.signal, credentials, redirect: 'follow',
                referrerPolicy: 'no-referrer', cache: 'no-store',
                headers: { Accept: kind === 'robots' ? 'text/plain,*/*;q=0.1' : kind === 'sitemap' ? 'application/xml,text/xml,*/*;q=0.1' : 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' }
              });
              if (attempt.signal.aborted) cancelBody(response?.body);
              return response;
            })();
            // An abort can reject the queued turn before its caller awaits the body.
            responsePromise.catch(() => {});
          });
          const response = await withSignal(responsePromise, attempt.signal);
          const headers = new Headers(response.headers);
          responseMetadata = {
            finalUrl: response.url || requestedUrl, status: response.status,
            contentType: headers.get('content-type') || '', redirected: Boolean(response.redirected)
          };
          if (response.status === 0) throw new RequestError('network_error', 'The browser did not expose this response.');
          const delay = retryAfter(headers);
          if (RETRY_STATUSES.has(response.status)) {
            if (delay !== null && delay > maxRetryDelayMs) {
              dispatchError = new RequestError('retry_after_limit', 'The server requested a longer pause than this scan permits.', { status: response.status, retryAfterMs: delay });
              stats.stopReason = dispatchError.code;
            } else {
              const backoff = delay ?? Math.min(maxRetryDelayMs, 500 * (2 ** (attempts - 1)));
              cooldownUntil = Math.max(cooldownUntil, performance.now() + backoff);
            }
            if (!dispatchError && attempts <= maxRetries) {
              cancelBody(response.body);
              stats.retries++;
              continue;
            }
          }
          const body = await readResponse(response, headers, cap, attempt);
          stats.completed++;
          if (!response.ok) stats.httpErrors++;
          return {
            requestedUrl, finalUrl: response.url || requestedUrl,
            status: response.status, ok: response.ok, ...body, headers,
            redirected: Boolean(response.redirected), attempts, durationMs: Date.now() - started
          };
        } catch (caught) {
          if (!attempt) throw caught;
          const error = attempt.signal.aborted ? abortError(attempt.signal)
            : caught instanceof RequestError ? caught
              : new RequestError('network_error', 'The request failed.', { cause: caught });
          if (!call.signal.aborted && !dispatchError && ['network_error', 'timeout'].includes(error.code) && attempts <= maxRetries) {
            stats.retries++;
            cooldownUntil = Math.max(cooldownUntil, performance.now() + Math.min(maxRetryDelayMs, 500 * (2 ** (attempts - 1))));
            continue;
          }
          throw error;
        } finally { attempt?.dispose(); }
      }
    } catch (error) {
      stats.failed++;
      // Quota/abort/rate-limit reasons can be shared by concurrent calls. Give
      // each request its own metadata instead of mutating that shared reason.
      throw new RequestError(error.code || 'network_error', error.message || 'The request failed.', {
        ...error, ...responseMetadata, requestedUrl, attempts,
        durationMs: Date.now() - started, cause: error.cause || error
      });
    } finally { call.dispose(); }
  }

  return { request, stats };
}
