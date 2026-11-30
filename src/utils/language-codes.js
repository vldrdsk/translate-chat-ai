'use strict';

function normalizeLanguageCode(language) {
  if (language === 'zh') return 'zh-Hans';
  if (language === 'zh-TW') return 'zh-Hant';
  return language;
}

function isChineseLanguageCode(language) {
  const normalized = normalizeLanguageCode(language);
  return normalized === 'zh-Hans' || normalized === 'zh-Hant';
}

function toGoogleLanguageCode(language) {
  const normalized = normalizeLanguageCode(language);
  if (normalized === 'zh-Hans') return 'zh';
  if (normalized === 'zh-Hant') return 'zh-TW';
  return normalized;
}

// Provider language codes (Google: iw, zh-CN, zh-TW) -> codes used in settings.
function toAppLanguageCode(language) {
  const code = String(language);
  if (code === 'iw') return 'he';
  if (code === 'zh-CN' || code === 'zh') return 'zh-Hans';
  if (code === 'zh-TW') return 'zh-Hant';
  return normalizeLanguageCode(code);
}

function normalizeTranslationOptions(options) {
  const { text, sourceLang = 'auto', targetLang } = options;
  if (typeof text !== 'string') throw new TypeError('Translation text must be a string');
  if (typeof sourceLang !== 'string' || !sourceLang || typeof targetLang !== 'string' || !targetLang) {
    throw new Error('Translation language not specified');
  }
  return {
    text,
    sourceLang: normalizeLanguageCode(sourceLang),
    targetLang: normalizeLanguageCode(targetLang)
  };
}

module.exports = { normalizeLanguageCode, isChineseLanguageCode, toGoogleLanguageCode, toAppLanguageCode, normalizeTranslationOptions };
