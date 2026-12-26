'use strict';

const { AbortController } = require('./compat');

const TRANSLATION_REQUEST_TIMEOUT_MS = 90000;
const TRANSLATION_FALLBACK_TIMEOUT_MS = 60000;
const TRANSLATION_TASK_TIMEOUT_MS = 160000;
const HTTP_REQUEST_TIMEOUT_MS = 90000;
const TRANSLATION_REQUEST_TIMEOUT_CODE = 'TRANSLATION_REQUEST_TIMEOUT';
const TRANSLATION_QUEUE_TIMEOUT_CODE = 'TRANSLATION_QUEUE_TIMEOUT';
const TRANSLATION_TASK_TIMEOUT_CODE = 'TRANSLATION_TASK_TIMEOUT';
const TRANSLATION_CANCELLED_CODE = 'TRANSLATION_CANCELLED';

const CHROME_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

function createTimeoutError(timeoutMs = TRANSLATION_REQUEST_TIMEOUT_MS, queued = false) {
  const error = new Error(`Translation ${queued ? 'queue' : 'request'} timed out after ${timeoutMs}ms`);
  error.code = queued ? TRANSLATION_QUEUE_TIMEOUT_CODE : TRANSLATION_REQUEST_TIMEOUT_CODE;
  error.timeoutMs = timeoutMs;
  return error;
}

function createTaskTimeoutError(timeoutMs = TRANSLATION_TASK_TIMEOUT_MS) {
  const error = new Error(`Translation task timed out after ${timeoutMs}ms`);
  error.code = TRANSLATION_TASK_TIMEOUT_CODE;
  error.timeoutMs = timeoutMs;
  return error;
}

function createCancelledError(message = 'Translation cancelled') {
  const error = new Error(message);
  error.code = TRANSLATION_CANCELLED_CODE;
  return error;
}

function getRemainingTime(control, defaultTimeout = TRANSLATION_REQUEST_TIMEOUT_MS) {
  if (!control || !Number.isFinite(control.deadlineAt)) return defaultTimeout;
  const now = control.now ? control.now() : Date.now();
  return Math.max(0, control.deadlineAt - now);
}

function isControlError(error) {
  return !!error && [TRANSLATION_REQUEST_TIMEOUT_CODE, TRANSLATION_QUEUE_TIMEOUT_CODE, TRANSLATION_TASK_TIMEOUT_CODE, TRANSLATION_CANCELLED_CODE].includes(error.code);
}

function assertActiveControl(control) {
  if (!control) return;
  if ((control.signal && control.signal.aborted) || (control.isCurrent && !control.isCurrent())) {
    const reason = control.error || (control.signal && control.signal.reason);
    if (isControlError(reason)) throw reason;
    throw createCancelledError(reason && reason.message);
  }
  if (getRemainingTime(control) <= 0) {
    if (control.timeoutCode === TRANSLATION_TASK_TIMEOUT_CODE) {
      throw createTaskTimeoutError(Number.isFinite(control.timeoutMs) ? control.timeoutMs : TRANSLATION_TASK_TIMEOUT_MS);
    }
    throw createTimeoutError(control.timeoutMs || TRANSLATION_REQUEST_TIMEOUT_MS);
  }
}

function isCancelledError(error) {
  return !!error && error.code === TRANSLATION_CANCELLED_CODE;
}

async function runWithTimeout(operation, timeoutMs, parentControl = null, timeoutCode = TRANSLATION_REQUEST_TIMEOUT_CODE) {
  assertActiveControl(parentControl);
  const budget = Number(timeoutMs);
  const ownTimeoutError = () => timeoutCode === TRANSLATION_TASK_TIMEOUT_CODE
    ? createTaskTimeoutError(Math.max(0, budget) || 0)
    : createTimeoutError(Math.max(0, budget) || 0);
  if (!Number.isFinite(budget) || budget <= 0) throw ownTimeoutError();

  const now = () => parentControl?.now ? parentControl.now() : Date.now();
  const setTimer = parentControl?.setTimeout || setTimeout;
  const clearTimer = parentControl?.clearTimeout || clearTimeout;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let active = true;
  let timer = null;
  let listener = null;
  let terminalError = null;
  let rejectStopped;
  const control = {
    signal: controller ? controller.signal : parentControl?.signal,
    timeoutMs: budget,
    timeoutCode,
    deadlineAt: Math.min(now() + budget, Number.isFinite(parentControl?.deadlineAt) ? parentControl.deadlineAt : Infinity),
    now,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    isCurrent: () => active && (!parentControl?.isCurrent || parentControl.isCurrent())
  };
  const stopped = new Promise((resolve, reject) => { rejectStopped = reject; });
  const close = error => {
    if (!active) return;
    active = false;
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (listener) parentControl.signal.removeEventListener('abort', listener);
    listener = null;
    if (error) {
      control.error = error;
      if (controller && !controller.signal.aborted) controller.abort(error);
    }
  };
  const stop = error => {
    if (!active) return;
    terminalError = error;
    close(error);
    rejectStopped(error);
  };
  const parentError = () => {
    try { assertActiveControl(parentControl); } catch (error) { return error; }
    const reason = parentControl?.error || parentControl?.signal?.reason;
    return isControlError(reason) ? reason : createCancelledError(reason?.message);
  };
  const timeoutError = () => {
    try { assertActiveControl(parentControl); } catch (error) { return error; }
    return ownTimeoutError();
  };

  try {
    if (parentControl?.signal) {
      listener = () => stop(parentError());
      parentControl.signal.addEventListener('abort', listener, { once: true });
    }
    timer = setTimer(() => stop(timeoutError()), getRemainingTime(control, budget));
    const operationResult = (async () => {
      assertActiveControl(parentControl);
      assertActiveControl(control);
      const result = await operation(control);
      assertActiveControl(parentControl);
      assertActiveControl(control);
      return result;
    })();
    const result = await Promise.race([operationResult, stopped]);
    assertActiveControl(parentControl);
    assertActiveControl(control);
    close();
    return result;
  } catch (error) {
    if (terminalError) {
      error = terminalError;
    } else {
      try {
        assertActiveControl(parentControl);
        if (error.code !== TRANSLATION_TASK_TIMEOUT_CODE && !isCancelledError(error)) assertActiveControl(control);
      } catch (inactiveError) {
        error = inactiveError;
      }
      close(error);
    }
    throw error;
  } finally {
    close();
  }
}

