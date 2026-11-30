/**
 * translation-service.js
 * 
 * Translation Service - Handles actual translation logic
 * 
 * Responsibilities:
 * - Coordinating endpoint manager and cache manager
 * - Dispatch translation to registered engines
 * - Handle translation errors and fallback logic
 */

'use strict';

const { handleTranslationError } = require('../utils/error-handler');
const {
    TRANSLATION_REQUEST_TIMEOUT_MS, TRANSLATION_FALLBACK_TIMEOUT_MS,
    TRANSLATION_TASK_TIMEOUT_MS, TRANSLATION_TASK_TIMEOUT_CODE,
    assertActiveControl, isCancelledError, getRemainingTime, runWithTimeout
} = require('../utils/request-timeout');
const TRANSLATION_TEST_TIMEOUT_MS = 30000;
const { normalizeLanguageCode, toAppLanguageCode } = require('../utils/language-codes');
const { checkTargetScript } = require('../utils/chat-filters');
const DETECTOR_MIN_LETTERS = 20;
const { DEFAULT_THINKING_CONFIG } = require('./reasoning/reasoning-controller');
const ai = require('./engine/ai-engine');
const deepl = require('./engine/deepl');
const google = require('./engine/google');
const builtinEngines = [
    require('./engine/bilibili'),
    require('./engine/microsoft'),
    require('./engine/lara'),
    require('./engine/alibaba'),
    require('./engine/yandex'),
    require('./engine/doubao-web')
];
const engines = new Map([ai, deepl, google, ...builtinEngines].map(engine => [engine.providerId, engine]));

function getEngine(providerId) {
    return engines.get(providerId) || ai;
}

function listBuiltinEngines() {
    return builtinEngines.slice();
}

function getProviderId(endpointInfo) {
    if (endpointInfo?.isGoogle) return 'google';
    const endpoint = endpointInfo?.endpoint;
    const engine = engines.get(endpoint?.providerId);
    if (endpoint?.builtin === true && engine?.builtin && endpoint.url === engine.builtin.url) return engine.providerId;
    if (endpoint?.builtin !== true && endpoint?.type === 'deepl') return 'deepl';
    return 'ai';
}

function formatApiPayload(payload) {
    // Keep JSON's field/value semantics, but display text with real line breaks.
    const value = JSON.parse(JSON.stringify(payload));
    const lines = [];
    const append = (text, indent = '') => {
        const width = Math.max(1, 120 - indent.length);
        for (const line of text.split(/\r\n|\r|\n/)) {
            const characters = Array.from(line);
            if (!characters.length) lines.push(indent);
            for (let offset = 0; offset < characters.length; offset += width) {
                lines.push(indent + characters.slice(offset, offset + width).join(''));
            }
        }
    };
    const write = (label, item, indent = '') => {
        const prefix = `${label}:`;
        if (typeof item === 'string') {
            const textLines = item.split(/\r\n|\r|\n/);
            const inline = `${prefix} ${item || '""'}`;
            if (textLines.length === 1 && Array.from(indent + inline).length <= 120) {
                append(inline, indent);
                return;
            }
            append(prefix, indent);
            append(item, `${indent}  `);
        } else if (item && typeof item === 'object') {
            const entries = Object.entries(item);
            append(`${prefix}${entries.length ? '' : Array.isArray(item) ? ' []' : ' {}'}`, indent);
            for (const [key, child] of entries) {
                const childLabel = Array.isArray(item)
                    ? `[${key}]${child && typeof child.role === 'string' ? ` (${child.role})` : ''}`
                    : key;
                write(childLabel, child, `${indent}  `);
            }
        } else {
            append(`${prefix} ${JSON.stringify(item)}`, indent);
        }
    };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, item] of Object.entries(value)) write(key, item);
    } else {
        write('body', value);
    }
    return lines.join('\n');
}

// Supported languages list - single source of truth
const AVAILABLE_LANGUAGES = [
    'am', 'ar', 'az', 'be', 'bg', 'bn', 'ca', 'cs', 'da', 'de',
    'el', 'en', 'es', 'et', 'eu', 'fa', 'fi', 'fr', 'gu', 'he',
    'hi', 'hr', 'hu', 'hy', 'is', 'it', 'ja', 'ka', 'kn', 'ko',
    'ku', 'lo', 'lt', 'lv', 'ml', 'mr', 'ms', 'nl', 'no', 'or',
    'pa', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sq', 'sr', 'sv',
    'ta', 'te', 'th', 'tl', 'tr', 'uk', 'ur', 'vi', 'yo',
    'zh-Hans', 'zh-Hant', 'auto'
];

