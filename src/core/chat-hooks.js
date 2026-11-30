/**
 * chat-hooks.js
 * 
 * Chat Hook Management - Handles translation of incoming and outgoing messages
 * 
 * Responsibilities:
 * - Set up incoming message hooks (S_CHAT, S_WHISPER, S_PRIVATE_CHAT)
 * - Set up outgoing message hooks (C_CHAT, C_WHISPER)
 * - Use independent endpoint configurations for both directions
 */

'use strict';

const { normalize } = require('../utils/normalize');
const { ChatQueueManager } = require('../managers/chat-queue-manager');
const { handleTranslationError } = require('../utils/error-handler');
const { assertActiveControl, createCancelledError, isCancelledError, TRANSLATION_TASK_TIMEOUT_CODE } = require('../utils/request-timeout');
const { isJunkMessage, checkTargetScript, stripTriggerPrefix, chatToPlain, escapeChat, isSameText } = require('../utils/chat-filters');
const { normalizeLanguageCode, toAppLanguageCode } = require('../utils/language-codes');

const DEFAULT_SEND_PREFIX = '.';
const hasLetters = text => /\p{L}/u.test(text);

const PRIVATE_CHANNEL_OFFSET = 11;
const TOOLBOX_PRIVATE_CHANNEL_INDEX = 7;

/**
 * Normalize text for NA region
 * @param {string} str - Original text
 * @returns {string}
 */
function normalizeNa(str) {
    return normalize(str)
        .replace(/[^\x00-\x7F]/g, '')
        .replace(/\s+$/, '');
}

/**
 * Simplify model name, remove common prefixes and suffixes, limit length
 * @param {string} modelName - Original model name
 * @param {number} maxLength - Max length, default 18
 * @returns {string} Simplified model name
 * 
 * Example:
 * - moonshotai/kimi-k2-instruct → kimi-k2
 * - openai/gpt-4o-mini-2024-07-18 → gpt-4o..
 * - deepseek-chat → deepseek
 */
function simplifyModelName(modelName, maxLength = 18) {
    if (!modelName) return 'Google';
    if (modelName === 'Google') return 'Google';

    let name = modelName;

    // Remove org/ prefix (e.g. moonshotai/kimi-k2)
    if (name.includes('/')) {
        name = name.split('/').pop();
    }

    // Remove common suffixes
    const suffixPatterns = [
        /-chat$/i,
        /-turbo$/i,
        /-latest$/i,
        /-\d{4}-\d{2}-\d{2}$/,  // Date suffix -2024-07-18
        /-\d{8}$/,              // Compact date -20241022
        /-\d{4}$/               // Year suffix -2024
    ];

    for (const pattern of suffixPatterns) {
        name = name.replace(pattern, '');
    }

    // Limit length
    if (name.length > maxLength) {
        name = name.substring(0, maxLength - 2) + '..';
    }

    return name;
}

function formatProviderLabel(provider, contextCount = 0) {
    if (provider && typeof provider === 'object') {
        const info = provider;
        const fallbackLabel = formatProviderLabel(info.provider, contextCount);
        if (info.usedFallback && info.primaryProvider && info.primaryErrorType) {
            return `${fallbackLabel}, ${info.primaryErrorType}`;
        }
        return fallbackLabel;
    }

    if (!contextCount || provider === 'Cache' || provider === 'Google') {
        return provider;
    }

    return `${provider} +${contextCount}`;
}

function formatFallbackFailure(error) {
    if (!error || error.code === TRANSLATION_TASK_TIMEOUT_CODE || !error.primaryErrorType || !error.fallbackErrorType) return '';

    return `${error.primaryErrorType} / ${error.fallbackErrorType}`;
}

/**
 * Chat hooks management class
 */
class ChatHooks {
    /**
     * @param {Object} mod - TeraToolbox module instance
     * @param {TranslationService} translationService - Translation service instance
     * @param {Object} i18n - I18n instance
     * @param {ContextManager} contextManager - Context manager instance
     */
    constructor(mod, translationService, i18n, contextManager = null, queueOptions = {}) {
        this.mod = mod;
        this.translationService = translationService;
        this.i18n = i18n;
        this.contextManager = contextManager;
        this.sessionId = 0;
        this.disposed = false;
        this.disposing = false;
        this.privateChannels = new Map();
        this.privateChannelRevisions = new Map();
        this.queueManager = new ChatQueueManager({
            ...queueOptions,
            onError: error => this.mod.error('Chat queue callback failed:', error)
        });
        this.onLeaveGame = () => {
            this.sessionId++;
            this.queueManager.cancelAll(createCancelledError('Left game'));
            this.privateChannels.clear();
            this.privateChannelRevisions.clear();
            if (this.contextManager) this.contextManager.clearAll();
        };
    }

