'use strict';

const { StringDecoder } = require('string_decoder');
const { randomBytes } = require('crypto');
const { randomUUID } = require('../../utils/compat');
const { normalizeLanguageCode, normalizeTranslationOptions } = require('../../utils/language-codes');
const {
    requestWithTimeout, CHROME_USER_AGENT, ensureControl, readErrorJSON, httpError,
    assertActiveControl, getRemainingTime, createApiLogger, reportApiFailure, readJSONResponse
} = require('../../utils/request-timeout');
const { responseError, unsupportedTarget, translationText } = require('../../utils/error-handler');

const URL_BASE = 'https://www.doubao.com';
const UNSUPPORTED_TARGETS = new Set(['auto', 'be', 'eu', 'is', 'ku', 'or']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_STREAM_CHARACTERS = 2000000;
const MAX_EVENT_CHARACTERS = 256000;

function createNumericId(length) {
    const bytes = randomBytes(length);
    let value = String(1 + bytes[0] % 9);
    for (let index = 1; index < length; index++) value += String(bytes[index] % 10);
    return value;
}

function mapLanguageCode(language, role = 'target') {
    if (role === 'source') return undefined;
    language = normalizeLanguageCode(language);
    if (language === 'zh-Hans') return 'zh';
    if (language === 'zh-Hant') return 'zh-hant';
    return language;
}

function validCookie(value) {
    return typeof value === 'string' && /^[A-Za-z0-9%._~|+/=-]{1,4096}$/.test(value);
}

function readCookie(headers) {
    const raw = typeof headers?.raw === 'function' ? headers.raw()['set-cookie'] : null;
    const cookies = Array.isArray(raw) ? raw : [headers?.get?.('set-cookie') || ''];
    for (const cookie of cookies) {
        const match = /(?:^|[,;]\s*)ttwid=([^;\r\n,]*)/i.exec(cookie);
        if (!match) continue;
        if (!validCookie(match[1])) throw new Error('Invalid Doubao anonymous session');
        return match[1];
    }
    return '';
}

function parseSession(html, cookie) {
    const jsonText = html.replace(/\\+"/g, '"');
    const webIdMatch = /"web_id"\s*:\s*(?:"([1-9]\d{18})"|([1-9]\d{18})(?=\s*[,}]))/.exec(jsonText);
    const webId = webIdMatch && (webIdMatch[1] || webIdMatch[2]);
    if (!cookie) {
        const match = /"ttwid"\s*:\s*"([^"\r\n]*)"/.exec(jsonText);
        if (match) {
            try { cookie = JSON.parse(`"${match[1]}"`); } catch (error) { cookie = ''; }
        }
    }
    if (!webId || !validCookie(cookie)) {
        const error = new Error('Doubao anonymous session unavailable');
        error.statusCode = 403;
        throw error;
    }
    return { webId, cookie };
}

async function createSession(control) {
    let url = `${URL_BASE}/`;
    let cookie = '';
    const visited = new Set();
    for (let redirect = 0; redirect <= 3; redirect++) {
        assertActiveControl(control);
        if (visited.has(url)) throw new Error('Invalid Doubao home redirect');
        visited.add(url);
        const headers = { 'User-Agent': CHROME_USER_AGENT };
        if (cookie) headers.Cookie = `ttwid=${cookie}`;
        const home = await requestWithTimeout(url, {
            headers,
            redirect: 'manual'
        }, getRemainingTime(control), async response => {
            assertActiveControl(control);
            cookie = readCookie(response.headers) || cookie;
            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers?.get?.('location');
                if (!location) throw new Error('Invalid Doubao home redirect');
                if (response.body && typeof response.body.destroy === 'function') response.body.destroy();
                return { location };
            }
            if (!response.ok) throw httpError('Doubao', response, await readErrorJSON(response, control));
            const html = await response.text();
            assertActiveControl(control);
            return { html };
        }, control);
        assertActiveControl(control);
        if (typeof home.html === 'string') return parseSession(home.html, cookie);
        const next = new URL(home.location, url);
        if (next.origin !== URL_BASE || next.protocol !== 'https:' || next.username || next.password) {
            throw new Error('Invalid Doubao home redirect');
        }
        url = next.toString();
    }
    throw new Error('Too many Doubao home redirects');
}

function streamError(body) {
    const status = [710012000, 710012001].includes(body?.code) ? 403 : body?.code;
    return responseError('Doubao', body, status);
}