/**
 * Translation service class
 */
class TranslationService {
    /**
     * @param {EndpointManager} endpointManager - Endpoint manager instance
     * @param {Object} i18n - I18n instance (optional)
     */
    constructor(endpointManager, i18n = null) {
        const { defaultCacheManager } = require('../managers/cache-manager');
        const { detectLanguage } = require('../../lib/language-detector/lib/language-detector');
        this.endpointManager = endpointManager;
        this.i18n = i18n;
        this.cacheManager = defaultCacheManager;
        this._detectLanguage = detectLanguage;
        this.thinkingConfig = { ...DEFAULT_THINKING_CONFIG };
        this.apiLogEnabled = false;
        this.apiLogLogger = null;

        // Translation state tracking
        this.state = {
            receive: this._createState(),
            send: this._createState()
        };
    }

    _createState(overrides = {}) {
        return {
            model: '',
            errorType: '',
            usedFallback: false,
            primaryModel: '',
            primaryErrorType: '',
            fallbackModel: '',
            fallbackErrorType: '',
            ...overrides
        };
    }

    _setState(direction, overrides = {}) {
        this.state[direction] = this._createState(overrides);
    }

    _formatFallbackSuccess(model, primaryModel, primaryErrorType) {
        return `${model} (${primaryErrorType})`;
    }

    _formatFallbackFailure(primaryModel, primaryErrorType, fallbackModel, fallbackErrorType) {
        return `${primaryModel}: ${primaryErrorType} / ${fallbackModel}: ${fallbackErrorType}`;
    }

    /**
     * Set i18n instance
     * @param {Object} i18n
     */
    setI18n(i18n) {
        this.i18n = i18n;
    }

    setThinkingConfig(config = {}) {
        this.thinkingConfig = {
            ...this.thinkingConfig,
            ...config
        };
    }

    setApiLogLogger(logger) {
        this.apiLogLogger = typeof logger === 'function' ? logger : null;
    }

    setApiLogEnabled(enabled) {
        this.apiLogEnabled = enabled === true;
        return this.apiLogEnabled;
    }

    toggleApiLog() {
        return this.setApiLogEnabled(!this.apiLogEnabled);
    }

