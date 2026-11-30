'use strict';

const fs = require('fs');
const { EventEmitter } = require('events');
const { AVAILABLE_LANGUAGES } = require('./core/translation-service');
const { SUPPORTED_INTERFACE_LANGUAGES, baseMessages } = require('./managers/i18n-manager');
const { normalizeLanguageCode } = require('./utils/language-codes');
const { handleTranslationError } = require('./utils/error-handler');
const { getThinkingCapability, DEFAULT_THINKING_MODE } = require('./core/reasoning/reasoning-controller');
const { CONTEXT_MAX_MESSAGES_LIMIT } = require('./managers/context-manager');
const { normalizeExceptionWord, normalizeExceptionList, DEFAULT_EXCEPTION_WORDS } = require('./utils/chat-filters');

const DONATION_ADDRESS = '0x2548cf7cE5d6336D7160C336Ed3F5b2247aE25e6';
const DIRECTIONS = ['receive', 'send', 'fallback'];
const TRADITIONAL_PROVIDERS = new Set(['google', 'microsoft', 'alibaba', 'yandex', 'lara', 'doubao-web', 'deepl']);
const READ_ACTIONS = new Set(['models:fetch', 'cache:search', 'endpoint:test', 'context:history']);
const booleanSetting = (defaultValue = true) => ({ type: 'boolean', default: defaultValue });
const languageSetting = (defaultValue, allowAuto = true) => ({
  type: 'language', default: defaultValue,
  validate: value => AVAILABLE_LANGUAGES.includes(value) && (allowAuto || value !== 'auto'),
  error: value => value === 'auto' && !allowAuto ? 'targetLanguageAuto' : 'invalidLanguage'
});
const SETTINGS_SCHEMA = {
  enabled: booleanSetting(),
  sendMode: booleanSetting(),
  sendPrefixOnly: booleanSetting(),
  sourceLang: languageSetting('auto'),
  targetLang: languageSetting('ru', false),
  sendLang: languageSetting('en'),
  interfaceLanguage: { type: 'language', default: 'ru', validate: value => SUPPORTED_INTERFACE_LANGUAGES.includes(value), error: () => 'invalidLanguage' },
  useCache: booleanSetting(),
  cacheMaxSize: { path: 'cache.maxSize', type: 'number', default: 20000, validate: value => Number.isSafeInteger(value) && value > 0, error: () => 'positiveInteger' },
  cacheInterval: { path: 'cache.autoSaveInterval', type: 'number', default: 10, validate: value => value >= 0, error: () => 'nonNegativeNumber', normalize: value => Math.min(value, 1440) },
  cacheWriteThreshold: { path: 'cache.writeThreshold', type: 'number', default: 100, validate: value => value > 0, error: () => 'positiveNumber' },
  cacheCleanupPercentage: { path: 'cache.cleanupPercentage', type: 'number', default: 0.2, validate: value => value > 0 && value <= 1, error: () => 'percentageRange' }
};
for (const direction of DIRECTIONS) {
  const title = direction[0].toUpperCase() + direction.slice(1);
  SETTINGS_SCHEMA[`thinking${title}Mode`] = { path: `thinking.${direction}Mode`, type: 'thinking', default: DEFAULT_THINKING_MODE, error: () => 'thinkingModeInvalid' };
  if (direction !== 'fallback') {
    SETTINGS_SCHEMA[`context${title}MaxMessages`] = { path: `context.${direction}MaxMessages`, type: 'context', default: 0, validate: value => Number.isInteger(value) && value >= 0 && value <= CONTEXT_MAX_MESSAGES_LIMIT, error: () => 'contextSizeRange' };
  }
}
SETTINGS_SCHEMA.contextIncludeOriginal = { path: 'context.includeOriginal', type: 'boolean', default: true };