function ensureControl(control) {
  const active = control || {
    deadlineAt: Date.now() + TRANSLATION_REQUEST_TIMEOUT_MS,
    timeoutMs: TRANSLATION_REQUEST_TIMEOUT_MS
  };
  assertActiveControl(active);
  return active;
}

function createApiLogger(callback, metadata = {}) {
  return (title, payload) => {
    if (typeof callback !== 'function') return;
    try {
      const result = callback(title, { ...metadata, ...payload });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) {}
  };
}

function apiErrorMessage(error) {
  return String(error?.message || error).replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]');
}

function reportApiFailure(log, error, control) {
  try { assertActiveControl(control); } catch (inactiveError) { error = inactiveError; }
  createApiLogger(log)('Request Failed', {
    message: apiErrorMessage(error),
    type: error?.type || error?.name,
    code: error?.code,
    status: error?.statusCode ?? error?.status
  });
  return error;
}

function invalidJSONError(response, cause) {
  const message = `invalid json response body at ${response.url} reason: ${cause.message}`;
  let FetchError;
  try { FetchError = require('node-fetch').FetchError; } catch (_) {}
  if (typeof FetchError === 'function') return new FetchError(message, 'invalid-json');
  const error = new Error(message);
  error.name = 'FetchError';
  error.type = 'invalid-json';
  return error;
}

async function readJSONResponse(response, control, log) {
  assertActiveControl(control);
  const emit = createApiLogger(log);
  const title = response.ok ? 'Response' : 'Error Response';
  const status = { status: response.status, statusText: response.statusText || '' };
  let rawBody;
  let body;
  const hasText = typeof response.text === 'function';
  try {
    if (hasText) {
      rawBody = await response.text();
      assertActiveControl(control);
      try { body = JSON.parse(rawBody); } catch (error) { throw invalidJSONError(response, error); }
    } else {
      // Older response doubles expose json() only; production consumes text once.
      body = await response.json();
    }
    assertActiveControl(control);
  } catch (error) {
    assertActiveControl(control);
    if (rawBody !== undefined || error?.type === 'invalid-json' || error?.name === 'SyntaxError') {
      emit(title, { ...status, ...(rawBody === undefined ? {} : { rawBody }), parseError: apiErrorMessage(error) });
    }
    throw error;
  }
  emit(title, { ...status, body });
  return body;
}

async function readErrorJSON(response, control, log) {
  let body = {};
  try {
    body = await readJSONResponse(response, control, log);
    assertActiveControl(control);
  } catch (error) {
    assertActiveControl(control);
    if (error.name === 'AbortError' || isCancelledError(error)) throw error;
  }
  return body;
}

function httpError(provider, response, body = {}) {
  const error = new Error(`${provider ? `${provider} ` : ''}HTTP Error ${response.status}: ${response.statusText || ''}`);
  error.statusCode = response.status;
  error.responseBody = body;
  return error;
}

function isTimeoutError(error) {
  return error && (
    error.code === TRANSLATION_REQUEST_TIMEOUT_CODE ||
    error.type === 'request-timeout' ||
    error.type === 'body-timeout' ||
    error.code === 'ETIMEDOUT' ||
    (error.cause && error.cause.code === 'ETIMEDOUT')
  );
}

