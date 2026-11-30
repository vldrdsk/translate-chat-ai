'use strict';

const { setImmediate } = require('timers');
const {
    requestWithTimeout, CHROME_USER_AGENT, ensureControl, assertActiveControl,
    getRemainingTime, createApiLogger, reportApiFailure,
    readJSONResponse, runWithTimeout, createCancelledError, isCancelledError
} = require('../../utils/request-timeout');
const { toGoogleLanguageCode } = require('../../utils/language-codes');

function googleHTTPError(provider, response) {
    const error = new Error(`${provider} API Error ${response.status}`);
    error.statusCode = response.status;
    return error;
}

function destroyErrorBody(response) {
    try { response.body?.destroy?.(); } catch (_) {}
}

function readErrorBody(response, control, log, errorReads, release) {
    let logged = false;
    let stopped = false;
    let destroyed = false;
    let finished = false;
    let rejectStopped;
    const emit = (_title, payload) => {
        if (logged || stopped) return;
        logged = true;
        log('Error Response', { ...payload, status: response.status, statusText: response.statusText || '' });
    };
    const unavailable = error => emit('Error Response', {
        bodyUnavailable: true,
        message: String(error?.message || error).replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]'),
        type: error?.type || error?.name,
        code: error?.code
    });
    const cleanup = error => {
        if (destroyed) return;
        destroyed = true;
        if (typeof release === 'function') {
            try { release(error); } catch (_) {}
        } else destroyErrorBody(response);
    };
    const stoppedRead = new Promise((resolve, reject) => { rejectStopped = reject; });
    stoppedRead.catch(() => {});
    const read = {
        stop() {
            if (finished || stopped) return;
            const error = createCancelledError('Google error response diagnostic stopped');
            unavailable(error);
            stopped = true;
            rejectStopped(error);
            cleanup(error);
        },
        done: null
    };
    // Consume once in the existing budget, without delaying configured fallback.
    // The local stop promise also works when AbortController is unavailable.
    read.done = runWithTimeout(diagnosticControl => {
        let originalTimeout;
        let restoreTimeout = false;
        try {
            if (typeof response.timeout === 'number') {
                originalTimeout = response.timeout;
                restoreTimeout = true;
                response.timeout = 0;
            }
        } catch (_) {}
        let bodyRead;
        try {
            // node-fetch creates its own timer synchronously in text(). Our
            // existing diagnostic budget already bounds this same body read.
            bodyRead = readJSONResponse(response, diagnosticControl, emit);
        } finally {
            if (restoreTimeout) {
                try { response.timeout = originalTimeout; } catch (_) {}
            }
        }
        return Promise.race([bodyRead, stoppedRead]);
    }, getRemainingTime(control), control).catch(error => {
        unavailable(error);
        cleanup(error);
    }).then(() => {
        finished = true;
        if (errorReads) errorReads.delete(read);
    });
    if (errorReads) errorReads.add(read);
}

async function readGoogleResponse(response, control, log) {
    const rawBody = await response.text();
    assertActiveControl(control);
    const status = { status: response.status, statusText: response.statusText || '' };
    let body;
    try {
        body = JSON.parse(rawBody);
    } catch (error) {
        log('Response', { ...status, rawBody, parseError: error.message });
        throw error;
    }
    log('Response', { ...status, body });
    return body;
}

// Endpoint of the Google Translate Android app, used by the old translate-chat mod for years.
// It still answers over HTTP/1.1 (node-fetch), while client=gtx may return 429 for HTTP/1.1
// clients from some networks. Primary; gtx stays as the fallback.
const ANDROID_URL = 'https://translate.google.com/translate_a/single?client=at&dt=t&dt=ld&dj=1&ie=UTF-8&oe=UTF-8';
const ANDROID_USER_AGENT = 'AndroidTranslate/5.3.0.RC02.130475354-53000263 5.1 phone TRANSLATE_OPM5_TEST_1';
// A stalled first endpoint must leave time for the gtx fallback.
const ANDROID_TIMEOUT_MS = 8000;

