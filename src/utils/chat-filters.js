'use strict';

/**
 * chat-filters.js
 *
 * Cheap local checks that run before any translation request:
 * - junk messages (one letter, "ty", "xd", ...) are not translated;
 * - a message already written in the target language's script is not translated
 *   (generalised version of the old "skip Cyrillic when target is ru" rule);
 * - outgoing trigger prefix (".text" -> translate "text").
 */

const { EXCEPTION_WORDS } = require('./exception-words');

// Scripts used by the languages in AVAILABLE_LANGUAGES. Latin-script languages are not listed:
// for them the script tells nothing, and the language detector / provider answer decide.
const SCRIPTS = {
  cyrillic: /\p{Script=Cyrillic}/u,
  greek: /\p{Script=Greek}/u,
  armenian: /\p{Script=Armenian}/u,
  georgian: /\p{Script=Georgian}/u,
  hebrew: /\p{Script=Hebrew}/u,
  arabic: /\p{Script=Arabic}/u,
  devanagari: /\p{Script=Devanagari}/u,
  bengali: /\p{Script=Bengali}/u,
  gujarati: /\p{Script=Gujarati}/u,
  gurmukhi: /\p{Script=Gurmukhi}/u,
  oriya: /\p{Script=Oriya}/u,
  tamil: /\p{Script=Tamil}/u,
  telugu: /\p{Script=Telugu}/u,
  kannada: /\p{Script=Kannada}/u,
  malayalam: /\p{Script=Malayalam}/u,
  thai: /\p{Script=Thai}/u,
  lao: /\p{Script=Lao}/u,
  ethiopic: /\p{Script=Ethiopic}/u,
  hangul: /\p{Script=Hangul}/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  han: /\p{Script=Han}/u
};

const LANGUAGE_SCRIPTS = {
  ru: ['cyrillic'], uk: ['cyrillic'], be: ['cyrillic'], bg: ['cyrillic'], sr: ['cyrillic'],
  el: ['greek'], hy: ['armenian'], ka: ['georgian'], he: ['hebrew'],
  ar: ['arabic'], fa: ['arabic'], ur: ['arabic'],
  hi: ['devanagari'], mr: ['devanagari'], bn: ['bengali'], gu: ['gujarati'], pa: ['gurmukhi'],
  or: ['oriya'], ta: ['tamil'], te: ['telugu'], kn: ['kannada'], ml: ['malayalam'],
  th: ['thai'], lo: ['lao'], am: ['ethiopic'], ko: ['hangul'],
  ja: ['kana', 'han'], 'zh-Hans': ['han'], 'zh-Hant': ['han']
};

// Cyrillic letters the target language does not have: their presence means another language
// ("дякую, що допоміг" is translated for ru, "привет, как ты?" for uk). Without them the text
// is treated as the target language, like the old mod did (Bulgarian for ru cannot be told apart).
const FOREIGN_CYRILLIC = {
  ru: /[іїєґўђјљњћџ]/iu,
  uk: /[ыэёъўђјљњћџ]/iu,
  be: /[ищъїєґђјљњћџ]/iu,
  bg: /[ыэёіїєґўђјљњћџ]/iu,
  sr: /[йщъыьэюяёіїєґў]/iu
};

// Scripts shared by several languages of the list: the script alone cannot say
// "already in the target language" (Persian for ar, Marathi for hi, Chinese for ja).
// Such text goes on to the detector / provider answer instead of being skipped.
const SHARED_SCRIPT_TARGETS = new Set(['ar', 'fa', 'ur', 'hi', 'mr']);

// One such character is a whole word ("好", "是", "네"), not junk.
const WORD_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const LETTER = /\p{L}/gu;
const LATIN = /\p{Script=Latin}/u;

function letters(text) {
  return String(text).match(LETTER) || [];
}

/**
 * Key an exception word is stored and compared by: letters of any alphabet and single spaces,
 * lower case. ' CD 30! ' -> 'cd', 'Min  CD' -> 'min cd'. Empty string = nothing to store.
 */
