'use strict';

const {
    requestWithTimeout, CHROME_USER_AGENT, ensureControl, readErrorJSON, httpError,
    assertActiveControl, getRemainingTime, readJSONResponse, createApiLogger, reportApiFailure
} = require('../../utils/request-timeout');
const { languageName, normalizeLanguageCode, normalizeTranslationOptions } = require('../../utils/language-codes');
const { CONTEXT_MAX_MESSAGES_LIMIT } = require('../../managers/context-manager');
const { applyThinkingControl, DEFAULT_THINKING_MODE } = require('../reasoning/reasoning-controller');

const AI_PROMPT = `As a veteran TERA player with extensive experience on the RU, EU, NA, KR, JP and TW servers, you are acting as a translation plugin assistant.
Your task is to translate real-time in-game chat messages according to the following rules:
1. Above all, translation accuracy is the top priority.
2. Translation style:
Use the natural communication style of MMORPG players.
Prefer concise and colloquial wording.
Do not over-translate.
3. Do not add quotes, explanations, or notes.
4. Output ONLY the translation.
Note "->" appears in chat history, it means "original -> translated".`;

function buildTranslationPrompt(text, targetLang, sourceLang, contextOptions = {}) {
    targetLang = normalizeLanguageCode(targetLang);
    sourceLang = normalizeLanguageCode(sourceLang);
    const contextHistory = Array.isArray(contextOptions.contextHistory)
        ? contextOptions.contextHistory.slice(-CONTEXT_MAX_MESSAGES_LIMIT)
        : [];
    const includeContext = contextOptions.includeContext === true || contextHistory.length > 0;
    let prompt = '[Context: TERA in-game chat window]\n';

    if (includeContext) {
        if (contextOptions.myName) {
            prompt += `[Plugin user: ${contextOptions.myName}]\n`;
        }

        prompt += '[Recent Chat History]\n';

        if (contextHistory.length > 0) {
            prompt += contextHistory.map(entry => {
                const name = entry.name || 'Unknown';
                if (entry.originalMessage) {
                    return `[${name}]: ${entry.originalMessage} -> ${entry.message}`;
                }
                return `[${name}]: ${entry.message}`;
            }).join('\n');
            prompt += '\n\n';
        } else {
            prompt += '\n';
        }
    }

    prompt += `[Translate Current Message: ${languageName(sourceLang)} -> ${languageName(targetLang)}]\n`;

    if (includeContext) {
        if (contextOptions.senderName) {
            prompt += `Sender: ${contextOptions.senderName}\n`;
        }
    }

    prompt += `Text:
"""
${text}
"""
Translation:`;

    return prompt;
}

function parseAIContent(value) {
    if (Array.isArray(value)) {
        value = value.filter(part => part?.type === 'text' && typeof part.text === 'string')
            .map(part => part.text).join('');
    }
    if (typeof value !== 'string') return value;
    const content = value.replace(/<(think|thought)(?=[\s/>])[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    // An unfinished or malformed thinking block cannot be used as a translation.
    return /<\/?(?:think|thought)(?=[\s/>]|$)/i.test(content) ? '' : content;
}

function createMessages(options) {
    const { text, sourceLang, targetLang } = normalizeTranslationOptions(options);
    return [
        { role: 'system', content: AI_PROMPT },
        { role: 'user', content: buildTranslationPrompt(text, targetLang, sourceLang, options.contextOptions) }
    ];
}

// Bilibili shares this request protocol and applies its fixed parameters last.
async function translateChat(options, fixedParams = {}, parseContent = parseAIContent, userAgent = CHROME_USER_AGENT, provider = 'AI') {
    const { endpoint, model } = options;
    const control = ensureControl(options.control);
    if (!endpoint || !endpoint.url) throw new Error('Endpoint URL not configured');
    if (!endpoint.key) throw new Error('Endpoint API key not configured');
    if (!model) throw new Error('Model not specified');

    const messages = options.messages === undefined ? createMessages(options) : options.messages;
    const baseBody = {
        model,
        messages,
        temperature: 1,
        ...endpoint.extraParams
    };
    const direction = ['send', 'fallback'].includes(options.direction) ? options.direction : 'receive';
    const mode = options.thinkingConfig?.[`${direction}Mode`] || DEFAULT_THINKING_MODE;
    const requestBody = {
        ...(options.thinkingParams === undefined
            ? applyThinkingControl(baseBody, { endpoint, model, mode })
            : { ...baseBody, ...options.thinkingParams }),
        ...fixedParams
    };
    const log = createApiLogger(options.logApiPayload, { provider, model });
    log('Request', { body: requestBody });

    try {
        const result = await requestWithTimeout(`${endpoint.url}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${endpoint.key}`,
                'User-Agent': userAgent
            },
            body: JSON.stringify(requestBody)
        }, getRemainingTime(control), async response => {
            assertActiveControl(control);
            if (!response.ok) {
                const body = await readErrorJSON(response, control, log);
                throw httpError('', response, body);
            }
            const body = await readJSONResponse(response, control, log);
            assertActiveControl(control);
            const content = parseContent(body.choices?.[0]?.message?.content);
            if (typeof content !== 'string' || !content.trim()) throw new Error('Invalid AI translation response');
            return content.trim();
        }, control);
        assertActiveControl(control);
        return result;
    } catch (error) {
        throw reportApiFailure(log, error, control);
    }
}

module.exports = {
    providerId: 'ai',
    displayName: 'AI',
    supportsModels: true,
    translate: options => translateChat(options),
    translateChat
};
