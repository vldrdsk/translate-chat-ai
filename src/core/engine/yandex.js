'use strict';

const { randomUUID } = require('../../utils/compat');
const { normalizeLanguageCode, normalizeTranslationOptions } = require('../../utils/language-codes');
const { CHROME_USER_AGENT, ensureControl, requestJSON, createApiLogger, reportApiFailure } = require('../../utils/request-timeout');
const { responseError, unsupportedTarget, translationText } = require('../../utils/error-handler');

const URL_BASE = 'https://translate.yandex.net/api/v1/tr.json/translate';
const UNSUPPORTED_TARGETS = new Set(['zh-Hant', 'ku', 'or', 'yo']);

function mapLanguageCode(language, role = 'target') {
    language = normalizeLanguageCode(language);
    if (role === 'source' && language === 'auto') return undefined;
    if (language === 'zh-Hans' || (role === 'source' && language === 'zh-Hant')) return 'zh';
    return language;
}

async function translate(options) {
    const log = createApiLogger(options.logApiPayload, { provider: 'Yandex' });
    let control = options.control;
    try {
        const { text, sourceLang, targetLang } = normalizeTranslationOptions(options);
        control = ensureControl(control);
        if (UNSUPPORTED_TARGETS.has(targetLang)) throw unsupportedTarget('Yandex', targetLang);
        const url = new URL(URL_BASE);
        url.searchParams.set('id', `${randomUUID().replace(/-/g, '')}-0-0`);
        url.searchParams.set('srv', 'android');
        url.searchParams.set('target_lang', mapLanguageCode(targetLang));
        url.searchParams.set('text', text);
        const source = mapLanguageCode(sourceLang, 'source');
        if (source !== undefined) url.searchParams.set('source_lang', source);
        log('Request', { body: Object.fromEntries(url.searchParams) });
        const body = await requestJSON(url.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': CHROME_USER_AGENT }
        }, control, 'Yandex', log);
        if (body?.code !== 200) throw responseError('Yandex', body, body?.code);
        if (!Array.isArray(body.text) || !body.text.length || body.text.some(value => typeof value !== 'string' || !value.trim())) {
            throw new Error('Invalid Yandex translation response');
        }
        return translationText(body.text.join(''), 'Yandex');
    } catch (error) {
        throw reportApiFailure(log, error, control);
    }
}

module.exports = {
    providerId: 'yandex',
    displayNameKey: 'yandexTranslate',
    displayName: 'Yandex',
    supportsModels: false,
    builtin: { name: 'yandex', url: URL_BASE, key: '', models: [], extraParams: {} },
    mapLanguageCode,
    translate
};