async function android({ text, targetLang, sourceLang = 'auto', control, logApiPayload, onDetectedLanguage }) {
    const log = createApiLogger(logApiPayload, { provider: 'Google Android' });
    try {
        control = ensureControl(control);
        const sl = toGoogleLanguageCode(sourceLang);
        const tl = toGoogleLanguageCode(targetLang);
        const body = new URLSearchParams({ sl, tl, q: text }).toString();
        log('Request', { body: { client: 'at', sl, tl, q: text } });
        const result = await requestWithTimeout(ANDROID_URL, {
            method: 'POST',
            body,
            headers: {
                'User-Agent': ANDROID_USER_AGENT,
                'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8'
            }
        }, Math.min(getRemainingTime(control), ANDROID_TIMEOUT_MS), async response => {
            assertActiveControl(control);
            if (!response.ok) throw googleHTTPError('Google Android', response);
            const data = await readGoogleResponse(response, control, log);
            if (!data || !Array.isArray(data.sentences)) throw new Error('Invalid Google Android response');
            if (typeof onDetectedLanguage === 'function' && typeof data.src === 'string') {
                try { onDetectedLanguage(data.src); } catch (_) {}
            }
            // Several sentences come as several entries; the last one may be a transliteration.
            return data.sentences.map(item => item && item.trans).filter(item => typeof item === 'string').join('');
        }, control);
        assertActiveControl(control);
        return result;
    } catch (error) {
        throw reportApiFailure(log, error, control);
    }
}

async function gtx({ text, targetLang, sourceLang = 'auto', control, logApiPayload, onDetectedLanguage }, errorReads) {
    const log = createApiLogger(logApiPayload, { provider: 'Google GTX' });
    try {
        control = ensureControl(control);
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${toGoogleLanguageCode(sourceLang)}&tl=${toGoogleLanguageCode(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
        log('Request', { body: { client: 'gtx', sl: toGoogleLanguageCode(sourceLang), tl: toGoogleLanguageCode(targetLang), dt: 't', q: text } });
        let errorResponse;
        let releaseErrorResponse;
        const result = await requestWithTimeout(url, {
            headers: { 'User-Agent': CHROME_USER_AGENT }
        }, getRemainingTime(control), async (response, release) => {
            assertActiveControl(control);
            if (!response.ok) {
                if (typeof logApiPayload !== 'function') throw googleHTTPError('Google GTX', response);
                errorResponse = response;
                releaseErrorResponse = release;
                return null;
            }
            const data = await readGoogleResponse(response, control, log);
            if (!data || !Array.isArray(data[0])) throw new Error('Invalid Google GTX response');
            // data[2] is the source language Google detected; lets the caller drop
            // "translations" of text that already was in the target language.
            if (typeof onDetectedLanguage === 'function' && typeof data[2] === 'string') {
                try { onDetectedLanguage(data[2]); } catch (_) {}
            }
            return data[0].map(item => item[0]).filter(Boolean).join('');
        }, control);
        if (errorResponse) {
            readErrorBody(errorResponse, control, log, errorReads, releaseErrorResponse);
            throw googleHTTPError('Google GTX', errorResponse);
        }
        assertActiveControl(control);
        return result;
    } catch (error) {
        throw reportApiFailure(log, error, control);
    }
}

async function translate(options) {
    let control;
    try {
        control = ensureControl(options.control);
    } catch (error) {
        throw reportApiFailure(createApiLogger(options.logApiPayload, { provider: 'Google GTX' }), error, options.control);
    }
    const errorReads = new Set();
    try {
        let result;
        try {
            result = await android({ ...options, control });
        } catch (error) {
            if (isCancelledError(error)) throw error;
            assertActiveControl(control);
            result = await gtx({ ...options, control }, errorReads);
        }
        assertActiveControl(control);
        return result;
    } finally {
        // Let already-arrived response data settle; never wait for more body data.
        if (errorReads.size) await new Promise(resolve => setImmediate(resolve));
        // Waiting for these stopped diagnostics never waits for their body reader.
        await Promise.all([...errorReads].map(read => { read.stop(); return read.done; }));
    }
}

module.exports = {
    providerId: 'google',
    displayNameKey: 'googleTranslate',
    displayName: 'Google',
    supportsModels: false,
    mapLanguageCode: toGoogleLanguageCode,
    translate,
    android,
    gtx
};