    _logApiPayload(title, payload) {
        if (!this.apiLogEnabled || !this.apiLogLogger) return;

        try {
            const result = this.apiLogLogger(`[TERA Translate API Log] ${title}\n${formatApiPayload(payload)}`);
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (e) {
            console.error('API log failed:', e);
        }
    }

    /**
     * Get i18n translate function
     * @private
     */
    _getTranslateFunc() {
        return this.i18n ? (key, ...args) => this.i18n.t(key, ...args) : null;
    }

    /**
     * Get fallback endpoint info
     * @private
     * @returns {{endpoint: Object|null, model: string, isGoogle: boolean}}
     */
    _getFallbackEndpointInfo() {
        return this.endpointManager.getFallbackEndpointInfo();
    }

    /**
     * Get provider name from endpoint info
     * @private
     * @param {{endpoint: Object|null, model: string, isGoogle: boolean}} endpointInfo
     * @returns {string}
     */
    _getProviderName(endpointInfo) {
        if (!endpointInfo) return 'unknown';
        if (endpointInfo.isGoogle) {
            return 'Google';
        }
        if (endpointInfo.model) return endpointInfo.model;
        const providerId = getProviderId(endpointInfo);
        if (providerId !== 'ai') {
            const engine = getEngine(providerId);
            return this.i18n && engine.displayNameKey
                ? this.i18n.t(engine.displayNameKey)
                : engine.displayName;
        }
        return endpointInfo.endpoint?.name || 'unknown';
    }

    /**
     * Check if two endpoint infos represent the same provider
     * @private
     * @param {Object} primaryInfo
     * @param {Object} fallbackInfo
     * @returns {boolean}
     */
    _isSameEndpointInfo(primaryInfo, fallbackInfo) {
        if (!primaryInfo || !fallbackInfo) return false;
        if (primaryInfo.isGoogle && fallbackInfo.isGoogle) return true;
        if (primaryInfo.isGoogle !== fallbackInfo.isGoogle) return false;

        const primaryName = primaryInfo.endpoint?.name || '';
        const fallbackName = fallbackInfo.endpoint?.name || '';
        const primaryModel = primaryInfo.model || '';
        const fallbackModel = fallbackInfo.model || '';

        return primaryName === fallbackName && primaryModel === fallbackModel;
    }

    getChatEndpoints(direction) {
        const copy = info => info ? JSON.parse(JSON.stringify(info)) : null;
        const primary = copy(direction === 'send'
            ? this.endpointManager.getSendEndpointInfo()
            : this.endpointManager.getReceiveEndpointInfo());
        const fallback = copy(this._getFallbackEndpointInfo());
        return {
            primary,
            fallback: fallback && !this._isSameEndpointInfo(primary, fallback) ? fallback : null,
            thinkingConfig: { ...this.thinkingConfig }
        };
    }

    /**
     * Translate using the provider captured with the message.
     * @private
     */
    async _translateWithEndpointInfo(text, targetLang, sourceLang, endpointInfo, contextOptions = {}, direction = 'receive', control = null, thinkingConfig = this.thinkingConfig) {
        assertActiveControl(control);
        const providerName = this._getProviderName(endpointInfo);
        const providerId = getProviderId(endpointInfo);
        let translatedText;
        let detectedLang = null;
        if (providerId === 'google') {
            translatedText = await this._translateWithGoogle(text, targetLang, sourceLang, control, lang => { detectedLang = lang; });
        } else {
            translatedText = await getEngine(providerId).translate({
                text,
                targetLang,
                sourceLang,
                endpoint: endpointInfo.endpoint,
                model: endpointInfo.model,
                contextOptions,
                direction,
                thinkingConfig,
                control,
                logApiPayload: this._logApiPayload.bind(this)
            });
        }
        assertActiveControl(control);
        return { text: translatedText, provider: providerName, detectedLang };
    }

    /**
     * Execute translation for receiving
     * @param {string} text - Text to translate
     * @param {string} targetLang - Target language
     * @param {string} sourceLang - Source language
     * @param {boolean} useCache - Whether to use cache
     * @returns {Promise<{text: string, provider: string}>}
     */
    async translateForReceive(text, targetLang, sourceLang = 'auto', useCache = true, contextOptions = {}) {
        return this._translate(text, targetLang, sourceLang, useCache, this.getChatEndpoints('receive'), 'receive', contextOptions);
    }

    /**
     * Execute translation for sending
     * @param {string} text - Text to translate
     * @param {string} targetLang - Target language
     * @param {string} sourceLang - Source language
     * @param {boolean} useCache - Whether to use cache
     * @returns {Promise<{text: string, provider: string}>}
     */
    async translateForSend(text, targetLang, sourceLang = 'auto', useCache = true, contextOptions = {}) {
        return this._translate(text, targetLang, sourceLang, useCache, this.getChatEndpoints('send'), 'send', contextOptions);
    }

    /**
     * General translation method (for UI translation, etc.)
     * @param {string} text - Text to translate
     * @param {string} targetLang - Target language
     * @param {string} sourceLang - Source language
     * @param {boolean} useCache - Whether to use cache
     * @returns {Promise<string>}
     */
    async translate(text, targetLang, sourceLang = 'auto', useCache = true) {
        const result = await this.translateForReceive(text, targetLang, sourceLang, useCache);
        return result.text;
    }

    /**
     * Translate one provider stage. The queue commits status in message order.
     */
    async translateAttempt({ text, targetLang, sourceLang = 'auto', useCache = true, endpointInfo, direction, contextOptions = {}, control = null, thinkingConfig = this.thinkingConfig, isFallback = false }) {
        const timeoutMs = isFallback ? TRANSLATION_FALLBACK_TIMEOUT_MS : TRANSLATION_REQUEST_TIMEOUT_MS;
        control = control || {
            deadlineAt: Date.now() + timeoutMs,
            timeoutMs
        };
        assertActiveControl(control);
        sourceLang = normalizeLanguageCode(sourceLang);
        targetLang = normalizeLanguageCode(targetLang);
        // Already in the target language? 1) by alphabet, 2) by the detector on long Latin text.
        // The detector is wrong too often on short chat lines ("го в данж" -> bg, "need tank" -> et),
        // so it is never used as the source language: a wrong source spoils the translation itself.
        if (this._isAlreadyInTargetLanguage(text, targetLang)) {
            return { text, provider: 'Skip' };
        }

        // Check cache
        const cacheKey = this.cacheManager.generateKey(text, sourceLang, targetLang, direction);

        if (useCache) {
            assertActiveControl(control);
            const cachedResult = this.cacheManager.get(cacheKey);
            if (cachedResult) {
                return { text: cachedResult, provider: 'Cache' };
            }
        }

        const result = await this._translateWithEndpointInfo(
            text, targetLang, sourceLang, endpointInfo, contextOptions,
            isFallback ? 'fallback' : direction, control, thinkingConfig
        );
        assertActiveControl(control);
        if (typeof result.text !== 'string' || !result.text.trim()) {
            throw new Error('Invalid translation response');
        }
        // 3) The provider itself says the text already was in the target language.
        if (result.detectedLang && toAppLanguageCode(result.detectedLang) === targetLang) {
            if (useCache) this.cacheManager.set(cacheKey, text);
            return { text, provider: 'Skip' };
        }
        if (useCache && result.text) {
            assertActiveControl(control);
            this.cacheManager.set(cacheKey, result.text);
        }
        return result;
    }

    _isAlreadyInTargetLanguage(text, targetLang) {
        const verdict = checkTargetScript(text, targetLang);
        if (verdict !== null) return verdict === 'skip';
        // Latin text, Latin-script target: trust the detector only on longer text.
        const letterCount = (String(text).match(/\p{L}/gu) || []).length;
        if (letterCount < DETECTOR_MIN_LETTERS) return false;
        return this._detectLanguage(text) === targetLang;
    }

    async translateTask(options, control = null, meta = {}) {
        const run = async parentControl => {
            assertActiveControl(parentControl);
            Object.assign(meta, { usedFallback: false, primaryError: null, fallbackError: null });
            const { endpoints, ...attemptOptions } = options;
            const attempt = (endpointInfo, isFallback, timeoutMs) => runWithTimeout(childControl => this.translateAttempt({
                ...attemptOptions,
                endpointInfo,
                thinkingConfig: endpoints.thinkingConfig,
                isFallback,
                control: childControl
            }), timeoutMs, parentControl);
            try {
                return await attempt(endpoints.primary, false, TRANSLATION_REQUEST_TIMEOUT_MS);
            } catch (error) {
                assertActiveControl(parentControl);
                if (isCancelledError(error) || error.code === TRANSLATION_TASK_TIMEOUT_CODE) throw error;
                meta.primaryError = error;
                if (!endpoints.fallback) throw error;
                meta.usedFallback = true;
                console.warn(`Translation failed for ${options.direction}, trying fallback:`, error.message);
            }
            try {
                return await attempt(endpoints.fallback, true, TRANSLATION_FALLBACK_TIMEOUT_MS);
            } catch (error) {
                assertActiveControl(parentControl);
                if (isCancelledError(error) || error.code === TRANSLATION_TASK_TIMEOUT_CODE) throw error;
                meta.fallbackError = error;
                throw error;
            }
        };
        const reuseDeadline = Number.isFinite(control?.deadlineAt) &&
            getRemainingTime(control, TRANSLATION_TASK_TIMEOUT_MS) <= TRANSLATION_TASK_TIMEOUT_MS;
        return reuseDeadline
            ? run(control)
            : runWithTimeout(run, TRANSLATION_TASK_TIMEOUT_MS, control, TRANSLATION_TASK_TIMEOUT_CODE);
    }

    recordQueueOutcome(direction, { result, error, primaryError, fallbackError, usedFallback = false, primaryProvider = 'unknown', fallbackProvider = 'unknown' }) {
        const failure = error?.code === TRANSLATION_TASK_TIMEOUT_CODE ? error : fallbackError || error || primaryError;
        if (isCancelledError(failure)) return failure;
        const translateFunc = this._getTranslateFunc();
        const primaryErrorType = primaryError
            ? handleTranslationError(primaryError, primaryProvider, translateFunc).type
            : '';

        if (result) {
            if (primaryError) {
                this._setState(direction, {
                    model: result.provider,
                    errorType: primaryErrorType,
                    usedFallback: true,
                    primaryModel: primaryProvider,
                    primaryErrorType
                });
                return { ...result, usedFallback: true, primaryProvider, primaryErrorType };
            }
            this._setState(direction, ['Skip', 'Cache'].includes(result.provider) ? {} : { model: result.provider });
            return result;
        }

        if (failure.code === TRANSLATION_TASK_TIMEOUT_CODE) {
            const errorType = handleTranslationError(failure, primaryProvider, translateFunc).type;
            const fallbackErrorType = fallbackError
                ? handleTranslationError(fallbackError, fallbackProvider, translateFunc).type
                : '';
            this._setState(direction, {
                model: primaryProvider,
                errorType,
                usedFallback: false,
                primaryModel: primaryError ? primaryProvider : '',
                primaryErrorType,
                fallbackModel: usedFallback ? fallbackProvider : '',
                fallbackErrorType
            });
            Object.assign(failure, {
                primaryProvider,
                primaryErrorType: primaryErrorType || errorType,
                fallbackProvider,
                fallbackErrorType,
                errorType
            });
            return failure;
        }

        const primaryType = primaryErrorType || handleTranslationError(failure, primaryProvider, translateFunc).type;
        if (fallbackError && primaryError) {
            const fallbackErrorType = handleTranslationError(fallbackError, fallbackProvider, translateFunc).type;
            const errorType = this._formatFallbackFailure(primaryProvider, primaryType, fallbackProvider, fallbackErrorType);
            this._setState(direction, {
                model: primaryProvider,
                errorType,
                primaryModel: primaryProvider,
                primaryErrorType: primaryType,
                fallbackModel: fallbackProvider,
                fallbackErrorType
            });
            Object.assign(failure, { primaryProvider, primaryErrorType: primaryType, fallbackProvider, fallbackErrorType, errorType });
        } else {
            this._setState(direction, { model: primaryProvider, errorType: primaryType });
            Object.assign(failure, { primaryProvider, primaryErrorType: primaryType, errorType: primaryType });
        }
        return failure;
    }

    async _translate(text, targetLang, sourceLang, useCache, endpoints, direction, contextOptions = {}) {
        const primaryProvider = this._getProviderName(endpoints.primary);
        const fallbackProvider = this._getProviderName(endpoints.fallback);
        const options = { text, targetLang, sourceLang, useCache, direction, contextOptions, endpoints };
        const meta = {};
        try {
            const result = await this.translateTask(options, null, meta);
            return this.recordQueueOutcome(direction, { result, ...meta, primaryProvider, fallbackProvider });
        } catch (error) {
            if (isCancelledError(error)) throw error;
            console.error(`Translation failed for ${direction}${meta.usedFallback ? ' (fallback)' : ''}:`, error.message);
            throw this.recordQueueOutcome(direction, { error, ...meta, primaryProvider, fallbackProvider });
        }
    }

    /**
     * Translate using the Google GTX API
     * @private
     */
    async _translateWithGoogle(text, targetLang, sourceLang, control = null, onDetectedLanguage = undefined) {
        const result = await getEngine('google').translate({
            text, targetLang, sourceLang, control, onDetectedLanguage,
            logApiPayload: this.apiLogEnabled ? this._logApiPayload.bind(this) : undefined
        });
        assertActiveControl(control);
        return result;
    }

    /**
     * Google GTX API
     * @private
     */
    async _googleGTX(text, targetLang, sourceLang, control = null) {
        return getEngine('google').gtx({
            text, targetLang, sourceLang, control,
            logApiPayload: this.apiLogEnabled ? this._logApiPayload.bind(this) : undefined
        });
    }

    /**
     * Get translation provider name for receive direction
     * @returns {string}
     */
    getReceiveProvider() {
        const state = this.state.receive;
        if (state.usedFallback && state.primaryErrorType) {
            return this._formatFallbackSuccess(state.model, state.primaryModel, state.primaryErrorType);
        }
        if (state.errorType) {
            return `${state.model} (${state.errorType})`;
        }
        return state.model || this.endpointManager.getReceiveDisplayName();
    }

    /**
     * Get translation provider name for send direction
     * @returns {string}
     */
    getSendProvider() {
        const state = this.state.send;
        if (state.usedFallback && state.primaryErrorType) {
            return this._formatFallbackSuccess(state.model, state.primaryModel, state.primaryErrorType);
        }
        if (state.errorType) {
            return `${state.model} (${state.errorType})`;
        }
        return state.model || this.endpointManager.getSendDisplayName();
    }

    /**
     * Get translation state
     * @param {string} direction - 'receive' or 'send'
     * @returns {Object}
     */
    getState(direction = 'receive') {
        const config = direction === 'send'
            ? this.endpointManager.getSendConfig()
            : this.endpointManager.getReceiveConfig();

        const state = this.state[direction];
        const endpointInfo = direction === 'send'
            ? this.endpointManager.getSendEndpointInfo()
            : this.endpointManager.getReceiveEndpointInfo();

        return {
            direction,
            endpoint: config.endpoint,
            model: config.model || state.model,
            errorType: state.errorType,
            usedFallback: state.usedFallback,
            primaryModel: state.primaryModel,
            primaryErrorType: state.primaryErrorType,
            fallbackModel: state.fallbackModel,
            fallbackErrorType: state.fallbackErrorType,
            isGoogle: endpointInfo.isGoogle,
            displayName: direction === 'send'
                ? this.getSendProvider()
                : this.getReceiveProvider()
        };
    }

    /**
     * Run a lightweight live translation probe without using cache or mutating runtime state.
     * @param {Object} options
     * @returns {Promise<{success: boolean, endpoint: string, model: string, latencyMs: number, sourceText: string, translatedText: string, sourceLang: string, targetLang: string}>}
     */
    async testEndpoint({ endpointName, model = '', direction = 'receive', targetLang = '', control = null } = {}) {
        const normalizedDirection = ['send', 'fallback'].includes(direction) ? direction : 'receive';
        const normalizedName = typeof endpointName === 'string' ? endpointName.trim() : '';
        if (!normalizedName) throw new Error('Endpoint name is required');
        const isGoogle = normalizedName.toLowerCase() === 'google';
        let endpointInfo;
        if (isGoogle) {
            if (typeof model === 'string' && model.trim()) throw new Error('Builtin endpoint does not use models');
            endpointInfo = { endpoint: null, model: '', isGoogle: true };
        } else {
            const endpoint = this.endpointManager.getEndpoint(normalizedName);
            if (!endpoint) throw new Error(`Endpoint '${normalizedName}' not found`);
            const supportsModels = this.endpointManager.supportsModels(endpoint);
            const requestedModel = typeof model === 'string' ? model.trim() : '';
            if (!supportsModels) {
                if (requestedModel) throw new Error('Builtin endpoint does not use models');
                endpointInfo = { endpoint, model: '', isGoogle: false };
            } else {
                if (endpoint.builtin && requestedModel && !endpoint.models.includes(requestedModel)) {
                    throw new Error(`Model '${requestedModel}' not found`);
                }
                const resolvedModel = requestedModel || endpoint.models?.[0] || '';
                if (!resolvedModel) {
                    const error = new Error('Model not specified');
                    error.code = 'MODEL_REQUIRED';
                    throw error;
                }
                endpointInfo = { endpoint, model: resolvedModel, isGoogle: false };
            }
        }

        let normalizedTarget = normalizeLanguageCode(typeof targetLang === 'string' ? targetLang.trim() : '');
        if (!normalizedTarget || normalizedTarget === 'auto' || !AVAILABLE_LANGUAGES.includes(normalizedTarget)) {
            normalizedTarget = 'en';
        }
        const probe = normalizedTarget === 'en'
            ? { text: '你好', sourceLang: 'zh-Hans', targetLang: 'en' }
            : { text: 'Hello', sourceLang: 'en', targetLang: normalizedTarget };

        const start = Date.now();
        const result = await runWithTimeout(
            childControl => this._translateWithEndpointInfo(
                probe.text,
                probe.targetLang,
                probe.sourceLang,
                endpointInfo,
                {},
                normalizedDirection,
                childControl,
                this.thinkingConfig
            ),
            TRANSLATION_TEST_TIMEOUT_MS,
            control
        );
        const translatedText = typeof result?.text === 'string' ? result.text.trim() : '';
        if (!translatedText) throw new Error('Invalid translation response');
        return {
            success: true,
            endpoint: isGoogle ? 'google' : endpointInfo.endpoint.name,
            model: endpointInfo.model || '',
            latencyMs: Math.max(0, Date.now() - start),
            sourceText: probe.text,
            translatedText,
            sourceLang: probe.sourceLang,
            targetLang: probe.targetLang
        };
    }

    /**
     * Get cache statistics
     * @returns {Object}
     */
    getCacheStats() {
        return this.cacheManager.getStats();
    }
}

module.exports = { TranslationService, AVAILABLE_LANGUAGES, TRANSLATION_TEST_TIMEOUT_MS, getEngine, listBuiltinEngines, getProviderId };
