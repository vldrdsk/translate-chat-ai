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

// AI prompts get language names, not codes: small translation models misread
// codes like "ja" (Index-Translate answers in Serbian or Swedish for "auto -> ja").
const LANGUAGE_NAMES = {
  am: 'Amharic', ar: 'Arabic', az: 'Azerbaijani', be: 'Belarusian', bg: 'Bulgarian', bn: 'Bengali',
  ca: 'Catalan', cs: 'Czech', da: 'Danish', de: 'German', el: 'Greek', en: 'English', es: 'Spanish',
  et: 'Estonian', eu: 'Basque', fa: 'Persian', fi: 'Finnish', fr: 'French', gu: 'Gujarati', he: 'Hebrew',
  hi: 'Hindi', hr: 'Croatian', hu: 'Hungarian', hy: 'Armenian', is: 'Icelandic', it: 'Italian', ja: 'Japanese',
  ka: 'Georgian', kn: 'Kannada', ko: 'Korean', ku: 'Kurdish', lo: 'Lao', lt: 'Lithuanian', lv: 'Latvian',
  ml: 'Malayalam', mr: 'Marathi', ms: 'Malay', nl: 'Dutch', no: 'Norwegian', or: 'Odia', pa: 'Punjabi',
  pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian', sk: 'Slovak', sl: 'Slovenian', sq: 'Albanian',
  sr: 'Serbian', sv: 'Swedish', ta: 'Tamil', te: 'Telugu', th: 'Thai', tl: 'Tagalog', tr: 'Turkish',
  uk: 'Ukrainian', ur: 'Urdu', vi: 'Vietnamese', yo: 'Yoruba',
  'zh-Hans': 'Simplified Chinese', 'zh-Hant': 'Traditional Chinese'
};

function languageName(language) {
  const normalized = normalizeLanguageCode(language);
  return LANGUAGE_NAMES[normalized] || normalized;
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

module.exports = { languageName, normalizeLanguageCode, isChineseLanguageCode, toGoogleLanguageCode, toAppLanguageCode, normalizeTranslationOptions };