    /**
     * Setup all hooks
     */
    setup() {
        this._setupPrivateChannelHooks();
        this._setupIncomingHooks();
        this._setupOutgoingHooks();
        if (this.mod.game.on) this.mod.game.on('leave_game', this.onLeaveGame);
    }

    onSettingsChanged() {
        const cancelled = this.queueManager.cancelWhere(
            (direction, channelKey, task) => !this._canProcess(task),
            createCancelledError('Chat translation disabled')
        );
        if (cancelled.send) {
            this.mod.command.message(this.i18n.t('translationQueueCancelled', cancelled.send));
        }
    }

    dispose() {
        if (this.disposed || this.disposing) return;
        this.disposing = true;
        const onReleased = () => {
            if (this.disposed) return;
            this.disposed = true;
            this.sessionId++;
            this.privateChannels.clear();
            this.privateChannelRevisions.clear();
            try {
                if (this.mod.game.removeListener) this.mod.game.removeListener('leave_game', this.onLeaveGame);
            } finally {
                this.disposing = false;
            }
        };
        try {
            this.queueManager.dispose(onReleased);
        } catch (error) {
            onReleased();
            throw error;
        }
    }

    _setupPrivateChannelHooks() {
        this.mod.hook('S_JOIN_PRIVATE_CHANNEL', 2, { filter: { fake: false } }, event => {
            if (this.disposed || !Number.isInteger(event.index) || event.index < 0 || event.index >= TOOLBOX_PRIVATE_CHANNEL_INDEX ||
                !Number.isInteger(event.channelId)) return;
            this._setPrivateChannel(event.index, event.channelId >>> 0);
        });
        this.mod.hook('S_LEAVE_PRIVATE_CHANNEL', 2, { filter: { fake: false } }, event => {
            if (this.disposed || !Number.isInteger(event.channelId)) return;
            const channelId = event.channelId >>> 0;
            for (const [index, current] of this.privateChannels) {
                if (current === channelId) this._setPrivateChannel(index, undefined);
            }
        });
    }

    _setPrivateChannel(slot, channelId) {
        if (this.privateChannels.get(slot) === channelId) return;
        if (channelId === undefined) this.privateChannels.delete(slot);
        else this.privateChannels.set(slot, channelId);
        this.privateChannelRevisions.set(slot, (this.privateChannelRevisions.get(slot) || 0) + 1);
        const cancelled = this.queueManager.cancelWhere(
            (direction, _channelKey, task) => direction === 'send' && !this._isTaskPrivateChannelActive(task),
            createCancelledError('Private channel changed')
        );
        if (cancelled.send) {
            this.mod.command.message(this.i18n.t('translationQueueCancelled', cancelled.send));
        }
    }

    /**
     * Setup incoming message hooks
     * @private
     */
    _setupIncomingHooks() {
        const handler = (packet, version, event) => {
            if (this.disposed || this.disposing) return;
            const own = packet === 'S_PRIVATE_CHAT'
                ? !!this.mod.game.me.name && event.authorName === this.mod.game.me.name
                : this.mod.game.me.is(event.gameId);
            if (own || !this.mod.settings.enabled) return;
            return this._handleIncoming(event, packet, version);
        };

        // Same versions as the old translate-chat mod: S_CHAT/S_WHISPER changed in patch 108.
        const chatVersion = this.mod.majorPatchVersion >= 108 ? 4 : 3;
        const INCOMING_PACKETS = [
            ['S_CHAT', chatVersion],
            ['S_WHISPER', chatVersion],
            ['S_PRIVATE_CHAT', 1]
        ];

        for (const [packet, version] of INCOMING_PACKETS) {
            this.mod.hook(packet, version, { order: 100, filter: { fake: false } }, event => handler(packet, version, event));
        }
    }

