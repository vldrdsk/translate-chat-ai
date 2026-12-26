'use strict';

const { ipcRenderer } = require('electron');
const nodeCrypto = require('crypto');
// Electron 11 / Node 12 has no crypto.randomUUID.
const randomUUID = typeof nodeCrypto.randomUUID === 'function' ? () => nodeCrypto.randomUUID() : () => {
  const b = nodeCrypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const CHANNELS = {
  request: 'translate-chat-ai:request', response: 'translate-chat-ai:response',
  state: 'translate-chat-ai:state', window: 'translate-chat-ai:window'
};
const DIRECTIONS = ['receive', 'send', 'fallback'];
const CONTEXT_DIRECTIONS = ['receive', 'send'];
const INTERFACE_NAMES = { en: 'English', 'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', de: 'Deutsch', es: 'Español', fr: 'Français', ru: 'Русский' };
const STARTUP_MESSAGES = {
  uiLoading: 'Loading settings…', uiLoadFailed: 'Could not load settings.', uiRetry: 'Retry',
  uiRequestTimeout: 'The request timed out. Please try again.', uiOperationFailed: 'The operation failed.'
};
const PROVIDER_PRESETS = [
  { id: 'custom', name: '', url: '' },
  { id: 'openai', label: 'OpenAI', name: 'openai', url: 'https://api.openai.com/v1' },
  { id: 'deepseek', label: 'DeepSeek', name: 'deepseek', url: 'https://api.deepseek.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', name: 'openrouter', url: 'https://openrouter.ai/api/v1' },
  { id: 'siliconflow', label: 'SiliconFlow', name: 'siliconflow', url: 'https://api.siliconflow.cn/v1' },
  { id: 'gemini', label: 'Gemini (OpenAI)', name: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'deepl-free', label: 'DeepL API Free', name: 'deepl-free', url: 'https://api-free.deepl.com', type: 'deepl' },
  { id: 'deepl-pro', label: 'DeepL API Pro', name: 'deepl-pro', url: 'https://api.deepl.com', type: 'deepl' }
];
const CONTEXT_MESSAGE_PRESETS = [
  { value: '0', labelKey: 'uiOff' },
  { value: '3', text: '3' },
  { value: '5', text: '5' },
  { value: '10', text: '10' },
  { value: '15', text: '15' },
  { value: '20', text: '20' },
  { value: '30', text: '30' },
  { value: '50', text: '50' },
  { value: '100', text: '100' },
  { value: '2000', labelKey: 'contextUnlimited' }
];
const NUMBER_PRESETS = {
  contextReceiveMaxMessages: CONTEXT_MESSAGE_PRESETS,
  contextSendMaxMessages: CONTEXT_MESSAGE_PRESETS,
  cacheMaxSize: [
    { value: '5000', text: '5,000' },
    { value: '10000', text: '10,000' },
    { value: '20000', text: '20,000' },
    { value: '50000', text: '50,000' }
  ],
  cacheInterval: [
    { value: '0', labelKey: 'uiOff' },
    { value: '5', labelKey: 'uiPresetMinutes', args: [5] },
    { value: '10', labelKey: 'uiPresetMinutes', args: [10] },
    { value: '30', labelKey: 'uiPresetMinutes', args: [30] },
    { value: '60', labelKey: 'uiPresetMinutes', args: [60] }
  ],
  cacheWriteThreshold: [
    { value: '20', text: '20' },
    { value: '50', text: '50' },
    { value: '100', text: '100' },
    { value: '200', text: '200' }
  ],
  cacheCleanupPercentage: [
    { value: '10', text: '10%' },
    { value: '20', text: '20%' },
    { value: '30', text: '30%' },
    { value: '50', text: '50%' }
  ]
};
const titleCase = value => value[0].toUpperCase() + value.slice(1);
const contextMessageValue = value => Number(value) === -1 ? '2000' : String(value ?? 0);
const parseModels = text => [...new Set(text.split(/[\n,]/).map(value => value.trim()).filter(Boolean))];
const formatMessage = (message, args) => message.replace(/\{(\d+)\}/g, (match, index) => args[index] === undefined ? match : String(args[index]));
const testKeyForModel = (endpointName, model) => `model:${endpointName}:${model}`;
const testKeyForEndpoint = endpointName => `endpoint:${endpointName}`;
const testKeyForDirection = direction => `direction:${direction}`;
const endpointOrder = endpoint => endpoint.translationType === 'traditional' ? 0
  : endpoint.providerId === 'bilibili' ? 3 : endpoint.builtin ? 1 : 2;

class SettingsUI {
  constructor(doc, ipc) {
    this.document = doc;
    this.ipc = ipc;
    this.sessionId = randomUUID();
    this.state = null;
    this.nextId = 0;
    this.requests = new Map();
    this.busy = new Set();
    this.testing = new Set();
    this.testResults = new Map();
    this.testTargets = new Map();
    this.fields = new Map();
    this.settingErrors = new Map();
    this.numberDrafts = new Map();
    this.customFields = new Set();
    this.addingEndpoint = false;
    this.addDraft = null;
    this.addError = '';
    this.expandedEndpoints = new Set();
    this.endpointDrafts = new Map();
    this.endpointQueries = new Map();
    this.endpointPages = new Map();
    this.endpointErrors = new Map();
    this.selectBoxes = new WeakMap();
    this.openSelect = null;
    this.openTrigger = null;
    this.confirmation = null;
    this.lastDirty = null;
    this.cacheResults = null;
    this.exceptionFilter = '';
    this.cacheDeleteCustom = new Set();
    this.contextHistoryExpanded = false;
    this.contextHistoryChannel = '__all__';
    this.contextHistoryPage = 1;
    this.contextHistoryData = null;
    this.contextHistoryError = '';
    this.contextHistorySignature = '';
    this.contextHistoryRevision = null;
    this.contextHistoryRequestSeq = 0;
    this.justExpandedContextHistory = false;
    this.feedbackTimer = null;

    this.onResponse = (_event, response) => {
      if (!response || response.sessionId !== this.sessionId || !Number.isSafeInteger(response.id)) return;
      const request = this.requests.get(response.id);
      if (!request) return;
      if (response.state) this.applyState(response.state);
      clearTimeout(request.timer);
      this.requests.delete(response.id);
      if (response.success === true) request.resolve(response);
      else request.reject(new Error(response.message || this.t('uiOperationFailed')));
    };
    this.onState = (_event, message) => {
      if (message?.sessionId === this.sessionId) this.applyState(message.state);
    };
    this.onWindow = (_event, state) => {
      if (!state || state.sessionId !== this.sessionId) return;
      this.document.body.classList.toggle('maximized', state.maximized === true);
      this.maximized = state.maximized === true;
      this.translateWindow();
      if (state.confirmClose) this.closeWindow();
    };
    this.onOutsidePointer = event => {
      if (!this.openSelect) return;
      const menu = this.id('select-menu');
      const target = event?.target;
      if (target && (menu?.contains(target) || this.openTrigger?.contains(target))) return;
      this.closeSelectMenu(false);
    };
    this.onViewportChange = event => {
      if (!this.openSelect) return;
      const menu = this.id('select-menu');
      if (event?.target && menu?.contains(event.target)) return;
      this.closeSelectMenu(false);
    };

    ipc.on(CHANNELS.response, this.onResponse);
    ipc.on(CHANNELS.state, this.onState);
    ipc.on(CHANNELS.window, this.onWindow);
    this.id('window-minimize').addEventListener('click', () => this.windowAction('window:minimize'));
    this.id('window-maximize').addEventListener('click', () => this.windowAction('window:toggle-maximize'));
    this.id('window-close').addEventListener('click', () => this.closeWindow());
    this.id('retry').addEventListener('click', () => this.load());
    this.id('confirm-cancel').addEventListener('click', () => this.finishConfirmation(false));
    this.id('confirm-accept').addEventListener('click', () => this.finishConfirmation(true));
    this.document.addEventListener('keydown', event => this.handleKey(event));
    this.document.addEventListener('mousedown', this.onOutsidePointer);
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', this.onViewportChange);
      window.addEventListener('scroll', this.onViewportChange, true);
    }
    this.load();
  }

  id(name) { return this.document.getElementById(name); }
  t(key, ...args) { return formatMessage(String(this.state?.strings?.[key] || STARTUP_MESSAGES[key] || key), args); }
  node(tag, className = '', text) {
    const element = this.document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text);
    return element;
  }
  text(tag, key, className = '') {
    const element = this.node(tag, className, this.t(key));
    element.dataset.i18n = key;
    return element;
  }
  svg(pathData, className = '') {
    const ns = 'http://www.w3.org/2000/svg';
    const element = typeof this.document.createElementNS === 'function'
      ? this.document.createElementNS(ns, 'svg')
      : this.document.createElement('span');
    if (typeof this.document.createElementNS === 'function') {
      element.setAttribute('viewBox', '0 0 16 16');
      element.setAttribute('aria-hidden', 'true');
      const path = this.document.createElementNS(ns, 'path');
      path.setAttribute('d', pathData);
      element.append(path);
    }
    if (className) element.setAttribute('class', className);
    return element;
  }
  button(key, action, className = '') {
    const button = this.text('button', key, `button ${className}`.trim());
    button.type = 'button';
    button.addEventListener('click', action);
    return button;
  }
  statusBadge(kind, text, title = '') {
    const badge = this.node('span', `status-badge status-${kind}`);
    badge.append(this.node('span', 'status-dot'), this.node('span', '', text));
    if (title) badge.title = title;
    return badge;
  }
  testBadge(result) {
    if (!result) return null;
    if (result.ok) {
      const preview = result.sourceText && result.translatedText ? `${result.sourceText} → ${result.translatedText}` : '';
      return this.statusBadge('success', this.t('uiTestAvailable', result.latencyMs ?? 0), preview);
    }
    return this.statusBadge('error', result.message, result.message);
  }
  wrapSelect(select, focusKey = '') {
    const box = this.node('div', 'select-box');
    select.classList.add('select-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    const trigger = this.node('button', 'select-trigger');
    trigger.type = 'button';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (focusKey) trigger.dataset.focus = focusKey;
    const valueSpan = this.node('span', 'select-value');
    const chevron = this.svg('m4 6 4 4 4-4', 'select-chevron');
    trigger.append(valueSpan, chevron);
    trigger.addEventListener('click', () => this.toggleSelectMenu(select, trigger));
    trigger.addEventListener('keydown', event => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
        event.preventDefault();
        this.openSelectMenu(select, trigger, event.key === 'ArrowUp' ? -1 : 1);
      }
    });
    select.addEventListener('change', () => this.syncSelect(select));
    box.append(select, trigger);
    this.selectBoxes.set(select, { box, trigger, valueSpan });
    this.syncSelect(select);
    return box;
  }
  syncSelect(select) {
    const widget = this.selectBoxes.get(select);
    if (!widget) return;
    const selected = [...select.options].find(opt => opt.value === select.value) || select.options[0];
    widget.valueSpan.textContent = selected ? selected.textContent : '';
    widget.trigger.disabled = Boolean(select.disabled);
    widget.box.hidden = Boolean(select.hidden);
    const described = select.getAttribute('aria-describedby');
    if (described) widget.trigger.setAttribute('aria-describedby', described);
  }
  toggleSelectMenu(select, trigger) {
    if (this.openSelect === select) this.closeSelectMenu(false);
    else this.openSelectMenu(select, trigger);
  }
  openSelectMenu(select, trigger, initialDirection = 0) {
    const menu = this.id('select-menu');
    if (!menu || select.disabled || !select.options.length) return;
    if (this.openTrigger && this.openTrigger !== trigger) {
      this.openTrigger.setAttribute('aria-expanded', 'false');
    }
    const isGrid = select.dataset?.menuLayout === 'grid' && select.options.length > 12;
    this.openSelect = select;
    this.openTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    menu.classList?.toggle('select-menu-grid', isGrid);
    menu.replaceChildren();
    const optionButtons = [];
    let groupName = '';
    let optionParent = menu;
    for (const opt of select.options) {
      const nextGroup = opt.dataset.group || '';
      if (nextGroup !== groupName) {
        groupName = nextGroup;
        optionParent = menu;
        if (groupName) {
          optionParent = this.node('div', 'select-option-group');
          optionParent.setAttribute('role', 'group');
          optionParent.setAttribute('aria-label', groupName);
          const label = this.node('div', 'select-group-label', groupName);
          label.setAttribute('aria-hidden', 'true');
          optionParent.append(label);
          menu.append(optionParent);
        }
      }
      const selected = opt.value === select.value;
      const item = this.node('button', 'select-option');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', selected ? 'true' : 'false');
      item.dataset.value = opt.value;
      item.title = opt.textContent;
      item.append(this.node('span', 'select-option-label', opt.textContent));
      if (selected) item.append(this.svg('m3.5 8.5 3 3 6-7', 'select-check'));
      item.addEventListener('click', () => {
        const changed = select.value !== opt.value;
        select.value = opt.value;
        this.syncSelect(select);
        this.closeSelectMenu(true);
        if (changed) select.fire ? select.fire('change') : select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      item.addEventListener('keydown', event => {
        const idx = optionButtons.indexOf(item);
        const step = isGrid ? (this.openSelectCols || 1) : 1;
        if (event.key === 'ArrowRight' && isGrid) {
          event.preventDefault();
          optionButtons[Math.min(optionButtons.length - 1, idx + 1)]?.focus();
        } else if (event.key === 'ArrowLeft' && isGrid) {
          event.preventDefault();
          optionButtons[Math.max(0, idx - 1)]?.focus();
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          optionButtons[Math.min(optionButtons.length - 1, idx + step)]?.focus();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          optionButtons[Math.max(0, idx - step)]?.focus();
        } else if (event.key === 'Home') {
          event.preventDefault();
          optionButtons[0]?.focus();
        } else if (event.key === 'End') {
          event.preventDefault();
          optionButtons[optionButtons.length - 1]?.focus();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          this.closeSelectMenu(true);
        } else if (event.key === 'Tab') {
          this.closeSelectMenu(true);
        }
      });
      optionParent.append(item);
      optionButtons.push(item);
    }
    menu.hidden = false;
    if (typeof trigger.getBoundingClientRect === 'function' && menu.style) {
      const rect = trigger.getBoundingClientRect();
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1000;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 740;
      if (isGrid) {
        const cols = vw >= 900 ? 6 : (vw >= 660 ? 5 : (vw >= 460 ? 3 : 2));
        this.openSelectCols = cols;
        menu.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
        const width = Math.min(vw - 24, cols >= 6 ? 880 : (cols >= 5 ? 688 : vw - 24));
        const left = Math.max(12, Math.min(rect.left, vw - width - 12));
        menu.style.width = `${Math.round(width)}px`;
        menu.style.left = `${Math.round(left)}px`;
        const maxH = Math.max(180, vh - 52);
        menu.style.maxHeight = `${Math.round(maxH)}px`;
        const menuHeight = Math.min(maxH, menu.scrollHeight || maxH);
        let top;
        let placeAbove = false;
        if (rect.bottom + 4 + menuHeight <= vh - 12) {
          top = rect.bottom + 4;
        } else if (rect.top - 4 - menuHeight >= 40) {
          top = rect.top - menuHeight - 4;
          placeAbove = true;
        } else {
          top = Math.max(40, vh - menuHeight - 12);
        }
        menu.style.top = `${Math.round(top)}px`;
        if (menu.dataset) menu.dataset.placement = placeAbove ? 'above' : 'below';
      } else {
        this.openSelectCols = 1;
        menu.style.gridTemplateColumns = '';
        const width = Math.min(vw - 16, Math.max(rect.width, 150));
        const left = Math.max(8, Math.min(rect.left, vw - width - 8));
        menu.style.width = `${Math.round(width)}px`;
        menu.style.left = `${Math.round(left)}px`;
        const spaceBelow = vh - rect.bottom - 8;
        const spaceAbove = rect.top - 44;
        const maxH = Math.min(248, Math.max(120, spaceBelow >= 180 || spaceBelow >= spaceAbove ? spaceBelow : spaceAbove));
        menu.style.maxHeight = `${Math.round(maxH)}px`;
        const menuHeight = Math.min(maxH, menu.scrollHeight || maxH);
        const placeAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
        const top = placeAbove ? Math.max(40, rect.top - menuHeight - 4) : Math.min(vh - menuHeight - 8, rect.bottom + 4);
        menu.style.top = `${Math.round(top)}px`;
        if (menu.dataset) menu.dataset.placement = placeAbove ? 'above' : 'below';
      }
    }
    const activeIdx = Math.max(0, optionButtons.findIndex(btn => btn.getAttribute('aria-selected') === 'true'));
    const targetBtn = optionButtons[activeIdx];
    if (targetBtn) {
      if (typeof targetBtn.scrollIntoView === 'function' && (!isGrid || menu.scrollHeight > menu.clientHeight + 2)) {
        targetBtn.scrollIntoView({ block: 'nearest' });
      }
      if (initialDirection !== 0) targetBtn.focus();
    }
  }
  closeSelectMenu(restoreFocus = false) {
    const menu = this.id('select-menu');
    const trigger = this.openTrigger;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (menu) {
      menu.hidden = true;
      menu.classList?.remove('select-menu-grid');
      if (menu.style) menu.style.gridTemplateColumns = '';
      if (menu.dataset) delete menu.dataset.placement;
      menu.replaceChildren();
    }
    this.openSelect = null;
    this.openTrigger = null;
    this.openSelectCols = 1;
    if (restoreFocus && trigger?.isConnected && !trigger.disabled) trigger.focus();
  }

  request(action, payload = {}) {
    const id = ++this.nextId;
    const timeoutMs = action === 'models:fetch' ? 90000 : (action === 'endpoint:test' ? 35000 : 20000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(this.t('uiRequestTimeout')));
      }, timeoutMs);
      this.requests.set(id, { resolve, reject, timer });
      this.ipc.send(CHANNELS.request, { sessionId: this.sessionId, id, action, payload });
    });
  }
  async load() {
    if (this.busy.has('load')) return;
    this.busy.add('load');
    this.id('loading-message').textContent = this.t('uiLoading');
    this.id('retry').hidden = true;
    try {
      await this.request('state:get');
      if (!this.state) throw new Error(this.t('uiLoadFailed'));
    } catch (error) {
      this.id('loading-message').textContent = error.message || this.t('uiLoadFailed');
      this.id('retry').textContent = this.t('uiRetry');
      this.id('retry').hidden = false;
    } finally { this.busy.delete('load'); }
  }
  applyState(state) {
    if (!state || !state.settings || !state.strings || !Array.isArray(state.endpoints)) return;
    this.state = state;
    for (const direction of CONTEXT_DIRECTIONS) {
      if (this.contextEndpoint(direction)?.supportsContext === true) continue;
      const key = `context${titleCase(direction)}MaxMessages`;
      this.numberDrafts.delete(key);
      this.customFields.delete(key);
      this.settingErrors.delete(key);
    }
    for (const [key, target] of this.testTargets) {
      if (target.signature !== this.testSignature(key, target.payload)) this.clearTestResult(key);
    }
    this.document.documentElement.lang = state.language || 'en';
    this.document.title = this.t('guiTitle');
    if (!this.mounted) { this.buildPage(); this.mounted = true; }
    this.id('loading').hidden = true;
    this.id('app').hidden = false;
    this.render();
  }
  translateWindow() {
    for (const [id, key] of [['window-minimize', 'uiWindowMinimize'], ['window-close', 'uiWindowClose'],
      ['window-maximize', this.maximized ? 'uiWindowRestore' : 'uiWindowMaximize']]) {
      const button = this.id(id);
      button.setAttribute('aria-label', this.t(key));
      button.title = this.t(key);
    }
  }
  render() {
    if (!this.state || !this.mounted) return;
    for (const element of this.document.querySelectorAll('[data-i18n]')) element.textContent = this.t(element.dataset.i18n);
    this.translateWindow();
    for (const [key, field] of this.fields) {
      const busy = this.busy.has(`setting:${key}`);
      const disabled = busy || this.contextFieldDisabled(key);
      field.control.disabled = disabled;
      field.error.textContent = this.settingErrors.get(key) || '';
      if (field.apply) field.apply.disabled = disabled || !this.numberDrafts.has(key);
      if (field.type === 'language') this.setLanguageOptions(field.control, key);
      if (!busy && !this.numberDrafts.has(key)) {
        if (field.type === 'boolean') field.control.checked = this.state.settings[key] === true;
        else field.control.value = this.displayValue(key);
      }
      if (field.type === 'language') this.syncSelect(field.control);
      if (field.presets) this.renderPresetState(key, field, disabled);
    }
    this.renderContextSupport();
    this.renderDirections();
    this.renderInterfaces();
    this.renderCache();
    this.renderCacheDeleteControls();
    this.renderExceptions();
    const context = this.state.context || {};
    this.id('context-stats').textContent = this.t('contextStats', context.totalChannels ?? 0, context.totalMessages ?? 0);
    this.renderContextHistory();
    if (this.contextHistoryExpanded && context.revision !== undefined &&
      this.contextHistoryRevision !== null && context.revision !== this.contextHistoryRevision &&
      !this.busy.has('context:history') && !this.busy.has('context:clear')) {
      this.loadContextHistory({ silent: true });
    }
    this.id('api-log').checked = this.state.apiLog === true;
    this.id('api-log').disabled = this.busy.has('apilog');
    if (this.id('api-log').parentNode) this.id('api-log').parentNode.title = this.t('uiApiLogNote');
    this.id('cache-save').disabled = this.busy.has('cache:save');
    this.id('cache-search').disabled = this.busy.has('cache:search');
    this.id('cache-delete').disabled = this.busy.has('cache:delete');
    this.syncDirty();
  }
  renderPresetState(key, field, disabled) {
    const current = this.displayValue(key);
    const hasDraft = this.numberDrafts.has(key);
    const matchesPreset = field.presets.some(item => item.value === current);
    const customActive = this.customFields.has(key) || hasDraft || !matchesPreset;
    if (field.customRow) field.customRow.hidden = !customActive;
    for (const item of field.presetButtons || []) {
      const active = !customActive && item.value === current;
      item.button.classList.toggle('active', active);
      item.button.setAttribute('aria-pressed', active ? 'true' : 'false');
      item.button.disabled = disabled;
      if (item.preset.labelKey) item.button.textContent = this.t(item.preset.labelKey, ...(item.preset.args || []));
    }
    if (field.customButton) {
      field.customButton.textContent = this.t('uiCustom');
      field.customButton.classList.toggle('active', customActive);
      field.customButton.setAttribute('aria-pressed', customActive ? 'true' : 'false');
      field.customButton.disabled = disabled;
    }
  }
  contextEndpoint(direction) {
    const name = this.state.directions?.[direction]?.endpoint;
    return this.state.endpoints.find(endpoint => endpoint.name === name);
  }
  contextFieldDisabled(key) {
    const direction = CONTEXT_DIRECTIONS.find(item => key === `context${titleCase(item)}MaxMessages`);
    if (!direction) return false;
    const endpoint = this.contextEndpoint(direction);
    return endpoint?.supportsContext !== true ||
      this.busy.has(`direction:${direction}`) || this.busy.has(`endpoint:delete:${endpoint?.name}`);
  }
  renderContextSupport() {
    for (const direction of CONTEXT_DIRECTIONS) {
      const note = this.id(`context-support-${direction}`);
      const endpoint = this.contextEndpoint(direction);
      const message = endpoint && !endpoint.supportsContext
        ? this.t('uiContextUnsupported', endpoint.displayName || endpoint.name) : '';
      if (note) {
        if (note.textContent !== message) note.textContent = message;
        note.hidden = !message;
      }
    }
  }
  displayValue(key) {
    const value = this.state.settings[key];
    if (key === 'contextReceiveMaxMessages' || key === 'contextSendMaxMessages') return contextMessageValue(value);
    return key === 'cacheCleanupPercentage' ? String(Number((Number(value) * 100).toFixed(6))) : String(value ?? '');
  }
  languageName(code) {
    if (code === 'auto') return this.t('uiLanguageAuto');
    try { return new Intl.DisplayNames([this.state.language || 'en'], { type: 'language' }).of(code) || code; }
    catch (_) { return code; }
  }
  option(select, value, text, group = '') {
    const option = this.node('option', '', text);
    option.value = value;
    if (group) option.dataset.group = group;
    select.append(option);
  }
  setLanguageOptions(select, key, includeCustom = false) {
    const selected = select.value;
    if (key !== 'interfaceLanguage') select.dataset.menuLayout = 'grid';
    else if (select.dataset) delete select.dataset.menuLayout;
    select.replaceChildren();
    const codes = key === 'interfaceLanguage' ? this.state.interfaceLanguages : this.state.languages;
    for (const code of codes || []) {
      if ((key === 'targetLang' || key === 'to') && code === 'auto') continue;
      this.option(select, code, key === 'interfaceLanguage' ? (INTERFACE_NAMES[code] || code) : this.languageName(code));
    }
    if (includeCustom) this.option(select, '__custom__', this.t('uiCustom'));
    if (selected && [...select.options].some(opt => opt.value === selected)) select.value = selected;
    this.syncSelect(select);
  }
  card(key, className = '', subtitleKey = '') {
    const card = this.node('section', `card ${className}`.trim());
    const header = this.node('div', 'card-header');
    const titleGroup = this.node('div', 'card-title-group');
    titleGroup.append(this.text('h2', key));
    if (subtitleKey) titleGroup.append(this.text('p', subtitleKey, 'note'));
    header.append(titleGroup);
    card.append(header);
    return card;
  }
  field(parent, key, labelKey, type, attributes = {}, noteKey, tile = false) {
    const presets = type === 'number' ? NUMBER_PRESETS[key] : null;
    if (presets) return this.presetNumberField(parent, key, labelKey, presets, attributes, noteKey);
    const wrapper = this.node('div', type === 'boolean' ? (tile ? 'switch-tile' : 'switch-row') : 'field');
    const label = this.text('label', labelKey, type === 'boolean' ? 'switch-label' : '');
    label.htmlFor = `setting-${key}`;
    const control = this.node(type === 'language' ? 'select' : 'input', type === 'boolean' ? 'switch' : '');
    control.id = `setting-${key}`;
    if (type !== 'language') control.type = type === 'boolean' ? 'checkbox' : 'number';
    for (const [attribute, value] of Object.entries(attributes)) control.setAttribute(attribute, value);
    const error = this.node('p', 'error');
    error.id = `error-${key}`;
    control.setAttribute('aria-describedby', error.id);
    const record = { control, error, type };
    if (type === 'number') {
      wrapper.append(label);
      const row = this.node('div', 'field-row');
      record.apply = this.button('uiApply', () => this.applyNumber(key), 'button-sm');
      row.append(control, record.apply);
      wrapper.append(row);
      control.addEventListener('input', () => {
        if (control.value === this.displayValue(key)) this.numberDrafts.delete(key);
        else this.numberDrafts.set(key, control.value);
        error.textContent = '';
        this.settingErrors.delete(key);
        record.apply.disabled = !this.numberDrafts.has(key);
        this.syncDirty();
      });
      control.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); this.applyNumber(key); }
      });
    } else if (type === 'boolean' && tile) {
      const main = this.node('div', 'switch-tile-main');
      main.append(label, control);
      wrapper.append(main);
      control.addEventListener('change', () => this.perform(`setting:${key}`, 'settings:set',
        { key, value: control.checked }, error));
    } else if (type === 'language') {
      wrapper.append(label, this.wrapSelect(control, `setting:${key}`));
      control.addEventListener('change', () => this.perform(`setting:${key}`, 'settings:set',
        { key, value: control.value }, error));
    } else if (type === 'boolean' && noteKey) {
      wrapper.className = 'switch-field';
      const main = this.node('div', 'switch-row');
      main.append(label, control);
      wrapper.append(main);
      control.addEventListener('change', () => this.perform(`setting:${key}`, 'settings:set',
        { key, value: control.checked }, error));
    } else {
      wrapper.append(label, control);
      control.addEventListener('change', () => this.perform(`setting:${key}`, 'settings:set',
        { key, value: type === 'boolean' ? control.checked : control.value }, error));
    }
    if (noteKey) {
      const note = this.text('p', noteKey, 'note');
      note.id = `hint-${key}`;
      control.setAttribute('aria-describedby', `${note.id} ${error.id}`);
      wrapper.append(note);
    }
    wrapper.append(error);
    this.fields.set(key, record);
    parent.append(wrapper);
    return wrapper;
  }
  presetNumberField(parent, key, labelKey, presets, attributes = {}, noteKey) {
    const wrapper = this.node('div', 'preset-card');
    const head = this.node('div', 'preset-head');
    const label = this.text('label', labelKey);
    label.htmlFor = `setting-${key}`;
    label.id = `label-${key}`;
    head.append(label);

    const bar = this.node('div', 'preset-bar');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-labelledby', label.id);

    const customRow = this.node('div', 'custom-input-row');
    const control = this.node('input');
    control.id = `setting-${key}`;
    control.type = 'number';
    for (const [attribute, value] of Object.entries(attributes)) control.setAttribute(attribute, value);

    const error = this.node('p', 'error');
    error.id = `error-${key}`;
    control.setAttribute('aria-describedby', error.id);

    const apply = this.button('uiApply', () => this.applyNumber(key), 'button-sm');
    customRow.append(control, apply);

    const presetButtons = [];
    for (const preset of presets) {
      const btn = this.node('button', 'preset-chip', preset.labelKey ? this.t(preset.labelKey, ...(preset.args || [])) : preset.text);
      btn.type = 'button';
      btn.dataset.preset = preset.value;
      btn.addEventListener('click', async () => {
        if (btn.disabled || this.busy.has(`setting:${key}`)) return;
        const payloadValue = key === 'cacheCleanupPercentage' ? Number(preset.value) / 100 : preset.value;
        this.numberDrafts.delete(key);
        this.customFields.delete(key);
        if (this.displayValue(key) === preset.value) {
          this.render();
          return;
        }
        await this.perform(`setting:${key}`, 'settings:set', { key, value: payloadValue }, error);
      });
      bar.append(btn);
      presetButtons.push({ button: btn, value: preset.value, preset });
    }

    const customBtn = this.text('button', 'uiCustom', 'preset-chip');
    customBtn.type = 'button';
    customBtn.addEventListener('click', () => {
      if (customBtn.disabled) return;
      this.customFields.add(key);
      this.render();
      control.focus();
    });
    bar.append(customBtn);

    control.addEventListener('input', () => {
      if (control.disabled) return;
      if (control.value === this.displayValue(key)) this.numberDrafts.delete(key);
      else this.numberDrafts.set(key, control.value);
      error.textContent = '';
      this.settingErrors.delete(key);
      apply.disabled = !this.numberDrafts.has(key);
      if (this.numberDrafts.has(key)) customRow.hidden = false;
      this.syncDirty();
    });
    control.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.applyNumber(key); }
    });

    wrapper.append(head, bar, customRow);
    if (noteKey) {
      const note = this.text('p', noteKey, 'note');
      note.id = `hint-${key}`;
      control.setAttribute('aria-describedby', `${note.id} ${error.id}`);
      wrapper.append(note);
    }
    wrapper.append(error);
    this.fields.set(key, { control, error, apply, type: 'number', presets, presetButtons, customButton: customBtn, customRow });
    parent.append(wrapper);
    return wrapper;
  }
  async applyNumber(key) {
    const field = this.fields.get(key);
    if (!this.numberDrafts.has(key) || field.control.disabled || this.busy.has(`setting:${key}`)) return;
    if (!field.control.reportValidity()) return;
    const input = field.control.value;
    const value = key === 'cacheCleanupPercentage' ? Number(input) / 100 : input;
    const response = await this.perform(`setting:${key}`, 'settings:set', { key, value }, field.error);
    if (response && field.control.value === input) {
      this.numberDrafts.delete(key);
      if (field.presets?.some(item => item.value === this.displayValue(key))) this.customFields.delete(key);
    }
    this.render();
  }
  buildPage() {
    const app = this.id('app');
    const header = this.node('div', 'page-header');
    const controls = this.node('div', 'header-controls');

    const logBox = this.node('div', 'header-switch');
    const logLabel = this.text('label', 'uiApiLog', 'switch-label');
    logLabel.htmlFor = 'api-log';
    const log = this.node('input', 'switch');
    log.id = 'api-log';
    log.type = 'checkbox';
    const logError = this.node('span');
    logError.hidden = true;
    log.addEventListener('change', async () => {
      const ok = await this.perform('apilog', 'apilog:toggle', {}, logError);
      if (!ok && logError.textContent) this.feedback(logError.textContent);
    });
    logBox.append(logLabel, log, logError);

    const language = this.node('div', 'interface-language');
    this.field(language, 'interfaceLanguage', 'interfaceLanguage', 'language');
    controls.append(logBox, language);
    header.append(this.text('h1', 'guiTitle'), controls);

    const cards = this.node('div', 'cards');

    const basic = this.card('basicSettings', 'full-width', 'uiBasicSectionHint');
    const basicLayout = this.node('div', 'basic-layout');
    const basicSwitches = this.node('div', 'switch-tiles');
    this.field(basicSwitches, 'enabled', 'moduleEnabled', 'boolean', {}, '', true);
    this.field(basicSwitches, 'sendMode', 'sendMode', 'boolean', {}, '', true);
    this.field(basicSwitches, 'sendPrefixOnly', 'sendPrefixOnly', 'boolean', {}, '', true);
    const languages = this.node('div', 'stack language-grid');
    this.field(languages, 'sourceLang', 'sourceLanguage', 'language');
    this.field(languages, 'targetLang', 'targetLanguage', 'language');
    this.field(languages, 'sendLang', 'sendLanguage', 'language');
    basicLayout.append(basicSwitches, languages);
    basic.append(basicLayout);

    const endpoints = this.card('endpointSettings', 'full-width', 'uiEndpointSectionHint');
    const directionList = this.node('div', 'directions-grid');
    directionList.id = 'directions';
    endpoints.append(directionList);

    const interfaces = this.card('customAiInterfaces', 'full-width', 'uiCustomInterfaceHint');
    const interfaceActions = this.node('div', 'card-actions');
    const addInterface = this.button('uiAddEndpoint', () => this.toggleAddEndpoint(), 'button-primary button-sm');
    addInterface.id = 'add-interface-btn';
    interfaceActions.append(addInterface);
    interfaces.firstElementChild.append(interfaceActions);
    const interfaceContainer = this.node('div');
    interfaceContainer.id = 'interfaces';
    interfaces.append(interfaceContainer);

    const exceptions = this.buildExceptions();
    const cache = this.buildCache();
    const context = this.buildContext();

    cards.append(basic, exceptions, endpoints, interfaces, cache, context);
    app.append(header, cards);
  }
  buildContext() {
    const context = this.card('contextSettings', 'full-width', 'uiContextSectionHint');
    const contextGrid = this.node('div', 'context-grid');
    for (const direction of CONTEXT_DIRECTIONS) {
      const key = `context${titleCase(direction)}MaxMessages`;
      const field = this.field(contextGrid, key,
        `context${titleCase(direction)}MaxMessages`, 'number', { min: 0, max: 2000, step: 1, required: '' });
      const support = this.node('p', 'note context-support');
      support.id = `context-support-${direction}`;
      support.setAttribute('role', 'status');
      this.fields.get(key).control.setAttribute('aria-describedby', `${support.id} error-${key}`);
      field.append(support);
    }
    this.field(contextGrid, 'contextIncludeOriginal', 'contextIncludeOriginal', 'boolean', {}, 'uiContextIncludeOriginalHint');
    const footer = this.node('div', 'context-footer');
    const contextStats = this.node('span', 'note');
    contextStats.id = 'context-stats';
    footer.append(contextStats);

    const historySection = this.node('div', 'context-history-section');
    historySection.id = 'context-history-section';
    const historyToggle = this.node('button', 'context-history-toggle');
    historyToggle.id = 'context-history-toggle';
    historyToggle.type = 'button';
    historyToggle.setAttribute('aria-expanded', 'false');
    historyToggle.setAttribute('aria-controls', 'context-history-panel');
    historyToggle.dataset.focus = 'context-history:toggle';
    historyToggle.append(this.svg('m6 4 4 4-4 4', 'endpoint-chevron'));
    const toggleTextWrap = this.node('div', 'context-history-toggle-text');
    toggleTextWrap.append(this.text('span', 'uiContextHistoryToggle', 'context-history-title'));
    const countBadge = this.node('span', 'badge');
    countBadge.id = 'context-history-count';
    toggleTextWrap.append(countBadge);
    historyToggle.append(toggleTextWrap);
    historyToggle.addEventListener('click', () => this.toggleContextHistory());

    const historyPanel = this.node('div', 'context-history-panel');
    historyPanel.id = 'context-history-panel';
    historyPanel.hidden = true;
    historySection.append(historyToggle, historyPanel);

    context.append(contextGrid, footer, historySection);
    return context;
  }
  formatContextChannel(channelKey) {
    if (!channelKey || channelKey === '__all__') return this.t('uiContextAllChannels');
    if (channelKey.startsWith('whisper_')) return this.t('uiContextChannelWhisper', channelKey.slice('whisper_'.length));
    if (channelKey.startsWith('private_')) return this.t('uiContextChannelPrivate', channelKey.slice('private_'.length));
    if (channelKey.startsWith('chat_')) {
      const id = Number(channelKey.slice('chat_'.length));
      const keys = { 0: 'channelSay', 1: 'channelParty', 2: 'channelGuild', 4: 'channelTrade', 27: 'channelGlobal', 32: 'channelTeam' };
      return keys[id] ? this.t(keys[id]) : this.t('uiContextChannelOther', channelKey.slice('chat_'.length));
    }
    return channelKey;
  }
  formatContextTime(timestamp) {
    if (!Number.isFinite(timestamp)) return '';
    const date = new Date(timestamp);
    const pad = value => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
  toggleContextHistory() {
    this.contextHistoryExpanded = !this.contextHistoryExpanded;
    if (this.contextHistoryExpanded) {
      this.justExpandedContextHistory = true;
      this.contextHistoryError = '';
      this.contextHistorySignature = '';
      this.renderContextHistory();
      void this.loadContextHistory({ silent: true });
    } else {
      const panel = this.id('context-history-panel');
      if (this.openSelect && panel?.contains(this.openSelect)) this.closeSelectMenu(false);
      this.contextHistorySignature = '';
      this.renderContextHistory();
    }
  }
  async loadContextHistory({ channel = this.contextHistoryChannel, page = this.contextHistoryPage, silent = false } = {}) {
    const reqId = ++this.contextHistoryRequestSeq;
    const requestedChannel = channel || '__all__';
    const requestedPage = Math.max(1, Number(page) || 1);
    const focusKey = this.id('context-history-panel')?.contains(this.document.activeElement)
      ? this.document.activeElement?.dataset?.focus : null;
    this.busy.add('context:history');
    if (!silent) this.contextHistoryError = '';
    this.renderContextHistory();
    try {
      const response = await this.request('context:history', {
        channel: requestedChannel,
        page: requestedPage,
        pageSize: 20
      });
      if (reqId !== this.contextHistoryRequestSeq) return null;
      this.contextHistoryData = response.data || null;
      if (this.contextHistoryData) {
        this.contextHistoryChannel = this.contextHistoryData.channel || '__all__';
        this.contextHistoryPage = this.contextHistoryData.page || 1;
        this.contextHistoryRevision = this.contextHistoryData.revision ?? null;
      }
      this.contextHistoryError = '';
      return response;
    } catch (failure) {
      if (reqId !== this.contextHistoryRequestSeq) return null;
      this.contextHistoryError = failure.message;
      return null;
    } finally {
      if (reqId === this.contextHistoryRequestSeq) {
        this.busy.delete('context:history');
        this.renderContextHistory();
        this.restoreContextHistoryFocus(focusKey);
      }
    }
  }
  restoreContextHistoryFocus(focusKey) {
    if (!focusKey || !this.contextHistoryExpanded || this.confirmation ||
      this.document.activeElement !== this.document.body) return;
    const panel = this.id('context-history-panel');
    if (!panel || panel.hidden) return;
    const control = [...panel.querySelectorAll('[data-focus]')]
      .find(element => element.dataset.focus === focusKey && !element.disabled)
      || this.id('context-history-refresh');
    if (control && !control.disabled) control.focus();
  }
  async clearContextHistory() {
    if (this.busy.has('context:clear')) return;
    const focusKey = this.id('context-history-panel')?.contains(this.document.activeElement)
      ? this.document.activeElement?.dataset?.focus : null;
    const channel = this.contextHistoryChannel || '__all__';
    const label = this.formatContextChannel(channel);
    if (!await this.confirm('uiContextClearTitle', this.t('uiContextClearBody', label), 'uiContextClear')) return;
    const errorNode = this.id('context-history-error');
    const response = await this.perform('context:clear', 'context:clear', { channel }, errorNode, true);
    if (response) {
      await this.loadContextHistory({ channel: channel === '__all__' ? '__all__' : this.contextHistoryChannel, page: 1 });
      this.restoreContextHistoryFocus(focusKey);
    } else if (errorNode?.textContent) {
      this.contextHistoryError = errorNode.textContent;
      this.renderContextHistory();
    }
  }
  renderContextHistory() {
    const section = this.id('context-history-section');
    const toggle = this.id('context-history-toggle');
    const panel = this.id('context-history-panel');
    const countBadge = this.id('context-history-count');
    if (!section || !toggle || !panel || !countBadge) return;

    const totalMessages = this.state.context?.totalMessages ?? 0;
    countBadge.textContent = this.t('uiContextHistoryCount', totalMessages);
    section.classList.toggle('expanded', this.contextHistoryExpanded);
    toggle.setAttribute('aria-expanded', this.contextHistoryExpanded ? 'true' : 'false');
    panel.hidden = !this.contextHistoryExpanded;
    if (!this.contextHistoryExpanded) return;

    const data = this.contextHistoryData;
    const busyHistory = this.busy.has('context:history');
    const busyClear = this.busy.has('context:clear');
    const busy = busyHistory || busyClear;
    const signature = JSON.stringify({
      language: this.state.language,
      expanded: this.contextHistoryExpanded,
      channel: this.contextHistoryChannel,
      page: this.contextHistoryPage,
      includeOriginal: this.state.settings.contextIncludeOriginal !== false,
      busyHistory,
      busyClear,
      error: this.contextHistoryError,
      data
    });
    if (signature === this.contextHistorySignature) return;
    this.contextHistorySignature = signature;

    const focus = this.document.activeElement;
    const focusKey = panel.contains(focus) ? focus.dataset?.focus : null;
    if (this.openSelect && panel.contains(this.openSelect)) this.closeSelectMenu(false);
    panel.replaceChildren();
    panel.classList.toggle('entering', Boolean(this.justExpandedContextHistory));
    this.justExpandedContextHistory = false;

    if (!data && busyHistory) {
      panel.append(this.text('p', 'uiLoading', 'note'));
      return;
    }

    const channels = Array.isArray(data?.channels) ? data.channels : [];
    const totalAll = channels.reduce((sum, item) => sum + (item.count || 0), 0);
    const items = Array.isArray(data?.items) ? data.items : [];
    const currentChannel = data?.channel || '__all__';
    const currentPage = data?.page || 1;
    const totalPages = data?.totalPages || 1;

    const toolbar = this.node('div', 'context-history-toolbar');
    const channelField = this.node('div', 'context-history-select');
    const channelSelect = this.node('select');
    channelSelect.id = 'context-history-channel';
    this.option(channelSelect, '__all__', `${this.t('uiContextAllChannels')} (${totalAll})`);
    for (const ch of channels) {
      this.option(channelSelect, ch.key, `${this.formatContextChannel(ch.key)} (${ch.count})`);
    }
    channelSelect.value = currentChannel;
    channelSelect.disabled = busy;
    channelSelect.addEventListener('change', () => {
      void this.loadContextHistory({ channel: channelSelect.value, page: 1 });
    });
    channelField.append(this.wrapSelect(channelSelect, 'context-history:channel'));

    const actions = this.node('div', 'context-history-actions');
    const refreshBtn = this.button('uiRefresh', () => { void this.loadContextHistory(); }, 'button-sm');
    refreshBtn.id = 'context-history-refresh';
    refreshBtn.dataset.focus = 'context-history:refresh';
    refreshBtn.disabled = busy;
    const clearBtn = this.button('uiContextClear', () => { void this.clearContextHistory(); }, 'button-sm button-danger');
    clearBtn.id = 'context-history-clear';
    clearBtn.dataset.focus = 'context-history:clear';
    clearBtn.disabled = busy || (data?.total || 0) === 0;
    actions.append(refreshBtn, clearBtn);
    toolbar.append(channelField, actions);
    panel.append(toolbar);

    const errorNode = this.node('p', 'error', this.contextHistoryError || '');
    errorNode.id = 'context-history-error';
    panel.append(errorNode);

    const list = this.node('div', 'context-history-list');
    list.id = 'context-history-list';
    if (!items.length) {
      list.append(this.text('p', 'uiContextHistoryEmpty', 'note context-history-empty'));
    } else {
      for (const item of items) {
        const row = this.node('article', 'context-history-item');
        const header = this.node('div', 'context-history-item-header');
        const meta = this.node('div', 'context-history-meta');
        meta.append(
          this.node('span', 'badge', this.formatContextChannel(item.channelKey)),
          this.node('span', 'context-history-sender', item.name || this.t('uiUnknownSender')),
          this.node('span', `badge ${item.isOwn ? 'context-dir-own' : ''}`.trim(),
            this.t(item.isOwn ? 'uiContextDirectionOwn' : 'uiContextDirectionReceive'))
        );
        header.append(meta, this.node('span', 'context-history-time', this.formatContextTime(item.timestamp)));
        row.append(header);

        if (item.originalMessage) {
          const pair = this.node('div', 'context-history-pair');
          for (const [labelKey, content] of [['uiOriginal', item.originalMessage], ['uiTranslated', item.message]]) {
            const col = this.node('div');
            col.append(this.text('p', labelKey, 'result-label'), this.node('p', 'context-history-text', content || ''));
            pair.append(col);
          }
          row.append(pair);
        } else {
          row.append(this.node('p', 'context-history-single context-history-text', item.message || ''));
        }
        list.append(row);
      }
    }
    panel.append(list);

    if (totalPages > 1) {
      const pager = this.node('div', 'model-pagination');
      pager.id = 'context-history-pager';
      const prevBtn = this.button('prevPage', () => { void this.loadContextHistory({ page: currentPage - 1 }); }, 'button-sm');
      prevBtn.id = 'context-history-prev';
      prevBtn.dataset.focus = 'context-history:prev';
      prevBtn.disabled = busy || currentPage <= 1;
      const nextBtn = this.button('nextPage', () => { void this.loadContextHistory({ page: currentPage + 1 }); }, 'button-sm');
      nextBtn.id = 'context-history-next';
      nextBtn.dataset.focus = 'context-history:next';
      nextBtn.disabled = busy || currentPage >= totalPages;
      pager.append(prevBtn, this.node('span', 'note', this.t('pageInfo', currentPage, totalPages)), nextBtn);
      panel.append(pager);
    }

    if (focusKey && !this.confirmation) {
      const target = [...panel.querySelectorAll('[data-focus]')].find(element => element.dataset.focus === focusKey);
      if (target && !target.disabled) target.focus();
    }
  }
  renderDirections() {
    const signature = JSON.stringify({
      language: this.state.language,
      directions: this.state.directions,
      endpoints: this.state.endpoints.map(endpoint => [endpoint.name, endpoint.displayName, endpoint.providerId, endpoint.translationType, endpoint.supportsContext, endpoint.supportsModels, endpoint.models]),
      thinking: DIRECTIONS.map(direction => this.state.settings[`thinking${titleCase(direction)}Mode`]),
      errors: [this.directionErrors, [...this.settingErrors]],
      busy: [...this.busy].filter(key => key.startsWith('direction:') || key.startsWith('setting:thinking') ||
        key.startsWith('setting:context')),
      testing: [...this.testing].filter(key => key.startsWith('direction:')),
      results: DIRECTIONS.map(direction => this.testResults.get(testKeyForDirection(direction)) || null)
    });
    if (signature === this.directionSignature) return;
    this.directionSignature = signature;
    const container = this.id('directions');
    const active = this.document.activeElement;
    const focusId = container.contains(active) ? active.id : null;
    const focusKey = container.contains(active) ? active.dataset?.focus : null;
    if (this.openSelect && container.contains(this.openSelect)) this.closeSelectMenu(false);
    container.replaceChildren();
    const orderedEndpoints = this.state.endpoints.slice().sort((a, b) => endpointOrder(a) - endpointOrder(b));
    for (const direction of DIRECTIONS) {
      const config = this.state.directions?.[direction] || {};
      const endpoint = this.state.endpoints.find(item => item.name === config.endpoint);
      const thinkingControl = config.thinkingControl;
      const section = this.node('div', 'direction');
      section.dataset.direction = direction;

      const header = this.node('div', 'direction-header');
      header.append(this.text('h3', `${direction}Config`));

      const controls = this.node('div', 'direction-controls');
      const endpointField = this.node('div', 'field');
      const endpointLabel = this.text('label', `${direction}Endpoint`);
      endpointLabel.htmlFor = `endpoint-${direction}`;
      const endpointSelect = this.node('select');
      endpointSelect.id = `endpoint-${direction}`;
      const contextBusy = direction !== 'fallback' && this.busy.has(`setting:context${titleCase(direction)}MaxMessages`);
      for (const item of orderedEndpoints) {
        this.option(endpointSelect, item.name, item.displayName || item.name,
          this.t(item.translationType === 'traditional' ? 'uiTraditionalTranslation' : 'uiAiTranslation'));
      }
      endpointSelect.value = config.endpoint || '';
      endpointSelect.disabled = this.busy.has(`direction:${direction}`) || contextBusy;
      const error = this.node('p', 'error');
      error.id = `direction-error-${direction}`;
      endpointSelect.setAttribute('aria-describedby', error.id);
      endpointSelect.addEventListener('change', () => {
        const chosen = this.state.endpoints.find(item => item.name === endpointSelect.value);
        this.testResults.delete(testKeyForDirection(direction));
        this.selectEndpoint(direction, chosen, chosen?.name === config.endpoint ? config.model : undefined, error);
      });
      endpointField.append(endpointLabel, this.wrapSelect(endpointSelect, `endpoint:${direction}`));
      controls.append(endpointField);

      if (endpoint?.supportsModels) {
        const modelField = this.node('div', 'field');
        const modelLabel = this.text('label', `${direction}Model`);
        modelLabel.htmlFor = `model-${direction}`;
        const modelSelect = this.node('select');
        modelSelect.id = `model-${direction}`;
        const models = [...(endpoint.models || [])];
        if (config.model && !models.includes(config.model)) models.unshift(config.model);
        if (!models.length) this.option(modelSelect, '', this.t('noModels'));
        for (const model of models) this.option(modelSelect, model, model);
        modelSelect.value = config.model || '';
        modelSelect.disabled = this.busy.has(`direction:${direction}`) || contextBusy || !models.length;
        modelSelect.setAttribute('aria-describedby', error.id);
        modelSelect.addEventListener('change', () => {
          this.testResults.delete(testKeyForDirection(direction));
          this.selectEndpoint(direction, endpoint, modelSelect.value, error);
        });
        modelField.append(modelLabel, this.wrapSelect(modelSelect, `model:${direction}`));
        controls.append(modelField);
      } else {
        controls.append(this.text('div', 'uiNoModelNeeded', 'direction-placeholder'));
      }

      section.append(header, controls);

      if (thinkingControl?.matched) {
        const row = this.node('div', 'thinking-row');
        const key = `thinking${titleCase(direction)}Mode`;
        const label = this.text('label', 'thinkingLabel');
        label.htmlFor = `setting-${key}`;
        const select = this.node('select');
        select.id = `setting-${key}`;
        select.setAttribute('aria-describedby', error.id);
        for (const value of thinkingControl.options) {
          this.option(select, value, ['default', 'off', 'on'].includes(value) ? this.t(`thinkingMode_${value}`) : value);
        }
        select.value = thinkingControl.effectiveMode;
        select.disabled = this.busy.has(`setting:${key}`) || thinkingControl.options.length <= 1;
        select.addEventListener('change', () => this.perform(`setting:${key}`, 'settings:set', { key, value: select.value }, error));
        row.append(label, this.wrapSelect(select, `thinking:${direction}`));
        section.append(row, this.text('p', 'uiThinkingDefaultNote', 'note'));
        if (thinkingControl.note) section.append(this.text('p', thinkingControl.note, 'note'));
      } else if (thinkingControl?.note) {
        section.append(this.text('p', thinkingControl.note, 'note'));
      }

      const footer = this.node('div', 'direction-footer');
      const statusWrap = this.node('div', 'direction-status');
      const dirTestKey = testKeyForDirection(direction);
      const testResult = this.testResults.get(dirTestKey);
      if (config.errorType && !config.usedFallback) {
        statusWrap.append(this.statusBadge('error', `${this.t('errorStatus')}: ${config.errorType}`));
      } else if (config.usedFallback) {
        statusWrap.append(this.statusBadge('warning', this.t('uiFallbackUsed', config.fallbackModel || this.state.directions?.fallback?.displayName || '')));
      } else if (testResult) {
        statusWrap.append(this.testBadge(testResult));
      } else if (direction !== 'fallback') {
        statusWrap.append(this.statusBadge('neutral', this.t('uiNoError')));
      } else {
        statusWrap.append(this.statusBadge('neutral', this.t('uiFallbackHint')));
      }
      const isTesting = this.testing.has(dirTestKey);
      const testBtn = this.button(isTesting ? 'uiTesting' : 'uiTest', () => {
        this.runEndpointTest(dirTestKey, {
          name: config.endpoint,
          model: endpoint?.supportsModels ? (config.model || '') : '',
          direction
        });
      }, 'button-sm');
      testBtn.disabled = isTesting || !config.endpoint || (endpoint?.supportsModels && !config.model);
      footer.append(statusWrap, testBtn);
      section.append(footer);

      if (this.directionErrors?.[direction]) error.textContent = this.directionErrors[direction];
      const thinkingError = this.settingErrors.get(`thinking${titleCase(direction)}Mode`);
      if (thinkingControl?.matched && thinkingError) error.textContent = thinkingError;
      section.append(error);
      container.append(section);
    }
    if (!this.confirmation) {
      if (focusId) this.id(focusId)?.focus();
      else if (focusKey) container.querySelector(`[data-focus="${focusKey}"]`)?.focus();
    }
  }
  async toggleAddEndpoint() {
    if (this.addingEndpoint) {
      await this.cancelAddEndpoint();
      return;
    }
    this.addingEndpoint = true;
    this.justOpenedAddPanel = true;
    this.addDraft = { provider: 'custom', name: '', url: '', key: '', type: 'ai' };
    this.addError = '';
    this.syncDirty();
    this.renderInterfaces();
    this.id('draft-name')?.focus();
  }
  async cancelAddEndpoint() {
    if (!this.addingEndpoint) return;
    if (this.addDraftDirty() && !await this.confirm('uiDiscardTitle', this.t('uiDiscardBody'), 'uiDiscard')) return;
    this.addingEndpoint = false;
    this.addDraft = null;
    this.addError = '';
    this.syncDirty();
    this.renderInterfaces();
  }
  uniqueEndpointName(baseName) {
    if (!baseName) return '';
    const existing = new Set(this.state.endpoints.map(item => item.name));
    if (!existing.has(baseName)) return baseName;
    let index = 2;
    while (existing.has(`${baseName}-${index}`)) index++;
    return `${baseName}-${index}`;
  }
  renderAddEndpointPanel(container) {
    const panel = this.node('form', this.justOpenedAddPanel ? 'add-endpoint-panel entering' : 'add-endpoint-panel');
    panel.id = 'add-endpoint-panel';
    const header = this.node('div', 'add-endpoint-header');
    header.append(this.text('h3', 'uiAddEndpoint'));
    const cancel = this.button('uiCancel', () => this.cancelAddEndpoint(), 'button-quiet button-sm');
    cancel.disabled = this.busy.has('add-endpoint');
    header.append(cancel);
    panel.append(header);

    const grid = this.node('div', 'add-endpoint-grid');
    const presetField = this.node('div', 'field');
    const presetLabel = this.text('label', 'uiProviderPreset');
    presetLabel.htmlFor = 'draft-provider';
    const presetSelect = this.node('select');
    presetSelect.id = 'draft-provider';
    for (const preset of PROVIDER_PRESETS) {
      this.option(presetSelect, preset.id, preset.id === 'custom' ? this.t('uiProviderCustom') : preset.label);
    }
    presetSelect.value = this.addDraft.provider || 'custom';
    presetSelect.disabled = this.busy.has('add-endpoint');
    presetSelect.addEventListener('change', () => {
      const chosen = PROVIDER_PRESETS.find(item => item.id === presetSelect.value) || PROVIDER_PRESETS[0];
      const previous = PROVIDER_PRESETS.find(item => item.id === this.addDraft.provider) || PROVIDER_PRESETS[0];
      this.addDraft.provider = chosen.id;
      this.addDraft.type = chosen.type || 'ai';
      if (chosen.id === 'custom') {
        if (previous.id !== 'custom') {
          if (this.addDraft.url === previous.url) this.addDraft.url = '';
          if (this.addDraft.name === previous.name || this.addDraft.name.startsWith(`${previous.name}-`)) this.addDraft.name = '';
        }
      } else {
        this.addDraft.name = this.uniqueEndpointName(chosen.name);
        this.addDraft.url = chosen.url;
      }
      this.addError = '';
      this.syncDirty();
      this.renderInterfaces();
    });
    presetField.append(presetLabel, this.wrapSelect(presetSelect, 'add:provider'));
    grid.append(presetField);

    const draftField = (key, labelKey, type = 'text') => {
      const field = this.node('div', 'field');
      const label = this.text('label', labelKey);
      label.htmlFor = `draft-${key}`;
      const input = this.node('input');
      input.id = `draft-${key}`;
      input.type = type;
      input.required = true;
      input.value = this.addDraft[key] || '';
      input.disabled = this.busy.has('add-endpoint');
      input.dataset.focus = `add:${key}`;
      input.setAttribute('aria-describedby', 'add-endpoint-error');
      input.addEventListener('input', () => {
        this.addDraft[key] = input.value;
        this.addError = '';
        const err = this.id('add-endpoint-error');
        if (err) err.textContent = '';
        this.syncDirty();
      });
      field.append(label, input);
      if (key === 'url') {
        const hint = this.text('p', this.addDraft.type === 'deepl' ? 'uiDeepLApiBaseUrlHint' : 'uiApiBaseUrlHint', 'note');
        hint.id = 'hint-endpoint-url';
        input.setAttribute('aria-describedby', `${hint.id} add-endpoint-error`);
        field.append(hint);
      }
      grid.append(field);
    };
    draftField('name', 'uiEndpointName', 'text');
    draftField('url', 'uiEndpointUrl', 'url');
    draftField('key', 'uiApiKey', 'password');
    panel.append(grid);

    const err = this.node('p', 'error', this.addError);
    err.id = 'add-endpoint-error';
    const actions = this.node('div', 'add-endpoint-actions');
    const save = this.button('uiAddEndpoint', () => {}, 'button-primary button-sm');
    save.type = 'submit';
    save.disabled = this.busy.has('add-endpoint');
    actions.append(save);
    panel.append(err, actions);

    panel.addEventListener('submit', async event => {
      event.preventDefault();
      if (this.busy.has('add-endpoint')) return;
      const draft = this.addDraft;
      const payload = { name: draft.name, url: draft.url, key: draft.key };
      if (draft.type === 'deepl') payload.type = 'deepl';
      const response = await this.perform('add-endpoint', 'endpoint:add', payload, err);
      if (response) {
        const createdName = response.data?.name || draft.name.trim();
        this.addingEndpoint = false;
        this.addDraft = null;
        this.addError = '';
        if (createdName) this.expandedEndpoints.add(createdName);
        this.syncDirty();
        this.renderInterfaces();
      } else {
        this.addError = err.textContent;
        this.renderInterfaces();
      }
    });
    container.append(panel);
  }
  getEndpointDraft(endpoint) {
    let draft = this.endpointDrafts.get(endpoint.name);
    if (!draft) {
      draft = { manual: '', key: '' };
      this.endpointDrafts.set(endpoint.name, draft);
    }
    return draft;
  }
  endpointBusy(name) {
    return this.busy.has(`endpoint:fetch:${name}`) || this.busy.has(`endpoint:mutate:${name}`) || this.busy.has(`endpoint:delete:${name}`);
  }
  renderInterfaces() {
    const customEndpoints = this.state.endpoints.filter(item => !item.builtin);
    const endpointNames = new Set(customEndpoints.map(item => item.name));
    for (const collection of [this.expandedEndpoints, this.endpointDrafts, this.endpointQueries, this.endpointPages, this.endpointErrors]) {
      for (const name of collection.keys()) {
        if (!endpointNames.has(name)) collection.delete(name);
      }
    }
    const signature = JSON.stringify({
      language: this.state.language,
      endpoints: customEndpoints,
      adding: this.addingEndpoint,
      addProvider: this.addDraft?.provider || '',
      addBusy: this.busy.has('add-endpoint'),
      addError: this.addError,
      expanded: [...this.expandedEndpoints],
      queries: [...this.endpointQueries],
      pages: [...this.endpointPages],
      errors: [...this.endpointErrors],
      busy: [...this.busy].filter(key => key.startsWith('endpoint:')),
      testing: [...this.testing].filter(key => key.startsWith('endpoint:') || key.startsWith('model:') || key.startsWith('manual:')),
      results: [...this.testResults]
    });
    if (signature === this.interfaceSignature) return;
    this.interfaceSignature = signature;

    const container = this.id('interfaces');
    if (!container) return;
    const focus = this.document.activeElement;
    const focusKey = container.contains(focus) ? focus.dataset?.focus : null;
    const selection = focusKey && typeof focus.selectionStart === 'number' ? [focus.selectionStart, focus.selectionEnd] : null;
    if (this.openSelect && container.contains(this.openSelect)) this.closeSelectMenu(false);
    container.replaceChildren();

    const addButton = this.id('add-interface-btn');
    if (addButton) addButton.disabled = this.busy.has('add-endpoint');

    if (this.addingEndpoint && this.addDraft) {
      this.renderAddEndpointPanel(container);
    }

    const list = this.node('div', 'interface-accordion');
    if (!customEndpoints.length) {
      if (!this.addingEndpoint) {
        const empty = this.node('div', 'empty-state-tile');
        empty.append(this.text('p', 'noEndpointsConfigured', 'note'));
        list.append(empty);
      }
      container.append(list);
    } else {
      for (const endpoint of customEndpoints) {
        list.append(this.createEndpointAccordionCard(endpoint));
      }
      container.append(list);
    }

    if (focusKey && !this.confirmation) {
      const target = [...container.querySelectorAll('[data-focus]')].find(el => el.dataset.focus === focusKey);
      if (target && !target.disabled) {
        target.focus();
        if (selection && target.setSelectionRange) target.setSelectionRange(...selection);
      }
    }
    this.justOpenedAddPanel = false;
    this.justExpandedEndpoint = null;
  }
  defaultModelForEndpoint(endpoint) {
    if (!endpoint?.supportsModels) return '';
    for (const direction of DIRECTIONS) {
      const cfg = this.state.directions?.[direction];
      if (cfg?.endpoint === endpoint.name && cfg.model) return cfg.model;
    }
    return endpoint.models?.[0] || '';
  }
  createEndpointAccordionCard(endpoint) {
    const expanded = this.expandedEndpoints.has(endpoint.name);
    const busy = this.endpointBusy(endpoint.name);
    const card = this.node('div', expanded ? 'endpoint-card expanded' : 'endpoint-card');
    card.dataset.endpoint = endpoint.name;

    const header = this.node('div', 'endpoint-card-header');
    const toggle = this.node('button', 'endpoint-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    toggle.dataset.focus = `ep:${endpoint.name}:toggle`;
    toggle.append(this.svg('m6 4 4 4-4 4', 'endpoint-chevron'));

    const summary = this.node('div', 'endpoint-summary');
    const nameLine = this.node('div', 'interface-name-line');
    nameLine.append(this.node('span', 'interface-name', endpoint.displayName || endpoint.name));
    nameLine.append(this.statusBadge(endpoint.hasKey ? 'success' : 'warning', this.t(endpoint.hasKey ? 'uiKeyConfigured' : 'uiKeyMissing')));
    if (endpoint.supportsModels) nameLine.append(this.node('span', 'badge', `${(endpoint.models || []).length} ${this.t('models')}`));
    if (endpoint.translationType === 'traditional') nameLine.append(this.text('span', 'uiTraditionalTranslation', 'badge'));
    const epTestKey = testKeyForEndpoint(endpoint.name);
    const badge = this.testBadge(this.testResults.get(epTestKey));
    if (badge) nameLine.append(badge);
    summary.append(nameLine, this.node('p', 'interface-sub', endpoint.url));
    toggle.append(summary);
    toggle.addEventListener('click', () => {
      if (this.expandedEndpoints.has(endpoint.name)) this.expandedEndpoints.delete(endpoint.name);
      else {
        this.expandedEndpoints.add(endpoint.name);
        this.justExpandedEndpoint = endpoint.name;
      }
      this.renderInterfaces();
    });

    const actions = this.node('div', 'endpoint-card-actions');
    const isTesting = this.testing.has(epTestKey);
    const testBtn = this.button(isTesting ? 'uiTesting' : 'uiTest', () => {
      this.runEndpointTest(epTestKey, { name: endpoint.name, model: this.defaultModelForEndpoint(endpoint) }, null, endpoint.name);
    }, 'button-sm');
    testBtn.disabled = isTesting || busy;
    const delBtn = this.button('deleteEndpoint', () => this.deleteEndpoint(endpoint), 'button-sm button-danger');
    delBtn.disabled = busy;
    actions.append(testBtn, delBtn);
    header.append(toggle, actions);
    card.append(header);

    if (expanded) {
      const details = this.createEndpointDetails(endpoint, busy);
      if (this.justExpandedEndpoint === endpoint.name) details.classList.add('entering');
      card.append(details);
    }
    return card;
  }
  createEndpointDetails(endpoint, busy) {
    const details = this.node('div', 'endpoint-details');
    const draft = this.getEndpointDraft(endpoint);
    const query = this.endpointQueries.get(endpoint.name) || '';
    const pages = this.endpointPages.get(endpoint.name) || { saved: 1, remote: 1 };
    const errorNode = this.node('p', 'error', this.endpointErrors.get(endpoint.name) || '');
    errorNode.dataset.endpointError = endpoint.name;

    const keyForm = this.node('form', 'endpoint-key-form');
    const keyHead = this.node('div', 'endpoint-key-head');
    const keyLabel = this.text('label', 'uiApiKey');
    keyHead.append(keyLabel);
    if (endpoint.hasKey && endpoint.maskedKey) {
      keyHead.append(this.node('span', 'badge key-mask-badge', endpoint.maskedKey));
    } else {
      keyHead.append(this.statusBadge(endpoint.hasKey ? 'success' : 'warning', this.t(endpoint.hasKey ? 'uiKeyConfigured' : 'uiKeyMissing')));
    }
    const keyRow = this.node('div', 'model-form-row');
    const keyField = this.node('div', 'field');
    const keyInput = this.node('input', endpoint.hasKey ? 'endpoint-key-input has-key' : 'endpoint-key-input');
    keyInput.type = 'password';
    keyInput.setAttribute('aria-label', this.t('uiApiKey'));
    keyInput.required = true;
    keyInput.autocomplete = 'new-password';
    keyInput.placeholder = endpoint.hasKey ? (endpoint.maskedKey || '••••••••') : this.t('uiKeyMissing');
    keyInput.value = draft.key;
    keyInput.disabled = busy;
    keyInput.dataset.focus = `ep:${endpoint.name}:key`;
    keyInput.addEventListener('input', () => {
      draft.key = keyInput.value;
      this.endpointErrors.delete(endpoint.name);
      errorNode.textContent = '';
      this.syncDirty();
    });
    keyField.append(keyInput);
    const saveKeyBtn = this.button('uiSave', () => {}, 'button-sm button-primary');
    saveKeyBtn.type = 'submit';
    saveKeyBtn.disabled = busy;
    keyRow.append(keyField, saveKeyBtn);
    keyForm.append(keyHead, keyRow);
    keyForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const ok = await this.runEndpointMutation(endpoint.name, 'mutate', 'endpoint:update', { name: endpoint.name, key: keyInput.value }, errorNode);
      if (ok) {
        draft.key = '';
        this.interfaceSignature = '';
        this.syncDirty();
        this.renderInterfaces();
      }
    });
    details.append(keyForm);
    if (endpoint.type === 'deepl') details.append(this.text('p', 'uiDeepLApiBaseUrlHint', 'note'));
    if (!endpoint.supportsModels) {
      details.append(errorNode);
      return details;
    }

    const toolbar = this.node('div', 'endpoint-toolbar');
    const searchField = this.node('div', 'field');
    const searchLabel = this.text('label', 'uiSearchModels');
    const searchInput = this.node('input');
    searchInput.type = 'search';
    searchInput.setAttribute('aria-label', this.t('uiSearchModels'));
    searchInput.value = query;
    searchInput.disabled = busy;
    searchInput.dataset.focus = `ep:${endpoint.name}:query`;
    searchInput.addEventListener('input', () => {
      this.endpointQueries.set(endpoint.name, searchInput.value);
      this.endpointPages.set(endpoint.name, { saved: 1, remote: 1 });
      this.renderInterfaces();
    });
    searchField.append(searchLabel, searchInput);
    const fetchBtn = this.button('fetchModels', () => this.runEndpointMutation(endpoint.name, 'fetch', 'models:fetch', { name: endpoint.name }, errorNode), 'button-sm');
    fetchBtn.disabled = busy;
    toolbar.append(searchField, fetchBtn);
    details.append(toolbar);

    const savedSection = this.node('div', 'model-section');
    savedSection.append(this.text('h3', 'addedModels', 'section-label'));
    this.renderPagedModels(savedSection, endpoint, endpoint.models || [], true, query, pages, busy, errorNode);
    details.append(savedSection);

    const manualForm = this.node('form', 'model-form');
    const manualRow = this.node('div', 'model-form-row');
    const manualField = this.node('div', 'field');
    const manualLabel = this.text('label', 'uiModelId');
    const manualInput = this.node('input');
    manualInput.type = 'text';
    manualInput.setAttribute('aria-label', this.t('uiModelId'));
    manualInput.required = true;
    manualInput.value = draft.manual;
    manualInput.disabled = busy;
    manualInput.dataset.focus = `ep:${endpoint.name}:manual`;
    manualInput.addEventListener('input', () => {
      draft.manual = manualInput.value;
      this.clearTestResult(`manual:${endpoint.name}`);
      this.endpointErrors.delete(endpoint.name);
      errorNode.textContent = '';
      this.syncDirty();
      this.renderInterfaces();
    });
    manualField.append(manualLabel, manualInput);

    const manualActions = this.node('div', 'model-form-actions');
    const addBtn = this.button('addModel', () => {}, 'button-sm button-primary');
    addBtn.type = 'submit';
    addBtn.disabled = busy;
    const manualKey = `manual:${endpoint.name}`;
    const manualTesting = this.testing.has(manualKey);
    const testManual = this.button(manualTesting ? 'uiTesting' : 'uiTest', () => {
      if (!manualInput.reportValidity()) return;
      this.runEndpointTest(manualKey, { name: endpoint.name, model: manualInput.value.trim() }, errorNode, endpoint.name);
    }, 'button-sm');
    testManual.disabled = busy || manualTesting;
    manualActions.append(addBtn, testManual);
    manualRow.append(manualField, manualActions);
    manualForm.append(manualRow);
    const manualBadge = this.testBadge(this.testResults.get(manualKey));
    if (manualBadge) manualForm.append(manualBadge);
    manualForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const ok = await this.runEndpointMutation(endpoint.name, 'mutate', 'models:add', { name: endpoint.name, model: manualInput.value }, errorNode);
      if (ok) {
        this.clearTestResult(manualKey);
        draft.manual = '';
        this.interfaceSignature = '';
        this.syncDirty();
        this.renderInterfaces();
      }
    });
    details.append(manualForm);

    const remoteSection = this.node('div', 'model-section');
    remoteSection.append(this.text('h3', 'remoteModels', 'section-label'));
    const remote = (endpoint.remoteModels || []).filter(model => !endpoint.models.includes(model));
    this.renderPagedModels(remoteSection, endpoint, remote, false, query, pages, busy, errorNode);
    details.append(remoteSection, errorNode);
    return details;
  }
  renderPagedModels(parent, endpoint, models, saved, queryText, pages, busy, errorNode) {
    const query = queryText.trim().toLowerCase();
    const filtered = query ? models.filter(model => model.toLowerCase().includes(query)) : models;
    const kind = saved ? 'saved' : 'remote';
    const total = Math.max(1, Math.ceil(filtered.length / 50));
    const page = Math.min(total, Math.max(1, pages[kind] || 1));
    if (pages[kind] !== page && this.endpointPages.has(endpoint.name)) {
      pages[kind] = page;
      this.endpointPages.set(endpoint.name, { ...pages });
    }

    if (!filtered.length) {
      parent.append(this.text('p', saved ? 'noModels' : 'uiRemoteModelsEmpty', 'note'));
      return;
    }
    const list = this.node('div', 'model-list');
    list.dataset.modelList = kind;
    for (const model of filtered.slice((page - 1) * 50, page * 50)) {
      this.renderModelRow(list, endpoint, model, saved, busy, errorNode);
    }
    parent.append(list);

    if (filtered.length <= 50) return;
    const pager = this.node('div', 'model-pagination');
    pager.dataset.modelPager = kind;
    const previous = this.button('prevPage', () => {
      pages[kind] = page - 1;
      this.endpointPages.set(endpoint.name, { ...pages });
      this.renderInterfaces();
    }, 'button-sm');
    const next = this.button('nextPage', () => {
      pages[kind] = page + 1;
      this.endpointPages.set(endpoint.name, { ...pages });
      this.renderInterfaces();
    }, 'button-sm');
    previous.dataset.focus = `ep:${endpoint.name}:${kind}:prev`;
    next.dataset.focus = `ep:${endpoint.name}:${kind}:next`;
    previous.disabled = busy || page === 1;
    next.disabled = busy || page === total;
    pager.append(previous, this.node('span', 'note', this.t('pageInfo', page, total)), next);
    parent.append(pager);
  }
  renderModelRow(list, endpoint, model, saved, busy, errorNode) {
    const row = this.node('div', 'model-item');
    row.dataset.model = model;
    const description = this.node('div', 'item-description');
    const nameLine = this.node('div', 'item-name-line');
    nameLine.append(this.node('p', 'item-name', model));
    const modelTestKey = testKeyForModel(endpoint.name, model);
    const badge = this.testBadge(this.testResults.get(modelTestKey));
    if (badge) nameLine.append(badge);
    description.append(nameLine);

    const actions = this.node('div', 'item-actions');
    const isTesting = this.testing.has(modelTestKey);
    const testBtn = this.button(isTesting ? 'uiTesting' : 'uiTest', () => {
      this.runEndpointTest(modelTestKey, { name: endpoint.name, model }, errorNode, endpoint.name);
    }, 'button-sm');
    testBtn.disabled = busy || isTesting;
    actions.append(testBtn);

    if (saved) {
      const delBtn = this.button('deleteEndpoint', async () => {
        const used = DIRECTIONS.filter(direction => {
          const selection = this.state.directions?.[direction];
          return selection?.endpoint === endpoint.name && selection.model === model;
        });
        const body = [this.t('uiDeleteModelBody', model, endpoint.displayName || endpoint.name), ...(used.length ? [this.t('uiModelInUse', used.map(direction => this.t(`${direction}Config`)).join(', '))] : [])].join('\n\n');
        if (await this.confirm('uiDeleteModelTitle', body, 'deleteEndpoint')) {
          await this.runEndpointMutation(endpoint.name, 'mutate', 'models:delete', { name: endpoint.name, model }, errorNode);
        }
      }, 'button-sm button-danger');
      delBtn.disabled = busy;
      actions.append(delBtn);
    } else {
      const addBtn = this.button('addModel', () => this.runEndpointMutation(endpoint.name, 'mutate', 'models:add', { name: endpoint.name, model }, errorNode), 'button-sm');
      addBtn.disabled = busy;
      actions.append(addBtn);
    }
    row.append(description, actions);
    list.append(row);
  }
  async runEndpointMutation(endpointName, kind, action, payload, errorNode) {
    const busyKey = `endpoint:${kind}:${endpointName}`;
    this.endpointErrors.delete(endpointName);
    const response = await this.perform(busyKey, action, payload, errorNode);
    if (!response && errorNode?.textContent) {
      this.endpointErrors.set(endpointName, errorNode.textContent);
      this.renderInterfaces();
    }
    return response;
  }
  async deleteEndpoint(endpoint) {
    const used = DIRECTIONS.filter(direction => this.state.directions?.[direction]?.endpoint === endpoint.name);
    const body = [this.t('uiDeleteEndpointBody', endpoint.displayName || endpoint.name), ...(used.length ? [this.t('uiEndpointInUse', used.map(direction => this.t(`${direction}Config`)).join(', '))] : [])].join('\n\n');
    if (!await this.confirm('uiDeleteEndpointTitle', body, 'deleteEndpoint')) return;
    await this.runEndpointMutation(endpoint.name, 'delete', 'endpoint:delete', { name: endpoint.name }, null);
  }
  testSignature(resultKey, payload) {
    const endpoint = this.state.endpoints.find(item => item.name === payload.name);
    const direction = payload.direction || 'receive';
    const config = this.state.directions?.[direction] || {};
    const sendLang = this.state.settings.sendLang;
    const targetLang = direction === 'send' && sendLang && sendLang !== 'auto'
      ? sendLang : this.state.settings.targetLang;
    return JSON.stringify([
      endpoint ? [endpoint.name, endpoint.url, endpoint.hasKey, endpoint.maskedKey, endpoint.supportsModels, endpoint.models] : null,
      payload.targetLang || targetLang,
      this.state.settings[`thinking${titleCase(direction)}Mode`],
      resultKey === testKeyForDirection(direction) ? [config.endpoint, config.model]
        : resultKey === testKeyForEndpoint(payload.name) ? this.defaultModelForEndpoint(endpoint) : null
    ]);
  }
  clearTestResult(resultKey) {
    const target = this.testTargets.get(resultKey);
    const result = this.testResults.get(resultKey);
    if (target?.endpointErrorKey && result?.ok === false && this.endpointErrors.get(target.endpointErrorKey) === result.message) {
      this.endpointErrors.delete(target.endpointErrorKey);
    }
    this.testTargets.delete(resultKey);
    this.testResults.delete(resultKey);
    this.testing.delete(resultKey);
  }
  clearEndpointTests(endpointName) {
    for (const [key, target] of this.testTargets) {
      if (target.payload.name === endpointName) this.clearTestResult(key);
    }
  }
  async runEndpointTest(resultKey, payload, errorNode = null, endpointErrorKey = null) {
    if (this.testing.has(resultKey)) return null;
    const target = { payload: { ...payload }, signature: this.testSignature(resultKey, payload), endpointErrorKey };
    this.testTargets.set(resultKey, target);
    this.testing.add(resultKey);
    if (errorNode) errorNode.textContent = '';
    if (endpointErrorKey) this.endpointErrors.delete(endpointErrorKey);
    this.render();
    try {
      const response = await this.request('endpoint:test', payload);
      if (this.testTargets.get(resultKey) !== target) return null;
      const data = response.data || {};
      this.testResults.set(resultKey, {
        ok: true,
        latencyMs: data.latencyMs ?? 0,
        sourceText: data.sourceText || '',
        translatedText: data.translatedText || '',
        message: response.message || this.t('uiApplied')
      });
      if (response.message) this.feedback(response.message);
      return response;
    } catch (failure) {
      if (this.testTargets.get(resultKey) !== target) return null;
      this.testResults.set(resultKey, { ok: false, message: failure.message });
      if (endpointErrorKey) this.endpointErrors.set(endpointErrorKey, failure.message);
      if (errorNode) errorNode.textContent = failure.message;
      else this.feedback(failure.message);
      return null;
    } finally {
      if (this.testTargets.get(resultKey) === target) this.testing.delete(resultKey);
      this.render();
    }
  }
  async selectEndpoint(direction, endpoint, model, error) {
    if (!endpoint) return;
    if (direction !== 'fallback' && this.busy.has(`setting:context${titleCase(direction)}MaxMessages`)) return;
    this.clearTestResult(testKeyForDirection(direction));
    const response = await this.perform(`direction:${direction}`, 'endpoint:select', {
      direction, name: endpoint.name, model: endpoint.supportsModels ? (model ?? endpoint.models?.[0] ?? '') : ''
    }, error);
    this.directionErrors = this.directionErrors || {};
    this.directionErrors[direction] = response ? '' : error?.textContent || this.t('uiOperationFailed');
    this.renderDirections();
  }
  buildExceptions() {
    const card = this.card('exceptionWords', 'full-width', 'uiExceptionWordsHint');
    const error = this.node('p', 'error');
    error.id = 'exception-error';
    const actions = this.node('div', 'card-actions');
    const reset = this.button('uiExceptionReset', async () => {
      if (this.busy.has('exceptions')) return;
      if (!await this.confirm('uiExceptionResetTitle', this.t('uiExceptionResetBody'), 'uiExceptionReset')) return;
      await this.perform('exceptions', 'exceptions:reset', {}, error);
    }, 'button-sm');
    reset.id = 'exception-reset';
    actions.append(reset);
    card.firstElementChild.append(actions);

    const toolbar = this.node('div', 'exception-toolbar');
    const form = this.node('form', 'field-row exception-form');
    const input = this.node('input');
    input.type = 'text'; input.id = 'exception-input'; input.maxLength = 200; input.dataset.focus = 'exception-input';
    input.setAttribute('aria-describedby', error.id);
    const add = this.button('uiExceptionAdd', () => {}, 'button-sm button-primary');
    add.type = 'submit'; add.id = 'exception-add';
    form.append(input, add);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!input.value.trim()) { error.textContent = this.t('exceptionEmpty'); return; }
      const response = await this.perform('exceptions', 'exceptions:add', { text: input.value }, error);
      if (response) input.value = '';
    });

    const filter = this.node('input', 'exception-filter');
    filter.type = 'search'; filter.id = 'exception-filter';
    filter.addEventListener('input', () => { this.exceptionFilter = filter.value; this.renderExceptions(); });
    const count = this.node('span', 'note exception-count');
    count.id = 'exception-count';
    toolbar.append(form, filter, count);

    const list = this.node('div', 'exception-list');
    list.id = 'exception-list';
    card.append(toolbar, error, list);
    return card;
  }
  renderExceptions() {
    const words = Array.isArray(this.state.exceptionWords) ? this.state.exceptionWords : [];
    const busy = this.busy.has('exceptions');
    this.id('exception-add').disabled = busy;
    this.id('exception-reset').disabled = busy;
    this.id('exception-input').placeholder = this.t('uiExceptionPlaceholder');
    this.id('exception-filter').placeholder = this.t('uiExceptionFilter');
    this.id('exception-filter').setAttribute('aria-label', this.t('uiExceptionFilter'));
    this.id('exception-count').textContent = this.t('uiExceptionCount', words.length);
    const query = this.exceptionFilter.trim().toLowerCase();
    const shown = query ? words.filter(word => word.includes(query)) : words;
    const list = this.id('exception-list');
    const signature = [this.state.language, busy, query, ...shown].join('\n');
    if (list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    list.replaceChildren();
    if (!shown.length) {
      list.append(this.node('p', 'note', this.t('uiExceptionNoMatch')));
      return;
    }
    for (const word of shown) {
      const chip = this.node('span', 'exception-chip');
      const label = this.t('uiExceptionRemove', word);
      const remove = this.node('button', 'exception-remove', '\u00d7');
      remove.type = 'button'; remove.disabled = busy; remove.title = label;
      remove.setAttribute('aria-label', label);
      remove.addEventListener('click', () => this.perform('exceptions', 'exceptions:delete', { text: word }, this.id('exception-error')));
      chip.append(this.node('span', 'exception-word', word), remove);
      list.append(chip);
    }
  }
  buildCache() {
    const card = this.card('cacheSettings', 'full-width', 'uiCacheSectionHint');
    const actionsHeader = this.node('div', 'card-actions');
    this.field(actionsHeader, 'useCache', 'cacheSettings', 'boolean');
    const error = this.node('p', 'error');
    error.id = 'cache-save-error';
    const save = this.button('saveNow', () => this.perform('cache:save', 'cache:save', {}, error), 'button-sm');
    save.id = 'cache-save';
    actionsHeader.append(save);
    card.firstElementChild.append(actionsHeader);

    const overview = this.node('div', 'cache-overview');
    for (const [id, label] of [['entries', 'uiCacheEntries'], ['hit-rate', 'uiCacheHitRate'], ['pending', 'uiCacheState']]) {
      const stat = this.node('div', 'kpi-tile');
      stat.append(this.text('p', label, 'stat-label'));
      const value = this.node('p', 'stat-value');
      value.id = `cache-${id}`;
      const detail = this.node('p', 'stat-detail');
      detail.id = `cache-${id}-detail`;
      stat.append(value, detail);
      if (id === 'entries') {
        const progress = this.node('progress', 'cache-progress');
        progress.id = 'cache-progress';
        stat.append(progress);
      }
      overview.append(stat);
    }

    const grid = this.node('div', 'cache-settings-grid');
    this.field(grid, 'cacheMaxSize', 'maxCacheEntries', 'number', { min: 1, step: 1, required: '' });
    this.field(grid, 'cacheInterval', 'autoSaveInterval', 'number', { min: 0, max: 1440, step: 'any', required: '' }, 'uiAutoSaveHint');
    this.field(grid, 'cacheWriteThreshold', 'writeThreshold', 'number', { min: 0.000001, step: 'any', required: '' }, 'uiCacheWriteThresholdHint');
    this.field(grid, 'cacheCleanupPercentage', 'cleanupPercentage', 'number', { min: 0.000001, max: 100, step: 'any', required: '' }, 'uiPercentageHint');

    const details = this.node('details', 'cache-management');
    details.append(this.text('summary', 'uiCacheManage'));
    const tools = this.node('div', 'cache-tools');

    const search = this.node('form', 'query-form');
    search.append(this.text('h3', 'uiSearch'));
    const searchLabel = this.text('label', 'uiSearchKeyword');
    searchLabel.htmlFor = 'cache-keyword';
    const keyword = this.node('input');
    keyword.type = 'text'; keyword.id = 'cache-keyword'; keyword.required = true;
    const searchButton = this.button('uiSearch', () => {}, 'button-sm');
    searchButton.type = 'submit'; searchButton.id = 'cache-search';
    const searchError = this.node('p', 'error'); searchError.id = 'cache-search-error';
    keyword.setAttribute('aria-describedby', searchError.id);
    search.append(searchLabel, keyword, searchButton, searchError);
    search.addEventListener('submit', async event => {
      event.preventDefault();
      const response = await this.perform('cache:search', 'cache:search', { keyword: keyword.value, limit: 50 }, searchError, false);
      if (response) { this.cacheResults = Array.isArray(response.data) ? response.data : []; this.renderResults(); }
    });

    const deletion = this.node('form', 'query-form');
    deletion.append(this.text('h3', 'deleteEndpoint'));
    const deleteLabel = this.text('label', 'uiCacheDeleteBy');
    deleteLabel.htmlFor = 'cache-delete-type';
    const type = this.node('select'); type.id = 'cache-delete-type';
    for (const [value, key] of [['from', 'sourceLanguage'], ['to', 'targetLanguage'], ['keyword', 'uiSearchKeyword']]) {
      const option = this.text('option', key); option.value = value; type.append(option);
    }
    const valueLabel = this.text('label', 'valuePlaceholder'); valueLabel.htmlFor = 'cache-delete-value';
    const preset = this.node('select'); preset.id = 'cache-delete-preset';
    const value = this.node('input'); value.type = 'text'; value.id = 'cache-delete-value'; value.required = true;
    this.cacheDeleteValues = this.cacheDeleteValues || {};
    preset.addEventListener('change', () => {
      if (preset.value === '__custom__') {
        this.cacheDeleteCustom.add(type.value);
        value.value = this.cacheDeleteValues[`${type.value}:custom`] || '';
      } else {
        this.cacheDeleteCustom.delete(type.value);
        value.value = preset.value;
      }
      this.cacheDeleteValues[type.value] = value.value;
      this.renderCacheDeleteControls();
    });
    value.addEventListener('input', () => {
      this.cacheDeleteValues[type.value] = value.value;
      if (type.value !== 'keyword' && preset.value === '__custom__') {
        this.cacheDeleteValues[`${type.value}:custom`] = value.value;
      }
    });
    type.addEventListener('change', () => {
      value.value = this.cacheDeleteValues[type.value] || '';
      this.renderCacheDeleteControls();
    });
    const deleteButton = this.button('deleteEndpoint', () => {}, 'button-sm button-danger');
    deleteButton.type = 'submit'; deleteButton.id = 'cache-delete';
    const deleteError = this.node('p', 'error'); deleteError.id = 'cache-delete-error';
    value.setAttribute('aria-describedby', deleteError.id);
    deletion.append(deleteLabel, this.wrapSelect(type, 'cache-delete-type'), valueLabel, this.wrapSelect(preset, 'cache-delete-preset'), value, deleteButton, deleteError);
    deletion.addEventListener('submit', async event => {
      event.preventDefault();
      if (this.busy.has('cache:delete')) return;
      const payload = { type: type.value, value: value.value };
      if (!await this.confirm('uiDeleteCacheTitle', this.t('uiDeleteCacheBody', type.options[type.selectedIndex].textContent, payload.value), 'deleteEndpoint')) return;
      const response = await this.perform('cache:delete', 'cache:delete', payload, deleteError, false);
      if (response) { this.cacheResults = null; this.renderResults(); this.feedback(this.t('uiCacheDeleted', response.data?.count ?? 0)); }
    });

    tools.append(search, deletion);
    const results = this.node('div', 'cache-results'); results.id = 'cache-results';
    details.append(tools, results);
    card.append(error, overview, grid, details);
    return card;
  }
  renderCacheDeleteControls() {
    const type = this.id('cache-delete-type');
    const preset = this.id('cache-delete-preset');
    const value = this.id('cache-delete-value');
    if (!type || !preset || !value) return;
    this.syncSelect(type);
    if (type.value === 'keyword') {
      preset.hidden = true;
      this.syncSelect(preset);
      value.hidden = false;
      return;
    }
    preset.hidden = false;
    this.setLanguageOptions(preset, type.value, true);
    const saved = this.cacheDeleteValues?.[type.value];
    if (this.cacheDeleteCustom.has(type.value)) {
      preset.value = '__custom__';
      value.value = this.cacheDeleteValues[`${type.value}:custom`] ?? saved ?? '';
      value.hidden = false;
    } else if (saved && [...preset.options].some(opt => opt.value === saved && opt.value !== '__custom__')) {
      preset.value = saved;
      value.value = saved;
      value.hidden = true;
    } else if (saved) {
      this.cacheDeleteCustom.add(type.value);
      preset.value = '__custom__';
      value.value = saved;
      value.hidden = false;
    } else {
      const first = preset.options[0]?.value || '__custom__';
      preset.value = first;
      if (first === '__custom__') {
        value.hidden = false;
      } else {
        value.value = first;
        value.hidden = true;
      }
    }
    this.syncSelect(preset);
  }
  renderCache() {
    const stats = this.state.cache || {};
    const available = Number.isFinite(stats.size) && Number.isFinite(stats.maxSize);
    this.id('cache-entries').textContent = available ? stats.size.toLocaleString(this.state.language) : '—';
    this.id('cache-entries-detail').textContent = available ? this.t('cacheStatus', stats.size, stats.maxSize, stats.maxSize > 0 ? (100 * stats.size / stats.maxSize).toFixed(1) : 0) : this.t('uiCacheUnavailable');
    this.id('cache-progress').hidden = !available;
    this.id('cache-progress').max = Math.max(1, stats.maxSize || 1);
    this.id('cache-progress').value = Math.min(stats.size || 0, stats.maxSize || 1);
    this.id('cache-progress').setAttribute('aria-label', this.id('cache-entries-detail').textContent);
    this.id('cache-hit-rate').textContent = stats.hitRate || '—';
    this.id('cache-hit-rate-detail').textContent = available ? this.t('uiCacheHitMiss', stats.hits ?? 0, stats.misses ?? 0) : this.t('uiCacheUnavailable');
    this.id('cache-pending').textContent = available ? this.t(stats.modified ? 'uiCachePending' : 'uiCacheClean') : '—';
    this.id('cache-pending').classList.add('cache-save-state');
    this.id('cache-pending-detail').textContent = available ? `${this.t('uiCacheAdded')}: ${stats.added ?? 0} · ${this.t('uiCacheSaves')}: ${stats.saves ?? 0}` : this.t('uiCacheUnavailable');
    this.renderResults();
  }
  renderResults() {
    const results = this.id('cache-results');
    results.replaceChildren();
    if (this.cacheResults === null) return;
    results.append(this.node('p', 'note', this.t('uiCacheResults', this.cacheResults.length)));
    for (const result of this.cacheResults) {
      const row = this.node('article', 'cache-result');
      const header = this.node('div', 'cache-result-header');
      header.append(this.node('span', '', `${result.from || ''} → ${result.to || ''}`), this.node('span', '', result.time || ''));
      row.append(header);
      for (const [key, content] of [['uiOriginal', result.text], ['uiTranslated', result.result]]) {
        const column = this.node('div');
        column.append(this.text('p', key, 'result-label'), this.node('p', '', content || ''));
        row.append(column);
      }
      results.append(row);
    }
  }
  async perform(key, action, payload, error, showFeedback = true) {
    if (this.busy.has(key)) return null;
    const focusKey = this.document.activeElement?.dataset?.focus;
    this.busy.add(key);
    if (error) error.textContent = '';
    if (key.startsWith('setting:')) this.settingErrors.delete(key.slice(8));
    if (key.startsWith('direction:') && this.directionErrors) this.directionErrors[key.slice(10)] = '';
    this.render();
    try {
      const response = await this.request(action, payload);
      if (action === 'endpoint:update') this.clearEndpointTests(payload.name);
      if (showFeedback) this.feedback(response.message || this.t('uiApplied'));
      return response;
    } catch (failure) {
      if (error) error.textContent = failure.message;
      if (key.startsWith('setting:')) this.settingErrors.set(key.slice(8), failure.message);
      if (key.startsWith('direction:')) {
        this.directionErrors = this.directionErrors || {};
        this.directionErrors[key.slice(10)] = failure.message;
      }
      return null;
    } finally {
      this.busy.delete(key);
      this.render();
      if (focusKey && !this.confirmation && this.document.activeElement === this.document.body) {
        const control = [...this.document.querySelectorAll('[data-focus]')].find(element => element.dataset.focus === focusKey);
        if (control && !control.disabled) control.focus();
      }
    }
  }
  feedback(message) {
    clearTimeout(this.feedbackTimer);
    this.id('feedback').textContent = message;
    this.id('feedback').hidden = false;
    this.feedbackTimer = setTimeout(() => { this.id('feedback').hidden = true; }, 4500);
  }
  addDraftDirty() {
    return Boolean(this.addingEndpoint && this.addDraft && (this.addDraft.name || this.addDraft.url || this.addDraft.key));
  }
  endpointDraftsDirty() {
    for (const draft of this.endpointDrafts.values()) {
      if (draft.manual || draft.key) return true;
    }
    return false;
  }
  dirty() { return this.numberDrafts.size > 0 || this.addDraftDirty() || this.endpointDraftsDirty(); }
  syncDirty() {
    const dirty = this.dirty();
    if (dirty === this.lastDirty) return;
    this.lastDirty = dirty;
    this.request('window:dirty', { dirty }).catch(() => { this.lastDirty = !dirty; });
  }
  async windowAction(action, payload = {}) {
    try { await this.request(action, payload); } catch (error) { this.feedback(error.message); }
  }
  async closeWindow() {
    if (this.confirmation) return;
    if (this.dirty() && !await this.confirm('uiDiscardTitle', this.t('uiDiscardBody'), 'uiDiscard')) return;
    await this.windowAction('window:close', { force: this.dirty() });
  }
  confirm(title, body, accept = 'uiDiscard') {
    if (this.confirmation) return Promise.resolve(false);
    this.closeSelectMenu(false);
    const previousFocus = this.document.activeElement;
    this.id('confirm-title').textContent = this.t(title);
    this.id('confirm-body').textContent = body;
    this.id('confirm-cancel').textContent = this.t('uiCancel');
    this.id('confirm-accept').textContent = this.t(accept);
    this.id('confirm-overlay').hidden = false;
    this.id('app').setAttribute('aria-hidden', 'true');
    this.id('confirm-cancel').focus();
    return new Promise(resolve => { this.confirmation = { resolve, previousFocus }; });
  }
  finishConfirmation(value) {
    const confirmation = this.confirmation;
    if (!confirmation) return;
    this.confirmation = null;
    this.id('confirm-overlay').hidden = true;
    this.id('app').removeAttribute('aria-hidden');
    if (confirmation.previousFocus?.isConnected) confirmation.previousFocus.focus();
    confirmation.resolve(value);
  }
  handleKey(event) {
    if (event.key === 'Escape') {
      if (this.openSelect) { event.preventDefault(); this.closeSelectMenu(true); }
      else if (this.confirmation) { event.preventDefault(); this.finishConfirmation(false); }
      else if (this.addingEndpoint) { event.preventDefault(); this.cancelAddEndpoint(); }
      return;
    }
    if (event.key !== 'Tab' || !this.confirmation) return;
    const dialog = this.id('confirm-overlay');
    const focusable = [...dialog.querySelectorAll('button, input, select, textarea')].filter(element => !element.disabled && !element.hidden);
    if (!focusable.length) {
      event.preventDefault();
      this.id('confirm-title')?.focus();
      return;
    }
    const first = focusable[0]; const last = focusable[focusable.length - 1];
    if (event.shiftKey && (this.document.activeElement === first || !focusable.includes(this.document.activeElement))) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && (this.document.activeElement === last || !focusable.includes(this.document.activeElement))) {
      event.preventDefault(); first.focus();
    }
  }
  destructor() {
    clearTimeout(this.feedbackTimer);
    this.closeSelectMenu(false);
    this.testTargets.clear();
    for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(new Error('Window closed')); }
    this.requests.clear();
    this.ipc.removeListener(CHANNELS.response, this.onResponse);
    this.ipc.removeListener(CHANNELS.state, this.onState);
    this.ipc.removeListener(CHANNELS.window, this.onWindow);
    this.document.removeEventListener?.('mousedown', this.onOutsidePointer);
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('resize', this.onViewportChange);
      window.removeEventListener('scroll', this.onViewportChange, true);
    }
  }
}

module.exports = { SettingsUI, formatMessage, parseModels, PROVIDER_PRESETS, NUMBER_PRESETS };
if (typeof document !== 'undefined') new SettingsUI(document, ipcRenderer);
