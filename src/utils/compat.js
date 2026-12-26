'use strict';

// Fallbacks for older TERA Toolbox builds (Electron 11 / Node 12): no global
// AbortController, no crypto.randomUUID. Native versions are used when present.
// Nothing here touches globals, so other mods in the same process are unaffected.

const crypto = require('crypto');

function randomUUID() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function createAbortError() {
  const error = new Error('This operation was aborted');
  error.name = 'AbortError';
  return error;
}

// The class must be named AbortSignal: node-fetch 2 recognizes a signal by its constructor name.
class AbortSignal {
  constructor() {
    this.aborted = false;
    this.reason = undefined;
    this.onabort = null;
    this._listeners = [];
  }

  addEventListener(type, listener, options) {
    if (type !== 'abort' || typeof listener !== 'function') return;
    if (this._listeners.some(entry => entry.listener === listener)) return;
    this._listeners.push({ listener, once: Boolean(options && options.once) });
  }

  removeEventListener(type, listener) {
    if (type !== 'abort') return;
    this._listeners = this._listeners.filter(entry => entry.listener !== listener);
  }

  throwIfAborted() {
    if (this.aborted) throw this.reason;
  }

  get [Symbol.toStringTag]() { return 'AbortSignal'; }
}

class AbortControllerFallback {
  constructor() {
    this.signal = new AbortSignal();
  }

  abort(reason) {
    const signal = this.signal;
    if (signal.aborted) return;
    signal.aborted = true;
    signal.reason = reason === undefined ? createAbortError() : reason;
    const event = { type: 'abort', target: signal, currentTarget: signal };
    const listeners = signal._listeners.slice();
    signal._listeners = signal._listeners.filter(entry => !entry.once);
    const call = fn => {
      try { fn.call(signal, event); } catch (error) { console.error('[translate-chat-ai] abort listener failed:', error); }
    };
    if (typeof signal.onabort === 'function') call(signal.onabort);
    for (const entry of listeners) call(entry.listener);
  }
}

module.exports = {
  randomUUID,
  AbortController: typeof global.AbortController === 'function' ? global.AbortController : AbortControllerFallback
};