function normalizeExceptionWord(text) {
  return String(text ?? '').replace(/[^\p{L}\s]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Normalised, de-duplicated, sorted list. */
function normalizeExceptionList(words) {
  const list = Array.isArray(words) ? words : [];
  return [...new Set(list.map(normalizeExceptionWord).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

const DEFAULT_EXCEPTION_WORDS = Object.freeze(normalizeExceptionList(EXCEPTION_WORDS));

// Settings keep a plain array; a new array is stored on every change, so a WeakMap cache is safe.
const exceptionSets = new WeakMap();
const DEFAULT_EXCEPTION_SET = new Set(DEFAULT_EXCEPTION_WORDS);
function getExceptionSet(words) {
  if (!Array.isArray(words)) return DEFAULT_EXCEPTION_SET;
  let set = exceptionSets.get(words);
  if (!set) {
    set = new Set(words.map(normalizeExceptionWord).filter(Boolean));
    exceptionSets.set(words, set);
  }
  return set;
}

/**
 * Message is not worth a translation request: less than two letters of any alphabet,
 * or (after dropping digits/punctuation) a word from the exception list like "ty", "brb", "xd".
 * @param {string[]} [words] exception list from settings; the built-in list when omitted.
 */
function isJunkMessage(text, words) {
  const all = letters(text);
  if (!all.length) return true;
  if (all.length === 1 && !WORD_CHARACTER.test(all[0])) return true;
  return getExceptionSet(words).has(normalizeExceptionWord(text));
}

function scriptOf(char) {
  for (const [name, regex] of Object.entries(SCRIPTS)) {
    if (regex.test(char)) return name;
  }
  return LATIN.test(char) ? 'latin' : 'other';
}

/**
 * Decide by the alphabet alone whether the text is already in the target language.
 * @returns {'skip'|'translate'|null} null = the script cannot tell (Latin text with a Latin target).
 */
function checkTargetScript(text, targetLang) {
  const all = letters(text);
  if (!all.length) return 'skip';

  const counts = {};
  for (const char of all) {
    const script = scriptOf(char);
    counts[script] = (counts[script] || 0) + 1;
  }

  const targetScripts = LANGUAGE_SCRIPTS[targetLang];
  if (!targetScripts) {
    // Latin-script target: text without Latin letters surely needs translation.
    return counts.latin ? null : 'translate';
  }

  if (targetLang === 'zh-Hans' || targetLang === 'zh-Hant') {
    // Kana means Japanese, not Chinese.
    if (counts.kana) return 'translate';
  }

  const inTarget = targetScripts.reduce((sum, script) => sum + (counts[script] || 0), 0);
  // Text with a noticeable share of the target script ("го в данж, need tank" for ru) is skipped,
  // as the old mod did: the reader already understands it, a "translation" is just noise.
  if (inTarget * 3 < all.length) return 'translate';

  if (SHARED_SCRIPT_TARGETS.has(targetLang)) return null;
  // Han without kana may be Chinese: let the detector / provider decide for Japanese.
  if (targetLang === 'ja' && !counts.kana) return null;

  const foreignCyrillic = FOREIGN_CYRILLIC[targetLang];
  if (foreignCyrillic && foreignCyrillic.test(all.join(''))) return 'translate';
  return 'skip';
}

/**
 * Strip the outgoing trigger prefix from a raw game chat message.
 * The game wraps chat text in tags (<FONT>.text</FONT>), the prefix is the first visible character.
 * @returns {string|null} message without the prefix, or null if it does not start with the prefix.
 */
function stripTriggerPrefix(message, prefix) {
  if (typeof message !== 'string' || !prefix) return null;
  const match = /^((?:<[^>]*>|\s)*)/.exec(message);
  const head = match ? match[1] : '';
  const rest = message.slice(head.length);
  if (!rest.startsWith(prefix)) return null;
  return head + rest.slice(prefix.length).replace(/^\s+/, '');
}

/** Game chat text -> plain text: drop tags, decode the entities the client uses. */
function chatToPlain(message) {
  return String(message)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, '\'')
    .replace(/&amp;/gi, '&')
    .replace(/\s+$/, '');
}

/** Plain text -> safe to put inside <FONT>...</FONT>. */
function escapeChat(text) {
  return String(text).replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
}

/** Loose "same text" check: ignores case, spaces and punctuation. */
function isSameText(a, b) {
  const key = value => letters(value).join('').toLowerCase();
  return key(a) === key(b);
}

module.exports = {
  isJunkMessage,
  normalizeExceptionWord,
  normalizeExceptionList,
  DEFAULT_EXCEPTION_WORDS,
  checkTargetScript,
  stripTriggerPrefix,
  chatToPlain,
  escapeChat,
  isSameText,
  LANGUAGE_SCRIPTS
};