async function readStream(body, control, log) {
    if (!body || typeof body[Symbol.asyncIterator] !== 'function' || typeof body.destroy !== 'function') {
        throw new Error('Invalid Doubao stream response');
    }
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let total = 0;
    let result = '';
    let pendingText = '';

    const consumeEvent = block => {
        assertActiveControl(control);
        let event = '';
        const data = [];
        for (const line of block.replace(/\r\n/g, '\n').split('\n')) {
            if (!line || line[0] === ':') continue;
            const separator = line.indexOf(':');
            const field = separator < 0 ? line : line.slice(0, separator);
            const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
            if (field === 'event') event = value;
            if (field === 'data') data.push(value);
        }
        const payload = data.join('\n');
        if (!event && !data.length) {
            log('Response', { event: null, rawEvent: block });
            return false;
        }
        if (event === 'done') {
            const valid = payload === '' && !!result.trim();
            log(valid ? 'Response' : 'Error Response', valid
                ? { event, data: payload }
                : { event, rawEvent: block });
            if (!valid) throw new Error('Invalid Doubao stream completion');
            return true;
        }
        if (event !== 'json') {
            log('Error Response', { event, rawEvent: block });
            throw new Error('Invalid Doubao stream event');
        }
        let snapshot;
        try {
            snapshot = JSON.parse(payload);
        } catch (error) {
            log('Error Response', { event, rawEvent: block, parseError: 'Invalid JSON' });
            throw error;
        }
        log(snapshot?.code === 0 ? 'Response' : 'Error Response', { event, body: snapshot });
        if (snapshot?.code !== 0) throw streamError(snapshot);
        const items = snapshot?.data?.items;
        if (!Array.isArray(items) || items.length !== 1 || items[0]?.index !== 0 ||
            typeof items[0]?.res !== 'string' || !items[0].res.trim()) {
            throw new Error('Invalid Doubao translation snapshot');
        }
        // The service sends complete snapshots, rather than text deltas.
        result = items[0].res;
        return false;
    };

    const consumeText = text => {
        assertActiveControl(control);
        pendingText = text;
        total += text.length;
        if (total > MAX_STREAM_CHARACTERS) throw new Error('Doubao stream response too large');
        buffer += text;
        pendingText = '';
        let separator;
        while ((separator = /\r?\n\r?\n/.exec(buffer))) {
            if (separator.index > MAX_EVENT_CHARACTERS) throw new Error('Doubao stream event too large');
            const block = buffer.slice(0, separator.index);
            buffer = buffer.slice(separator.index + separator[0].length);
            if (consumeEvent(block)) return true;
        }
        if (buffer.length > MAX_EVENT_CHARACTERS) throw new Error('Doubao stream event too large');
        return false;
    };

    try {
        for await (const chunk of body) {
            assertActiveControl(control);
            const text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            if (consumeText(text)) {
                assertActiveControl(control);
                return translationText(result, 'Doubao');
            }
        }
        if (consumeText(decoder.end())) {
            assertActiveControl(control);
            return translationText(result, 'Doubao');
        }
        throw new Error('Incomplete Doubao stream response');
    } catch (error) {
        const reason = control.error || control.signal?.reason || error;
        let trailingText = '';
        try { trailingText = decoder.end(); } catch (_) { /* Preserve the original stream error. */ }
        log('Error Response', {
            event: 'stream-end', rawFragment: buffer + pendingText + trailingText,
            reason: String(reason.message || reason).replace(/https?:\/\/[^\s]+/gi, '[URL]'),
            ...(reason.code ? { code: reason.code } : {})
        });
        throw error;
    } finally {
        body.destroy();
    }
}

async function translate(options) {
    const { text, targetLang } = normalizeTranslationOptions(options);
    const control = ensureControl(options.control);
    const log = createApiLogger(options.logApiPayload, { provider: 'Doubao' });
    try {
        if (UNSUPPORTED_TARGETS.has(targetLang)) throw unsupportedTarget('Doubao', targetLang);
        const session = await createSession(control);
        assertActiveControl(control);
        const url = new URL(`${URL_BASE}/samantha/plugin/stream_article_translate`);
        const query = {
            aid: '586864', device_platform: 'web', tea_uuid: createNumericId(18),
            version: '1.38.0', 'use-olympus-account': '1', language: 'zh',
            browser_language: 'zh-CN', real_aid: '586864', pkg_type: 'release_version',
            device_id: session.webId, web_id: session.webId, is_new_user: '0',
            region: 'CN', sys_region: 'CN', samantha_web: '1',
            version_code: '20800', pc_version: '1.38.0', web_tab_id: randomUUID()
        };
        for (const name of Object.keys(query)) url.searchParams.set(name, query[name]);
        const requestBody = {
            raw_text: [text], target_lang: mapLanguageCode(targetLang),
            translate_service: '1', frontend_source: 1, scene: 2
        };
        log('Request', { body: requestBody });
        const result = await requestWithTimeout(url.toString(), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'text/event-stream',
                'Agw-Js-Conv': 'str',
                'Cookie': `ttwid=${session.cookie}`,
                'Origin': URL_BASE,
                'Referer': `${URL_BASE}/`,
                'User-Agent': CHROME_USER_AGENT
            },
            body: JSON.stringify(requestBody)
        }, getRemainingTime(control), async response => {
            assertActiveControl(control);
            if (!response.ok) throw httpError('Doubao', response, await readErrorJSON(response, control, log));
            if ((response.headers?.get?.('content-type') || '').toLowerCase().includes('application/json')) {
                const body = await readJSONResponse(response, control, log);
                throw streamError(body);
            }
            return readStream(response.body, control, (title, payload) => log(title, {
                ...payload, status: response.status, statusText: response.statusText || ''
            }));
        }, control);
        assertActiveControl(control);
        return result;
    } catch (error) {
        throw reportApiFailure(log, error, control);
    }
}

module.exports = {
    providerId: 'doubao-web',
    displayNameKey: 'doubaoWebTranslate',
    displayName: 'Doubao',
    supportsModels: false,
    builtin: { name: 'doubao-web', url: URL_BASE, key: '', models: [], extraParams: {} },
    mapLanguageCode,
    translate
};