    /**
     * Setup outgoing message hooks
     * @private
     */
    _setupOutgoingHooks() {
        const handler = (packet, version, event) => {
            if (this.disposed || this.disposing || !this.mod.settings.enabled || !this.mod.settings.sendMode) return;
            if (packet === 'C_CHAT' && event.channel === PRIVATE_CHANNEL_OFFSET + TOOLBOX_PRIVATE_CHANNEL_INDEX) return;

            // Trigger mode: only ".text" is translated, everything else goes as typed, without requests.
            if (this.mod.settings.sendPrefixOnly !== false) {
                const stripped = stripTriggerPrefix(event.message, this._getSendPrefix());
                if (stripped === null) return this._passOutgoing(event, packet, version);
                // "...", ".", ".)" are not commands to translate: leave them as typed.
                if (!hasLetters(chatToPlain(stripped)) && !stripped.includes('ChatLinkAction') && !stripped.includes('chatLinkAction')) {
                    return this._passOutgoing(event, packet, version);
                }
                event = { ...event, message: stripped };
            }

            // Check if message contains game special link tags
            if (event.message.includes('ChatLinkAction') || event.message.includes('chatLinkAction')) {
                this._handleOutgoing(event, packet, version, true);
                return false;
            }

            // Extract plain text content
            const plainText = event.message.replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, '');

            // Check if ends with # (skip translation marker)
            if (plainText.endsWith('#')) {
                const newPlainText = plainText.slice(0, -1);
                this._handleOutgoing({
                    ...event,
                    message: event.message.replace(plainText, newPlainText)
                }, packet, version, true);
                return false;
            }

            // Async translation
            this._handleOutgoing(event, packet, version);
            return false;
        };

        const OUTGOING_PACKETS = [
            ['C_WHISPER', 1],
            ['C_CHAT', 1]
        ];

