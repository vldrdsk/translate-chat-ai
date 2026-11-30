'use strict';

const { normalizeLanguageCode } = require('./utils/language-codes');
const { DEFAULT_THINKING_CONFIG } = require('./core/reasoning/reasoning-controller');
const { clampContextMaxMessages } = require('./managers/context-manager');
const { DEFAULT_EXCEPTION_WORDS, normalizeExceptionList } = require('./utils/chat-filters');

const DefaultSettings = {
  enabled: true,
  sourceLang: 'auto',
  targetLang: 'ru',
  sendMode: true,
  // Outgoing messages are translated only when they start with sendPrefix (".text").
  sendPrefixOnly: true,
  sendPrefix: '.',
  sendLang: 'en',
  useCache: true,
  interfaceLanguage: 'ru',
  // Incoming messages consisting of one of these words/phrases are not translated.
  exceptionWords: DEFAULT_EXCEPTION_WORDS.slice(),

  endpoints: {

  },

  receive: {
    endpoint: 'google',
    model: ''
  },

  send: {
    endpoint: 'google',
    model: ''
  },

  fallback: {
    endpoint: 'google',
    model: ''
  },

  thinking: { ...DEFAULT_THINKING_CONFIG },

  cache: {
    maxSize: 20000,
    autoSaveInterval: 10,
    writeThreshold: 100,
    cleanupPercentage: 0.2
  },

  context: {
    receiveMaxMessages: 0,
    sendMaxMessages: 0,
    includeOriginal: true
  }
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeObject(defaultValue, currentValue) {
  return Object.assign(
    {},
    defaultValue,
    currentValue && typeof currentValue === 'object' ? currentValue : {}
  );
}

function isBeforeVersion(fromVersion, version) {
  const numericVersion = Number(fromVersion);
  return !Number.isFinite(numericVersion) || numericVersion < version;
}

module.exports = function MigrateSettings(fromVersion, toVersion, settings) {
  const migrated = Object.assign(clone(DefaultSettings), settings || {});

  migrated.receive = mergeObject(DefaultSettings.receive, settings?.receive);
  migrated.send = mergeObject(DefaultSettings.send, settings?.send);
  migrated.fallback = mergeObject(DefaultSettings.fallback, settings?.fallback);
  migrated.thinking = mergeObject(DefaultSettings.thinking, settings?.thinking);
  migrated.cache = mergeObject(DefaultSettings.cache, settings?.cache);
  migrated.context = mergeObject(DefaultSettings.context, settings?.context);

  if (isBeforeVersion(fromVersion, 2)) {
    if (settings?.context?.maxMessages !== undefined) {
      if (settings.context.receiveMaxMessages === undefined) {
        migrated.context.receiveMaxMessages = settings.context.maxMessages;
      }
      if (settings.context.sendMaxMessages === undefined) {
        migrated.context.sendMaxMessages = settings.context.maxMessages;
      }
    }
  }
  if (settings?.context?.enabled === false) {
    migrated.context.receiveMaxMessages = 0;
    migrated.context.sendMaxMessages = 0;
  }
  if (typeof settings?.useCache !== 'boolean' && typeof settings?.cache?.enabled === 'boolean') {
    migrated.useCache = settings.cache.enabled;
  }
  delete migrated.receiveChannel;
  delete migrated.context.maxMessages;
  delete migrated.context.enabled;
  delete migrated.cache.enabled;
  for (const direction of ['receive', 'send']) {
    const field = `${direction}MaxMessages`;
    const savedField = `${direction}SavedMaxMessages`;
    migrated.context[field] = clampContextMaxMessages(migrated.context[field]);
    const saved = migrated.context[savedField];
    const savedCount = typeof saved === 'string' && saved.trim() ? Number(saved) : saved;
    if (Number.isInteger(savedCount) && (savedCount === -1 || savedCount >= 0)) {
      migrated.context[savedField] = clampContextMaxMessages(savedCount);
    }
  }
  if (typeof migrated.context.includeOriginal !== 'boolean') {
    migrated.context.includeOriginal = DefaultSettings.context.includeOriginal;
  }

  migrated.exceptionWords = Array.isArray(settings?.exceptionWords)
    ? normalizeExceptionList(settings.exceptionWords)
    : DEFAULT_EXCEPTION_WORDS.slice();

  for (const key of ['sourceLang', 'targetLang', 'sendLang', 'interfaceLanguage']) {
    migrated[key] = normalizeLanguageCode(migrated[key]);
  }

  return migrated;
};