async function requestWithTimeout(url, options = {}, timeoutMs = HTTP_REQUEST_TIMEOUT_MS, consumeResponse = null, control = null) {
  assertActiveControl(control);
  const requestedTimeout = Number(timeoutMs);
  if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) {
    throw createTimeoutError(Math.max(0, requestedTimeout) || 0);
  }

  const httpBudget = Math.min(requestedTimeout, HTTP_REQUEST_TIMEOUT_MS);
  const remainingTime = getRemainingTime(control, httpBudget);
  const timeout = Math.min(httpBudget, remainingTime);
  const taskLimited = Number.isFinite(control?.deadlineAt) && remainingTime <= httpBudget;
  const errorTimeout = taskLimited ? (control.timeoutMs || timeout) : httpBudget;
  const timeoutError = () => taskLimited && control.timeoutCode === TRANSLATION_TASK_TIMEOUT_CODE
    ? createTaskTimeoutError(errorTimeout)
    : createTimeoutError(errorTimeout);
  const now = () => control?.now ? control.now() : Date.now();
  const setTimer = control?.setTimeout || setTimeout;
  const clearTimer = control?.clearTimeout || clearTimeout;
  const deadlineAt = now() + timeout;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const signals = [...new Set([options.signal, control?.signal].filter(Boolean))];
  const fetchOptions = {
    ...options,
    timeout,
    signal: controller ? controller.signal : (control?.signal || options.signal)
  };
  let timer = null;
  let response = null;
  let bodyDestroyed = false;
  let terminalError = null;
  let rejectStopped;
  const stopped = new Promise((resolve, reject) => { rejectStopped = reject; });
  const listeners = [];

  const destroyBody = () => {
    if (!bodyDestroyed && response?.body && typeof response.body.destroy === 'function') {
      bodyDestroyed = true;
      response.body.destroy();
    }
  };

  const abortRequest = error => {
    if (controller && !controller.signal.aborted) controller.abort(error);
    destroyBody();
  };

  const stop = error => {
    if (terminalError) return;
    terminalError = error;
    abortRequest(error);
    rejectStopped(error);
  };

  const cancelledError = signal => {
    const reason = signal === control?.signal ? (control.error || signal.reason) : signal.reason;
    if (isControlError(reason)) {
      return reason;
    }
    return createCancelledError(reason?.message);
  };

  const assertActive = () => {
    if (terminalError) {
      destroyBody();
      throw terminalError;
    }
    assertActiveControl(control);
    const abortedSignal = signals.find(signal => signal.aborted);
    if (abortedSignal) throw cancelledError(abortedSignal);
    if (now() >= deadlineAt) throw timeoutError();
  };

  for (const signal of signals) {
    if (signal.aborted) throw cancelledError(signal);
  }

  try {
    for (const signal of signals) {
      const listener = () => stop(cancelledError(signal));
      signal.addEventListener('abort', listener, { once: true });
      listeners.push([signal, listener]);
    }
    timer = setTimer(() => stop(timeoutError()), timeout);

    const operation = (async () => {
      assertActive();
      const request = require('node-fetch');
      response = await request(url, fetchOptions);
      assertActive();
      const result = typeof consumeResponse === 'function' ? await consumeResponse(response, abortRequest) : response;
      assertActive();
      return result;
    })();

    return await Promise.race([operation, stopped]);
  } catch (error) {
    if (terminalError) throw terminalError;
    try {
      assertActiveControl(control);
      const abortedSignal = signals.find(signal => signal.aborted);
      if (abortedSignal) error = cancelledError(abortedSignal);
    } catch (inactiveError) {
      error = inactiveError;
    }
    if (!isControlError(error)) {
      if (isTimeoutError(error)) {
        error = timeoutError();
      } else if (error.name === 'AbortError') {
        error = createCancelledError(error.message);
      }
    }
    abortRequest(error);
    throw error;
  } finally {
    if (timer !== null) clearTimer(timer);
    for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener);
  }
}

async function requestJSON(url, options, control, provider, log) {
  control = ensureControl(control);
  const result = await requestWithTimeout(url, options, getRemainingTime(control), async response => {
    assertActiveControl(control);
    if (!response.ok) throw httpError(provider, response, await readErrorJSON(response, control, log));
    const body = await readJSONResponse(response, control, log);
    assertActiveControl(control);
    return body;
  }, control);
  assertActiveControl(control);
  return result;
}

module.exports = {
  requestWithTimeout,
  runWithTimeout,
  requestJSON,
  ensureControl,
  createApiLogger,
  reportApiFailure,
  readJSONResponse,
  readErrorJSON,
  httpError,
  CHROME_USER_AGENT,
  TRANSLATION_REQUEST_TIMEOUT_CODE,
  TRANSLATION_REQUEST_TIMEOUT_MS,
  TRANSLATION_FALLBACK_TIMEOUT_MS,
  TRANSLATION_TASK_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  TRANSLATION_QUEUE_TIMEOUT_CODE,
  TRANSLATION_TASK_TIMEOUT_CODE,
  TRANSLATION_CANCELLED_CODE,
  createTimeoutError,
  createTaskTimeoutError,
  createCancelledError,
  getRemainingTime,
  assertActiveControl,
  isCancelledError
};