        for (const [packet, version] of OUTGOING_PACKETS) {
            this.mod.hook(packet, version, {}, event => handler(packet, version, event));
        }
    }

    _isContextEnabled() {
        return !!this.contextManager;
    }

    /**
     * A message sent without translation. Goes out at once, unless an earlier message of the
     * same channel is still being translated: then it waits its turn in the queue.
     */
    _passOutgoing(event, packet, version) {
        if (!this.queueManager.hasPending('send', this._getChannelKey(packet, event))) return undefined;
        this._handleOutgoing(event, packet, version, true);
        return false;
    }

    _getSendPrefix() {
        const prefix = this.mod.settings.sendPrefix;
        return typeof prefix === 'string' && prefix.length ? prefix : DEFAULT_SEND_PREFIX;
    }

    /**
     * Incoming messages that need no request: junk ("ty", "xd", one letter) and text already
     * written in the target language's alphabet. They pass to the client untouched.
     */
    _shouldSkipIncoming(sanitized) {
        return isJunkMessage(sanitized, this.mod.settings.exceptionWords) || checkTargetScript(sanitized, normalizeLanguageCode(this.mod.settings.targetLang)) === 'skip';
    }

    _getChannelKey(packet, event) {
        if (packet === 'S_PRIVATE_CHAT' && Number.isInteger(event?.channel)) return `private_${event.channel >>> 0}`;
        const slot = this._getPrivateChannelSlot(packet, event);
        if (slot !== null && this.privateChannels.has(slot)) return `private_${this.privateChannels.get(slot)}`;
        if (this.contextManager) return this.contextManager.getChannelKey(packet, event);
        if (packet === 'S_WHISPER') return `whisper_${event?.name || 'unknown'}`;
        if (packet === 'C_WHISPER') return `whisper_${event?.target || 'unknown'}`;
        if (packet === 'S_PRIVATE_CHAT') return `private_${event?.channel ?? 'unknown'}`;
        return `chat_${event?.channel ?? 0}`;
    }

    _getPrivateChannelSlot(packet, event) {
        if (packet !== 'C_CHAT' || !Number.isInteger(event?.channel)) return null;
        const slot = event.channel - PRIVATE_CHANNEL_OFFSET;
        return slot >= 0 && slot < TOOLBOX_PRIVATE_CHANNEL_INDEX ? slot : null;
    }

    _getContextHistory(channelKey, direction) {
        if (!this._isContextEnabled()) return [];
        return this.contextManager.getContextArray(channelKey, direction);
    }

    _isContextPromptEnabled(direction) {
        if (!this.contextManager || typeof this.contextManager.getConfig !== 'function') return false;

        const config = this.contextManager.getConfig();
        const maxMessages = direction === 'send'
            ? config.sendMaxMessages
            : config.receiveMaxMessages;
        return maxMessages !== 0;
    }

    /**
     * Handle incoming message
     * @private
     */
    _handleIncoming(event, packet, version) {
        const sanitized = chatToPlain(event.message);
        if (sanitized === '') return;

        if (this._shouldSkipIncoming(sanitized)) {
            try {
                if (this._isContextEnabled()) {
                    const channelKey = this._getChannelKey(packet, event);
                    this.contextManager.addMessage(channelKey, event.name || event.authorName || 'Unknown', sanitized, false);
                }
            } catch (error) {
                this.mod.error('Failed to remember skipped message:', error);
            }
            // Shown at once, unless earlier messages of this channel wait for their translation:
            // then it keeps its place in the queue (no request is made for it).
            if (!this.queueManager.hasPending('receive', this._getChannelKey(packet, event))) return;
            try {
                const task = this._createTask(event, packet, version, 'receive', sanitized, true);
                return this.queueManager.enqueue('receive', task.channelKey, task) === true ? false : undefined;
            } catch (error) {
                this._reportFailure({ direction: 'receive' }, error);
            }
            return;
        }

        try {
            const task = this._createTask(event, packet, version, 'receive', sanitized);
            task.contextOptions = this._createContextOptions(task);
            if (this._isContextEnabled()) {
                this.contextManager.addMessage(task.contextKey, task.senderName, sanitized, false);
            }
            return this.queueManager.enqueue('receive', task.channelKey, task) === true ? false : undefined;
        } catch (error) {
            this._reportFailure({ direction: 'receive' }, error);
        }
    }

    /**
     * Handle outgoing message
     * @private
     */
    _handleOutgoing(event, packet, version, direct = false) {
        const hasGameLink = event.message.includes('ChatLinkAction') || event.message.includes('chatLinkAction');
        const sanitized = hasGameLink ? '' : chatToPlain(event.message);
        try {
            const task = this._createTask(event, packet, version, 'send', sanitized, direct || sanitized === '');
            this.queueManager.enqueue('send', task.channelKey, task);
        } catch (error) {
            this._reportFailure({ direction: 'send', sanitized }, error);
        }
    }

    _createTask(event, packet, version, direction, sanitized, direct = false) {
        const slot = this._getPrivateChannelSlot(packet, event);
        const privateChannel = slot === null ? null : Object.freeze({
            slot,
            channelId: this.privateChannels.get(slot) ?? null,
            revision: this.privateChannelRevisions.get(slot) || 0
        });
        const channelKey = this._getChannelKey(packet, event);
        const task = {
            event: { ...event }, packet, version, direction, sanitized, direct,
            channelKey,
            contextKey: privateChannel && privateChannel.channelId === null ? null : channelKey,
            privateChannel,
            sessionId: this.sessionId,
            senderName: direction === 'send' ? (this.mod.game.me.name || 'Me') : (event.name || event.authorName || 'Unknown'),
            myName: this.mod.game.me.name || null,
            targetLang: direction === 'send' ? this.mod.settings.sendLang : this.mod.settings.targetLang,
            sourceLang: direction === 'send' ? 'auto' : this.mod.settings.sourceLang,
            useCache: this.mod.settings.useCache,
            endpoints: direct ? null : this.translationService.getChatEndpoints(direction),
            contextOptions: null,
            meta: { usedFallback: false, primaryError: null, fallbackError: null }
        };
        task.run = control => this._runTask(task, control);
        if (direction === 'receive') {
            task.onOriginal = () => this._replayPacket(task);
        }
        task.onSuccess = (result, meta) => this._completeTask(task, result, meta);
        task.onFailure = (error, meta) => {
            if (!this._canProcess(task)) return;
            const recorded = this._recordOutcome(task, { error, ...meta });
            this._reportFailure(task, recorded);
        };
        return task;
    }

    _canProcess(task) {
        return this._isTaskSessionActive(task) && !this.disposing && this.mod.settings.enabled &&
            (task.direction !== 'send' || this.mod.settings.sendMode) && this._isTaskPrivateChannelActive(task);
    }

    _isTaskPrivateChannelActive(task) {
        const channel = task.privateChannel;
        return !channel || ((this.privateChannels.get(channel.slot) ?? null) === channel.channelId &&
            (this.privateChannelRevisions.get(channel.slot) || 0) === channel.revision);
    }

    _isTaskSessionActive(task) {
        return !this.disposed && task.sessionId === this.sessionId;
    }

    _createContextOptions(task) {
        return {
            contextHistory: this._getContextHistory(task.contextKey, task.direction).map(entry => ({ ...entry })),
            includeContext: this._isContextPromptEnabled(task.direction),
            senderName: task.senderName,
            myName: task.myName,
            direction: task.direction
        };
    }

    async _runTask(task, control) {
        assertActiveControl(control);
        if (!this._canProcess(task)) throw createCancelledError('Chat session or settings changed');
        if (task.direct) return { text: task.sanitized, provider: 'Skip' };
        if (!task.contextOptions) task.contextOptions = this._createContextOptions(task);
        const result = await this.translationService.translateTask({
            text: task.sanitized,
            targetLang: task.targetLang,
            sourceLang: task.sourceLang,
            useCache: task.useCache,
            endpoints: task.endpoints,
            direction: task.direction,
            contextOptions: task.contextOptions
        }, control, task.meta);
        assertActiveControl(control);
        if (!result || typeof result.text !== 'string' || !result.text.trim()) {
            throw new Error('Invalid translation response');
        }
        return result;
    }

    _recordOutcome(task, outcome) {
        if (task.direct) return outcome.result || outcome.error;
        const providerName = info => {
            if (info?.endpoint?.builtin && !info.model) return this.translationService._getProviderName(info);
            return info?.isGoogle ? 'Google' : (info?.model || info?.endpoint?.name || 'unknown');
        };
        return this.translationService.recordQueueOutcome(task.direction, {
            ...outcome,
            primaryProvider: providerName(task.endpoints.primary),
            fallbackProvider: providerName(task.endpoints.fallback)
        });
    }

    _completeTask(task, result, meta) {
        if (!this._canProcess(task)) return;
        result = this._recordOutcome(task, { result, ...meta });
        const sameText = result.provider === 'Skip' || isSameText(result.text, task.sanitized);
        // Google reports the source language: show "(de-ru)" like the old mod did.
        const languagePair = result.detectedLang ? `${toAppLanguageCode(result.detectedLang)}-${task.targetLang}` : '';
        // Google does not use context: no "+N" in its label.
        const contextCount = languagePair ? 0 : (task.contextOptions?.contextHistory.length || 0);
        const provider = formatProviderLabel({
            provider: languagePair || simplifyModelName(result.provider),
            usedFallback: result.usedFallback,
            primaryProvider: simplifyModelName(result.primaryProvider),
            primaryErrorType: result.primaryErrorType
        }, contextCount);

        if (task.direction === 'receive') {
            if (sameText) return;
            const text = this.mod.publisher === 'eme' ? normalizeNa(result.text) : result.text;
            try {
                this._sendPacket(task, { ...task.event, message: `<FONT>(${escapeChat(provider)}) ${escapeChat(text)}</FONT>` });
            } catch (error) {
                if (this._isTaskSessionActive(task)) this._reportFailure(task, error);
            }
            return;
        }

        const outgoing = task.direct || sameText ? { ...task.event } : {
            ...task.event, message: `<FONT>${escapeChat(result.text)}</FONT>`
        };
        try {
            this._sendPacket(task, outgoing);
        } catch (error) {
            if (this._isTaskSessionActive(task)) {
                if (isCancelledError(error) && !this._isTaskPrivateChannelActive(task)) {
                    this.mod.command.message(this.i18n.t('translationQueueCancelled', 1));
                } else {
                    this._reportFailure(task, error);
                }
            }
            return;
        }
        if (!this._isTaskSessionActive(task)) return;
        try {
            if (!this.disposing && this._isContextEnabled() && task.sanitized) {
                this.contextManager.addMessage(task.contextKey, task.senderName, sameText ? task.sanitized : result.text, true,
                    sameText ? null : task.sanitized);
            }
        } finally {
            if (this._isTaskSessionActive(task) && !task.direct && !sameText) {
                try {
                    this.mod.command.message(`(${escapeChat(provider)}) ${escapeChat(task.sanitized)}`);
                } catch (error) {
                    if (this._isTaskSessionActive(task)) throw error;
                }
            }
        }
    }

    _sendPacket(task, event) {
        if (!this._isTaskPrivateChannelActive(task)) throw createCancelledError('Private channel changed');
        if (this.mod.send(task.packet, task.version, event) === false) {
            const error = new Error('Chat message could not be delivered');
            error.code = 'CHAT_MESSAGE_DELIVERY_FAILED';
            throw error;
        }
    }

    _replayPacket(task) {
        if (!this._isTaskSessionActive(task)) return;
        try {
            this._sendPacket(task, { ...task.event });
        } catch (error) {
            if (this._isTaskSessionActive(task)) throw error;
        }
    }

    _reportFailure(task, error) {
        this.mod.error(`${task.direction === 'send' ? 'Outgoing' : 'Incoming'} message translation failed:`, error);
        const type = formatFallbackFailure(error) || handleTranslationError(error, '', (key, ...args) => this.i18n.t(key, ...args)).type;
        this.mod.command.message(task.direction === 'send'
            ? this.i18n.t('translationSendFailed', escapeChat(task.sanitized || ''), escapeChat(type))
            : `(${escapeChat(type)})`);
    }

    /**
     * Get provider name for incoming direction
     * @returns {string}
     */
    getReceiveProvider() {
        return this.translationService.getReceiveProvider();
    }

    /**
     * Get provider name for outgoing direction
     * @returns {string}
     */
    getSendProvider() {
        return this.translationService.getSendProvider();
    }
}

module.exports = ChatHooks;