const stringList = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
function maskApiKey(key) {
  if (typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 3)}••••••••${trimmed.slice(-4)}`;
}

function endpointThinkingCapability(endpoint, model, mode) {
  const capability = getThinkingCapability({ endpoint, model: endpoint?.providerId === 'deepl' ? '' : model, mode });
  if (endpoint?.providerId === 'deepl') capability.note = 'thinkingInterfaceUnsupportedNote';
  return capability;
}

class SettingsService extends EventEmitter {
  constructor(mod, translator) {
    super();
    this.mod = mod;
    this.translator = translator;
    this.i18n = translator.getI18n();
    this.endpointManager = translator.getEndpointManager();
    this._changes = Promise.resolve();
    this.disposed = false;
  }

  getState() {
    const settings = Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, schema]) => [key, this._getSetting(key, schema)]));
    const endpoints = [{ name: 'google', displayName: this._text('googleTranslate'), url: '', builtin: true, providerId: 'google', translationType: 'traditional', supportsContext: false, supportsModels: false, models: [], remoteModels: [], hasKey: false, maskedKey: '' }];
    for (const endpoint of this.endpointManager.listEndpoints()) {
      const providerId = this.endpointManager.getProviderId(endpoint);
      endpoints.push({
        name: endpoint.name,
        displayName: this.endpointManager.getEndpointDisplayName(endpoint, this._text.bind(this)),
        url: endpoint.url || '', builtin: endpoint.builtin === true,
        providerId,
        ...(endpoint.builtin === true ? {} : { type: providerId === 'deepl' ? 'deepl' : 'ai' }),
        translationType: TRADITIONAL_PROVIDERS.has(providerId) ? 'traditional' : 'ai',
        supportsContext: this.endpointManager.supportsContext(endpoint),
        supportsModels: this.endpointManager.supportsModels(endpoint),
        models: stringList(endpoint.models).slice(), remoteModels: stringList(endpoint.remoteModels).slice(),
        hasKey: typeof endpoint.key === 'string' && !!endpoint.key,
        maskedKey: endpoint.builtin === true ? '' : maskApiKey(endpoint.key)
      });
    }
    const directions = {};
    for (const direction of DIRECTIONS) {
      const title = direction[0].toUpperCase() + direction.slice(1);
      const config = this.translator[`get${title}Config`]();
      const endpointName = this.endpointManager.getEndpoint(config.endpoint)?.name || config.endpoint;
      const endpoint = endpoints.find(item => item.name === endpointName);
      const runtime = direction === 'fallback' ? {} : this.translator.translationService?.getState(direction) || {};
      directions[direction] = {
        endpoint: endpointName, model: config.model || '',
        displayName: endpoint ? (config.model ? `${endpoint.displayName}: ${config.model}` : endpoint.displayName) : config.endpoint,
        valid: !!endpoint, builtin: endpoint?.builtin || false,
        supportsModels: endpoint?.supportsModels || false, isGoogle: config.endpoint === 'google',
        thinkingControl: endpointThinkingCapability(endpoint, config.model || '', settings[`thinking${title}Mode`])
      };
      for (const key of ['errorType', 'usedFallback', 'primaryModel', 'primaryErrorType', 'fallbackModel', 'fallbackErrorType']) {
        if (typeof runtime[key] === 'string' || typeof runtime[key] === 'boolean') directions[direction][key] = runtime[key];
      }
    }
    const contextRevision = typeof this.translator.getContextRevision === 'function'
      ? this.translator.getContextRevision()
      : (typeof this.translator.contextManager?.getRevision === 'function' ? this.translator.contextManager.getRevision() : 0);
    return {
      settings, language: this.translator.getInterfaceLanguage(),
      strings: { ...(this.i18n.getMessages ? this.i18n.getMessages() : baseMessages) },
      languages: AVAILABLE_LANGUAGES.slice(), interfaceLanguages: SUPPORTED_INTERFACE_LANGUAGES.slice(),
      directions, endpoints, cache: { ...this.translator.getCacheStats() },
      context: { ...this.translator.getContextStats(), revision: contextRevision, savedMaxMessages: this.endpointManager.getContextSavedMaxMessages() },
      apiLog: this.translator.translationService?.apiLogEnabled === true, donationAddress: DONATION_ADDRESS,
      exceptionWords: this._exceptionWords()
    };
  }

  execute(action, payload = {}) {
    const run = async () => {
      try {
        if (this.disposed) this._invalid('uiRequestFailed');
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) this._invalid('valueError', payload);
        const result = await this._execute(action, payload);
        if (result.success && action !== 'cache:search' && action !== 'endpoint:test' && action !== 'context:history') this._notifyChange();
        return result;
      } catch (error) {
        const message = error.settingsError ? error.message : action === 'models:fetch'
          ? this._text('endpointModelsFetchFailed', payload?.name || '', error.message || this._text('unknownError'))
          : this._text('saveFailed', error.message || this._text('unknownError'));
        return { success: false, message };
      }
    };
    if (READ_ACTIONS.has(action)) return run();
    const result = this._changes.then(run, run);
    this._changes = result.then(() => undefined, () => undefined);
    return result;
  }

  async _execute(action, payload) {
    switch (action) {
      case 'settings:set': return this._setSetting(payload.key, payload.value);
      case 'endpoint:add': {
        for (const [key, message] of [['name', 'endpointNameRequired'], ['url', 'endpointUrlRequired'], ['key', 'endpointKeyRequired']]) {
          if (typeof payload[key] !== 'string' || !payload[key].trim()) this._invalid(message);
        }
        const type = payload.type === undefined ? 'ai' : payload.type;
        if (!['ai', 'deepl'].includes(type)) this._invalid('endpointTypeInvalid');
        return this._endpointMutation(() => this.translator.addEndpoint(payload.name, payload.url, payload.key, type), payload);
      }
      case 'endpoint:update': {
        const name = this._endpointName(payload.name);
        if (payload.type !== undefined) this._invalid('endpointTypeInvalid');
        const updates = {};
        if (payload.url !== undefined) {
          if (typeof payload.url !== 'string' || !payload.url.trim()) this._invalid('endpointUrlRequired');
          updates.url = payload.url;
        }
        if (payload.key !== undefined) {
          if (typeof payload.key !== 'string' || !payload.key.trim()) this._invalid('endpointKeyRequired');
          updates.key = payload.key;
        }
        if (updates.url === undefined && updates.key === undefined) this._invalid('endpointKeyRequired');
        return this._endpointMutation(() => this.translator.updateEndpoint(name, updates), { ...payload, name });
      }
      case 'endpoint:delete': {
        const name = this._endpointName(payload.name);
        return this._endpointMutation(() => this.translator.removeEndpoint(name), { ...payload, name });
      }
      case 'endpoint:select': {
        const direction = typeof payload.direction === 'string' ? payload.direction.trim().toLowerCase() : '';
        if (!DIRECTIONS.includes(direction)) this._invalid('valueError', payload.direction);
        const name = this._endpointName(payload.name);
        if (payload.model !== undefined && typeof payload.model !== 'string') this._invalid('modelNameRequired');
        const title = direction[0].toUpperCase() + direction.slice(1);
        return this._endpointMutation(() => this.translator[`set${title}Endpoint`](name, payload.model || ''), { ...payload, name });
      }
      case 'endpoint:test':
        return this._testEndpoint(payload);
      case 'models:fetch': {
        const name = this._endpointName(payload.name);
        const endpoint = this.endpointManager.getEndpoint(name);
        const result = await this.translator.fetchEndpointModels(name);
        if (this.endpointManager.getEndpoint(name) !== endpoint) this._invalid('endpointNotFound', name);
        return this._endpointResult(result, { ...payload, name });
      }
      case 'models:set':
      case 'models:add':
      case 'models:delete': {
        const name = this._endpointName(payload.name);
        if (action === 'models:set') {
          if (!(typeof payload.models === 'string' || (Array.isArray(payload.models) && payload.models.every(model => typeof model === 'string')))) this._invalid('valueError', payload.models);
          return this._endpointMutation(() => this.translator.setEndpointModels(name, payload.models), { ...payload, name });
        }
        if (typeof payload.model !== 'string' || !payload.model.trim()) this._invalid('modelNameRequired');
        const method = action === 'models:add' ? 'addEndpointModel' : 'removeEndpointModel';
        return this._endpointMutation(() => this.translator[method](name, payload.model), { ...payload, name });
      }
      case 'cache:save':
        await this._saveCache();
        return { success: true, message: this._text('cacheSaved') };
      case 'cache:search': {
        if (typeof payload.keyword !== 'string' || !payload.keyword.trim()) this._invalid('validKeyword');
        const limit = payload.limit === undefined ? 50 : Number(payload.limit);
        if (!Number.isSafeInteger(limit) || limit <= 0) this._invalid('positiveInteger');
        return { success: true, data: this.translator.searchCache(payload.keyword, limit) };
      }
      case 'cache:delete': {
        if (!['from', 'to', 'keyword'].includes(payload.type)) this._invalid('valueError', payload.type);
        if (typeof payload.value !== 'string' || !payload.value.trim()) this._invalid('validKeyword');
        const value = payload.type === 'keyword' ? payload.value : normalizeLanguageCode(payload.value);
        if (payload.type !== 'keyword' && !AVAILABLE_LANGUAGES.includes(value)) this._invalid('invalidLanguage', value);
        const method = { from: 'removeCacheByLang', to: 'removeCacheByTargetLang', keyword: 'removeCacheByKeyword' }[payload.type];
        const count = this.translator[method](value);
        try {
          await this._saveCache();
        } catch (error) {
          if (count) this._notifyChange();
          throw error;
        }
        return { success: true, message: this._text('uiApplied'), data: { count } };
      }
      case 'context:history': {
        const channel = payload.channel === undefined ? '__all__' : (typeof payload.channel === 'string' ? payload.channel : null);
        if (channel === null) this._invalid('valueError', payload.channel);
        const page = payload.page === undefined ? 1 : Number(payload.page);
        if (!Number.isSafeInteger(page) || page < 1) this._invalid('positiveInteger');
        const pageSize = payload.pageSize === undefined ? 20 : Number(payload.pageSize);
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) this._invalid('valueError', payload.pageSize);
        const data = typeof this.translator.getContextHistory === 'function'
          ? this.translator.getContextHistory({ channel, page, pageSize })
          : (typeof this.translator.contextManager?.queryHistory === 'function'
            ? this.translator.contextManager.queryHistory({ channel, page, pageSize })
            : { channels: [], channel: '__all__', page: 1, pageSize, total: 0, totalPages: 1, revision: 0, items: [] });
        return { success: true, data };
      }
      case 'context:clear': {
        const channel = payload.channel === undefined ? '__all__' : (typeof payload.channel === 'string' ? payload.channel : null);
        if (channel === null) this._invalid('valueError', payload.channel);
        if (typeof this.translator.clearContext === 'function') {
          this.translator.clearContext(channel);
        } else if (channel && channel !== '__all__' && typeof this.translator.contextManager?.clearChannel === 'function') {
          this.translator.contextManager.clearChannel(channel);
        } else if (typeof this.translator.contextManager?.clearAll === 'function') {
          this.translator.contextManager.clearAll();
        }
        return { success: true, message: this._text('uiContextCleared'), data: { channel: channel || '__all__' } };
      }
      case 'exceptions:add': return this._addExceptionWords(payload.text);
      case 'exceptions:delete': return this._deleteExceptionWords(payload.text);
      case 'exceptions:reset': {
        await this._saveExceptionWords(DEFAULT_EXCEPTION_WORDS.slice());
        return { success: true, message: this._text('exceptionResetDone', DEFAULT_EXCEPTION_WORDS.length), data: { count: DEFAULT_EXCEPTION_WORDS.length } };
      }
      case 'apilog:toggle': {
        const apiLog = this.translator.toggleApiLog();
        return { success: true, message: this._text(apiLog ? 'uiApiLogOn' : 'uiApiLogOff'), data: { apiLog } };
      }
      default: this._invalid('uiUnknownAction');
    }
  }

  _exceptionWords() {
    const words = this.mod.settings.exceptionWords;
    return Array.isArray(words) ? words.slice() : DEFAULT_EXCEPTION_WORDS.slice();
  }

  // "ty, thx,  brb" -> [{ raw: 'ty', key: 'ty' }, ...]; several entries are separated by commas.
  _parseExceptionInput(text) {
    if (typeof text !== 'string' || !text.trim()) this._invalid('exceptionEmpty');
    return text.split(',').map(raw => raw.trim()).filter(Boolean).map(raw => ({ raw, key: normalizeExceptionWord(raw) }));
  }

  async _saveExceptionWords(words) {
    const previous = this.mod.settings.exceptionWords;
    // Always a new array: chat filters cache their lookup set per array.
    this.mod.settings.exceptionWords = normalizeExceptionList(words);
    try {
      if (await this.mod.saveSettings() === false) this._invalid('saveFailed', this._text('unknownError'));
    } catch (error) {
      this.mod.settings.exceptionWords = previous;
      throw error;
    }
  }

  async _addExceptionWords(text) {
    const items = this._parseExceptionInput(text);
    const current = this._exceptionWords();
    const known = new Set(current);
    const added = [], existed = [], invalid = [];
    for (const { raw, key } of items) {
      if (!key) invalid.push(raw);
      else if (known.has(key)) existed.push(key);
      else { known.add(key); added.push(key); }
    }
    if (!added.length && !existed.length) this._invalid('exceptionNoLetters', invalid.join(', ') || text);
    if (added.length) await this._saveExceptionWords([...current, ...added]);
    const parts = [];
    if (added.length) parts.push(this._text('exceptionAdded', added.join(', ')));
    if (existed.length) parts.push(this._text('exceptionExisted', existed.join(', ')));
    if (invalid.length) parts.push(this._text('exceptionNoLetters', invalid.join(', ')));
    return { success: true, message: parts.join(' '), data: { added, existed, invalid, count: known.size } };
  }

  async _deleteExceptionWords(text) {
    const items = this._parseExceptionInput(text);
    const current = this._exceptionWords();
    const remove = new Set(items.map(item => item.key).filter(Boolean));
    const removed = current.filter(word => remove.has(word));
    const notFound = items.filter(item => !item.key || !current.includes(item.key)).map(item => item.raw);
    if (!removed.length) this._invalid('exceptionNotFound', notFound.join(', ') || text);
    await this._saveExceptionWords(current.filter(word => !remove.has(word)));
    const parts = [this._text('exceptionRemoved', removed.join(', '))];
    if (notFound.length) parts.push(this._text('exceptionNotFound', notFound.join(', ')));
    return { success: true, message: parts.join(' '), data: { removed, notFound, count: current.length - removed.length } };
  }

  async _testEndpoint(payload) {
    const direction = payload.direction === undefined ? 'receive'
      : (typeof payload.direction === 'string' ? payload.direction.trim().toLowerCase() : '');
    if (!DIRECTIONS.includes(direction)) this._invalid('valueError', payload.direction);
    const name = this._endpointName(payload.name);
    if (payload.model !== undefined && typeof payload.model !== 'string') this._invalid('modelNameRequired');
    const endpoint = name === 'google' ? null : this.endpointManager.getEndpoint(name);
    const supportsModels = name !== 'google' && this.endpointManager.supportsModels(endpoint);
    const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : '';
    let resolvedModel = '';
    if (!supportsModels) {
      if (requestedModel) this._invalid('builtinEndpointNoModels');
    } else {
      const title = direction[0].toUpperCase() + direction.slice(1);
      const active = typeof this.translator[`get${title}Config`] === 'function' ? this.translator[`get${title}Config`]() : null;
      resolvedModel = requestedModel || (active?.endpoint === name ? active.model : '') || endpoint.models?.[0] || '';
      if (!resolvedModel) this._invalid('endpointTestNoModel');
      if (endpoint.builtin && !endpoint.models.includes(resolvedModel)) this._invalid('modelNotFound');
    }

    let targetLang = '';
    if (payload.targetLang !== undefined) {
      if (typeof payload.targetLang !== 'string' || !payload.targetLang.trim()) this._invalid('invalidLanguage', payload.targetLang);
      targetLang = normalizeLanguageCode(payload.targetLang.trim());
      if (targetLang === 'auto') this._invalid('targetLanguageAuto');
      if (!AVAILABLE_LANGUAGES.includes(targetLang)) this._invalid('invalidLanguage', payload.targetLang);
    } else {
      const configured = direction === 'send'
        ? this._getSetting('sendLang', SETTINGS_SCHEMA.sendLang)
        : this._getSetting('targetLang', SETTINGS_SCHEMA.targetLang);
      targetLang = configured && configured !== 'auto'
        ? configured
        : (this._getSetting('targetLang', SETTINGS_SCHEMA.targetLang) || 'en');
    }

    const displayName = name === 'google'
      ? this._text('googleTranslate')
      : this.endpointManager.getEndpointDisplayName(endpoint, this._text.bind(this));
    const targetLabel = resolvedModel ? `${displayName} (${resolvedModel})` : displayName;
    if (typeof this.translator.testEndpoint !== 'function') this._invalid('uiUnknownAction');

    const endpointKey = endpoint?.key;
    const startedAt = Date.now();
    try {
      const result = await this.translator.testEndpoint({
        endpointName: name,
        model: resolvedModel,
        direction,
        targetLang
      });
      const latencyMs = Number.isFinite(result?.latencyMs) ? result.latencyMs : Math.max(0, Date.now() - startedAt);
      const model = result?.model ?? resolvedModel;
      return {
        success: true,
        message: this._text('endpointTestSuccess', targetLabel, latencyMs),
        data: {
          name,
          model,
          latencyMs,
          sourceText: result?.sourceText || '',
          translatedText: result?.translatedText || '',
          sourceLang: result?.sourceLang || '',
          targetLang: result?.targetLang || targetLang
        }
      };
    } catch (error) {
      if (error.settingsError) throw error;
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const handled = handleTranslationError(error, targetLabel, this._text.bind(this));
      let detail = handled.type || this._text('unknownError');
      const apiDetail = error?.responseBody?.error?.message || error?.responseBody?.message;
      const rawDetail = typeof apiDetail === 'string' && apiDetail.trim()
        ? apiDetail.trim()
        : (detail === this._text('unknownError') && typeof error?.message === 'string' ? error.message.trim() : '');
      if (rawDetail) {
        let sanitized = rawDetail.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
        if (endpointKey) sanitized = sanitized.split(endpointKey).join('***');
        sanitized = sanitized.slice(0, 140);
        if (sanitized && sanitized !== detail) {
          detail = detail === this._text('unknownError') ? sanitized : `${detail}: ${sanitized}`;
        }
      }
      return {
        success: false,
        message: this._text('endpointTestFailed', targetLabel, detail),
        data: { name, model: resolvedModel, errorType: detail, latencyMs }
      };
    }
  }

  async _setSetting(key, input) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, key)) this._invalid('invalidKey', key);
    const schema = SETTINGS_SCHEMA[key];
    const value = this._parseSetting(input, schema);
    if (schema.validate && !schema.validate(value)) this._invalid(schema.error(value), input);
    if (schema.type === 'thinking') {
      const direction = schema.path.split('.')[1].replace(/Mode$/, '');
      const title = direction[0].toUpperCase() + direction.slice(1);
      const config = this.translator[`get${title}Config`]();
      const selected = this.endpointManager.getEndpoint(config.endpoint);
      const endpoint = selected && { url: selected.url, builtin: selected.builtin === true, providerId: this.endpointManager.getProviderId(selected) };
      const capability = endpointThinkingCapability(endpoint, config.model || '', value);
      if (value !== DEFAULT_THINKING_MODE && !capability.options.includes(value)) this._invalid(schema.error(), input);
    }
    const effectiveValue = schema.normalize ? schema.normalize(value) : value;
    const contextDirection = schema.type === 'context' ? (key === 'contextSendMaxMessages' ? 'send' : 'receive') : null;
    const contextEndpoint = contextDirection ? this.endpointManager[`${contextDirection}Config`].endpoint : null;
    const supportsContext = contextDirection && this.endpointManager.supportsContext(contextEndpoint);
    if (contextDirection && effectiveValue !== 0 && !supportsContext) {
      this._invalid('uiContextUnsupported', this.endpointManager.getEndpointDisplayName(contextEndpoint, this._text.bind(this)));
    }
    if (key === 'interfaceLanguage') {
      if (!await this.translator.setInterfaceLanguage(effectiveValue)) this._invalid('interfaceLanguageChangeFailed');
      if (!this.disposed) this.translator.chatHooks.onSettingsChanged();
      return { success: true, message: this._text('uiApplied'), data: { key, value: effectiveValue } };
    }
    const rootKey = (schema.path || key).split('.')[0];
    const snapshot = this._snapshotSettings([rootKey, ...(key === 'sendLang' ? ['sendMode'] : [])]);
    const previousValue = this._getSetting(key, schema);
    let runtimeStarted = false;
    try {
      this._writeSetting(key, schema, effectiveValue);
      if (contextDirection) {
        const savedField = `${contextDirection}SavedMaxMessages`;
        if (supportsContext) delete this.mod.settings.context[savedField];
        else this.mod.settings.context[savedField] = 0;
      }
      if (key === 'sendLang') this.mod.settings.sendMode = true;
      if (await this.mod.saveSettings() === false) this._invalid('saveFailed', this._text('unknownError'));
      if (!this.disposed) {
        runtimeStarted = true;
        await this._applyRuntime(key, schema, effectiveValue);
      }
      if (!this.disposed) this.translator.chatHooks.onSettingsChanged();
    } catch (error) {
      this._restoreSettings(snapshot);
      if (runtimeStarted && !this.disposed) {
        try { await this._applyRuntime(key, schema, previousValue); } catch (_) { /* Keep the original save error. */ }
      }
      this._restoreSettings(snapshot);
      throw error;
    }
    return { success: true, message: this._text('uiApplied'), data: { key, value: effectiveValue } };
  }

  _parseSetting(input, schema) {
    if (schema.type === 'boolean') {
      if (typeof input === 'boolean') return input;
      if (input === 1 || input === '1' || input === 'true' || input === 'on') return true;
      if (input === 0 || input === '0' || input === 'false' || input === 'off') return false;
      this._invalid('valueError', input);
    }
    if (schema.type === 'language') return normalizeLanguageCode(input);
    if (schema.type === 'thinking') return typeof input === 'string' ? input.trim().toLowerCase() : input;
    if (schema.type === 'context' && typeof input === 'string') {
      const text = input.trim().toLowerCase();
      if (['off', 'false', 'disabled', 'disable', 'none', '关闭', '關閉'].includes(text)) return 0;
      if (['unlimited', 'infinite', 'infinity', 'all', '无限', '不限'].includes(text)) return CONTEXT_MAX_MESSAGES_LIMIT;
    }
    if ((typeof input !== 'number' && typeof input !== 'string') || (typeof input === 'string' && !input.trim())) this._invalid(schema.error(), input);
    const value = Number(input);
    if (!Number.isFinite(value)) this._invalid(schema.error(), input);
    return schema.type === 'context' && value === -1 ? CONTEXT_MAX_MESSAGES_LIMIT : value;
  }

  async _applyRuntime(key, schema, value) {
    if (key === 'useCache') return this.translator.setCacheEnabled(value);
    if (!schema.path) return;
    const [group, field] = schema.path.split('.');
    if (group === 'cache') await this.translator.updateCacheConfig({ [field]: value });
    else if (group === 'context') this.translator.updateContextConfig({ [field]: value });
    else if (group === 'thinking') this.translator.updateThinkingConfig({ [field]: value });
  }

  _getSetting(key, schema) {
    let value = this.mod.settings;
    for (const part of (schema.path || key).split('.')) value = value?.[part];
    return value === undefined ? schema.default : value;
  }

  _writeSetting(key, schema, value) {
    const parts = (schema.path || key).split('.');
    let target = this.mod.settings;
    for (const part of parts.slice(0, -1)) {
      if (!target[part] || typeof target[part] !== 'object' || Array.isArray(target[part])) target[part] = {};
      target = target[part];
    }
    target[parts[parts.length - 1]] = value;
  }

  _snapshotSettings(keys) {
    return keys.map(key => ({ key, exists: Object.prototype.hasOwnProperty.call(this.mod.settings, key), value: this.mod.settings[key], copy: this.mod.settings[key] && typeof this.mod.settings[key] === 'object' ? { ...this.mod.settings[key] } : null }));
  }

  _restoreSettings(snapshot) {
    for (const { key, exists, value, copy } of snapshot) {
      if (!exists) delete this.mod.settings[key];
      else {
        if (copy) {
          for (const field of Object.keys(value)) delete value[field];
          Object.assign(value, copy);
        }
        this.mod.settings[key] = value;
      }
    }
  }

  async _endpointMutation(operation, payload) {
    const manager = this.endpointManager;
    const snapshot = this._snapshotSettings(['endpoints', ...DIRECTIONS, 'context']);
    const runtimeContext = this.translator.getContextStats();
    const endpoints = new Map(manager.endpoints);
    const entries = Array.from(endpoints.values()).filter(endpoint => !endpoint.builtin).map(endpoint => ({ endpoint, copy: { ...endpoint } }));
    const configs = DIRECTIONS.map(direction => [direction, manager[`${direction}Config`]]);
    try {
      return this._endpointResult(await operation(), payload);
    } catch (error) {
      manager.endpoints.clear();
      for (const [name, endpoint] of endpoints) manager.endpoints.set(name, endpoint);
      for (const { endpoint, copy } of entries) Object.assign(endpoint, copy);
      for (const [direction, config] of configs) manager[`${direction}Config`] = config;
      this._restoreSettings(snapshot);
      const currentContext = this.translator.getContextStats();
      if (currentContext.receiveMaxMessages !== runtimeContext.receiveMaxMessages || currentContext.sendMaxMessages !== runtimeContext.sendMaxMessages) {
        try {
          this.translator.updateContextConfig({ receiveMaxMessages: runtimeContext.receiveMaxMessages, sendMaxMessages: runtimeContext.sendMaxMessages });
        } catch (_) { /* Preserve the operation's original error. */ }
        this._restoreSettings(snapshot);
      }
      throw error;
    }
  }

  _endpointName(input) {
    if (typeof input !== 'string' || !input.trim()) this._invalid('endpointNameRequired');
    if (input.trim().toLowerCase() === 'google') return 'google';
    const endpoint = this.endpointManager.getEndpoint(input);
    if (!endpoint) this._invalid('endpointNotFound', input);
    return endpoint.name;
  }

  _endpointResult(result, payload) {
    const name = result.name || result.endpoint || payload.name || '';
    const detail = result.model || payload.model || (Array.isArray(result.models) ? result.models.join(', ') : '');
    const key = result.message || (result.success ? 'uiApplied' : 'unknownError');
    const args = key === 'endpointModelsFetched' ? [name, result.count] : [name, detail];
    const data = {};
    for (const field of ['name', 'endpoint', 'model', 'count']) if (result[field] !== undefined) data[field] = result[field];
    if (Array.isArray(result.models)) data.models = stringList(result.models).slice();
    return { success: result.success === true, message: this._text(key, ...args), data };
  }

  async _saveCache() {
    if (await this.translator.saveCache() === false) this._invalid('saveFailed', this._text('unknownError'));
  }

  _text(key, ...args) { return this.i18n.t(key, ...args); }

  _invalid(key, ...args) {
    const error = new Error(this._text(key, ...args));
    error.settingsError = true;
    throw error;
  }

  _notifyChange() {
    if (this.disposed) return;
    try { this.emit('change'); } catch (error) { this.mod.error('Settings state update failed:', error); }
  }

  destructor() {
    this.disposed = true;
    this.removeAllListeners();
  }
}

const serializeSettings = owner => JSON.stringify(
  { version: owner.settingsVersion, data: owner.settings },
  (_key, value) => typeof value === 'bigint' ? `BIGINT:${value}` : value,
  4
);

// Toolbox's saver logs write errors and returns void. Replace only this plugin
// interface's method so every manager can observe a failed settings write.
function installSettingsPersistence(mod) {
  const descriptor = Object.getOwnPropertyDescriptor(mod, 'saveSettings');
  const originalSave = mod.saveSettings;
  let initializing = true;

  const saveSettings = function (...args) {
    const owner = mod.parent;
    if (!owner) return originalSave.apply(mod, args);
    if (owner.settingsVersion === null) return;

    try {
      fs.writeFileSync(owner.settingsFile, serializeSettings(owner));
      return true;
    } catch (error) {
      if (!initializing) throw error;
      mod.error('Failed to save settings during initialization:', error);
      return false;
    }
  };

  Object.defineProperty(mod, 'saveSettings', {
    configurable: descriptor ? descriptor.configurable : true,
    enumerable: descriptor ? descriptor.enumerable : false,
    writable: true,
    value: saveSettings
  });

  return {
    finishInitialization() { initializing = false; },
    restore() {
      if (mod.saveSettings !== saveSettings) return;
      if (descriptor) Object.defineProperty(mod, 'saveSettings', descriptor);
      else delete mod.saveSettings;
    }
  };
}

module.exports = { SettingsService, SETTINGS_SCHEMA, DONATION_ADDRESS, installSettingsPersistence };
