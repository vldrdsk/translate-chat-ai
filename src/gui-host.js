'use strict';

const CHANNELS = Object.freeze({
  request: 'translate-chat-ai:request',
  response: 'translate-chat-ai:response',
  state: 'translate-chat-ai:state',
  window: 'translate-chat-ai:window'
});
const LEGACY_HOST_CHANNEL = 'tera-mod-ui-ipc';
const validSessionId = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const SERVICE_ACTIONS = new Set([
  'settings:set', 'endpoint:add', 'endpoint:update', 'endpoint:delete', 'endpoint:select', 'endpoint:test',
  'models:fetch', 'models:set', 'models:add', 'models:delete',
  'cache:save', 'cache:search', 'cache:delete', 'apilog:toggle',
  'context:history', 'context:clear',
  'exceptions:add', 'exceptions:delete', 'exceptions:reset'
]);

// Each Translator owns its settings window, even with multiple game clients.
// Electron is only loaded when a window is explicitly opened in GUI mode.
class GuiHost {
  constructor(mod, translator, service) {
    this.mod = mod;
    this.translator = translator;
    this.service = service || translator.settingsService;
    this.context = null;
    this.disposed = false;
    this.initialized = false;
    this.onChange = () => this.sendState(this.context);
  }

  t(key, ...args) {
    return this.translator.getI18n().t(key, ...args);
  }

  init() {
    if (this.initialized || this.disposed) return;
    this.initialized = true;
    this.service.on('change', this.onChange);
  }

  show() {
    if (this.disposed) return false;
    this.init();
    if (!global.TeraProxy?.GUIMode) {
      this.mod.command.message(this.t('uiBetaRequired'));
      return false;
    }
    const current = this.context;
    if (this.isCurrent(current)) {
      if (current.window.isMinimized()) current.window.restore();
      current.window.show();
      current.window.focus();
      this.sendState(current);
      return true;
    }

    let context;
    try {
      const { Host } = require('tera-mod-ui');
      const electron = require('electron');
      const area = electron.screen.getDisplayNearestPoint(electron.screen.getCursorScreenPoint()).workAreaSize;
      const maxWidth = Math.max(320, area.width - 32);
      const maxHeight = Math.max(320, area.height - 32);
      const options = {
        title: this.t('guiTitle'),
        width: Math.min(1000, maxWidth),
        height: Math.min(740, maxHeight),
        minWidth: Math.min(720, maxWidth),
        minHeight: Math.min(540, maxHeight),
        frame: false,
        resizable: true,
        show: false,
        backgroundColor: '#F5F5F5',
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          spellcheck: false,
          devTools: Boolean(global.TeraProxy.DevMode)
        }
      };
      context = {
        host: new Host(this.mod, 'src/ui/index.html', options, false),
        window: null,
        ipc: electron.ipcMain,
        sessionId: null,
        retiredSessions: new Set(),
        ready: false,
        dirty: false,
        forceClose: false,
        pending: new Set(),
        timer: null,
        released: false
      };
      this.context = context;
      context.onRequest = (event, request) => this.handleRequest(context, event, request);
      context.ipc.on(CHANNELS.request, context.onRequest);
      context.host.show();
      context.window = context.host.window;
      // This renderer uses our narrow IPC channels. Beta Host's legacy
      // listener compares webContents IDs with BrowserWindow IDs.
      if (typeof context.host._handleEvent === 'function') {
        context.ipc.removeListener(LEGACY_HOST_CHANNEL, context.host._handleEvent);
      }
      const window = context.window;
      context.webContents = window.webContents;
      context.onLoading = () => {
        if (this.isCurrent(context)) this.resetSession(context);
      };
      context.webContents.on('did-start-loading', context.onLoading);
      window.once('ready-to-show', () => {
        if (!this.isCurrent(context)) return;
        window.show();
        window.focus();
      });
      window.on('maximize', () => this.sendWindowState(context));
      window.on('unmaximize', () => this.sendWindowState(context));
      window.on('close', event => {
        if (context.dirty && !context.forceClose && !this.disposed) {
          event.preventDefault();
          this.sendWindowState(context, { confirmClose: true });
        }
      });
      window.once('closed', () => this.releaseWindow(context));
      window.webContents.on('will-navigate', event => event.preventDefault());
      if (typeof window.webContents.setWindowOpenHandler === 'function') {
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      } else {
        // Electron < 12
        window.webContents.on('new-window', event => event.preventDefault());
      }
      window.webContents.on('did-fail-load', (_event, code, description) => {
        if (!this.isCurrent(context)) return;
        this.mod.error('Could not load translation settings:', code, description);
        this.mod.command.message(this.t('uiRequestFailed'));
      });
      return true;
    } catch (error) {
      if (context) {
        context.forceClose = true;
        this.releaseWindow(context);
      }
      this.mod.error('Could not open translation settings:', error);
      this.mod.command.message(this.t('uiLoadFailed'));
      return false;
    }
  }

  isCurrent(context) {
    return Boolean(context && this.context === context && !this.disposed && !context.released &&
      context.window && !context.window.isDestroyed());
  }

  isSession(context, sessionId) {
    return this.isCurrent(context) && context.sessionId === sessionId;
  }

  resetSession(context) {
    if (context.sessionId) context.retiredSessions.add(context.sessionId);
    context.sessionId = null;
    context.ready = false;
    context.dirty = false;
    context.forceClose = false;
    context.pending.clear();
    context.pending = new Set();
    if (context.timer) clearInterval(context.timer);
    context.timer = null;
  }

  send(context, channel, value) {
    if (!this.isCurrent(context) || context.window.webContents.isDestroyed()) return;
    context.window.webContents.send(channel, value);
  }

  sendState(context) {
    if (!this.isCurrent(context) || !context.ready) return;
    try {
      const state = this.service.getState();
      context.window.setTitle(this.t('guiTitle'));
      this.send(context, CHANNELS.state, { sessionId: context.sessionId, state });
    } catch (error) {
      this.mod.error('Could not refresh translation settings:', error);
    }
  }

  sendWindowState(context, extra = {}) {
    if (!this.isCurrent(context) || !context.sessionId) return;
    this.send(context, CHANNELS.window, { sessionId: context.sessionId, maximized: context.window.isMaximized(), ...extra });
  }

  async handleRequest(context, event, request) {
    if (!this.isCurrent(context) || event.sender !== context.window.webContents) return;
    if (!request || !Number.isSafeInteger(request.id) || request.id < 1 || !validSessionId(request.sessionId)) return;
    const { sessionId, id, action, payload } = request;
    if (sessionId === context.sessionId && context.pending.has(id)) return;
    if (typeof action !== 'string' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      if (this.isSession(context, sessionId)) {
        this.send(context, CHANNELS.response, { sessionId, id, success: false, message: this.t('uiUnknownAction') });
      }
      return;
    }
    if (action === 'state:get' && sessionId !== context.sessionId) {
      if (context.sessionId || context.retiredSessions.has(sessionId)) return;
      this.resetSession(context);
      context.sessionId = sessionId;
    }
    if (!this.isSession(context, sessionId)) return;
    const pending = context.pending;
    pending.add(id);
    try {
      const result = await this.execute(context, action, payload, sessionId);
      if (!this.isSession(context, sessionId)) return;
      const reply = { sessionId, id, ...result };
      if (action === 'state:get' || SERVICE_ACTIONS.has(action)) {
        reply.state = this.service.getState();
      }
      this.send(context, CHANNELS.response, reply);
    } catch (error) {
      if (!this.isSession(context, sessionId)) return;
      this.mod.error('Translation settings operation failed:', error);
      this.send(context, CHANNELS.response, { sessionId, id, success: false, message: this.t('uiRequestFailed') });
    } finally {
      if (this.isSession(context, sessionId) && context.pending === pending) pending.delete(id);
    }
  }

  async execute(context, action, payload, sessionId = context.sessionId) {
    if (SERVICE_ACTIONS.has(action)) return this.service.execute(action, payload);
    switch (action) {
      case 'state:get':
        context.ready = true;
        if (!context.timer) {
          context.timer = setInterval(() => {
            if (this.isCurrent(context) && context.window.isVisible() && !context.window.isMinimized()) {
              this.sendState(context);
            }
          }, 5000);
          if (context.timer.unref) context.timer.unref();
        }
        this.sendWindowState(context);
        return { success: true };
      case 'window:dirty':
        if (typeof payload.dirty !== 'boolean') return { success: false, message: this.t('uiUnknownAction') };
        context.dirty = payload.dirty;
        return { success: true };
      case 'window:minimize':
        context.window.minimize();
        return { success: true };
      case 'window:toggle-maximize':
        if (context.window.isMaximized()) context.window.unmaximize();
        else context.window.maximize();
        this.sendWindowState(context);
        return { success: true };
      case 'window:close':
        if (context.dirty && payload.force !== true) {
          this.sendWindowState(context, { confirmClose: true });
          return { success: true, data: { needsConfirmation: true } };
        }
        context.forceClose = true;
        // Reply first. Host.close() loses its reference if a close is vetoed;
        // a normal BrowserWindow close releases the Host in the closed event.
        setTimeout(() => {
          if (this.isSession(context, sessionId)) context.window.close();
        }, 0);
        return { success: true };
      case 'donation:copy':
        require('electron').clipboard.writeText(this.service.getState().donationAddress);
        return { success: true, message: this.t('donateCopied') };
      default:
        return { success: false, message: this.t('uiUnknownAction') };
    }
  }

  releaseWindow(context) {
    if (context.released) return;
    context.released = true;
    context.ipc.removeListener(CHANNELS.request, context.onRequest);
    this.resetSession(context);
    context.retiredSessions.clear();
    if (this.context === context) this.context = null;
    context.forceClose = true;
    if (context.webContents && context.onLoading) {
      context.webContents.removeListener('did-start-loading', context.onLoading);
    }
    const window = context.window || context.host.window;
    if (window) {
      if (!window.isDestroyed()) window.destroy();
    }
    context.host.destructor();
  }

  destructor() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.initialized) this.service.removeListener('change', this.onChange);
    if (this.context) this.releaseWindow(this.context);
    this.initialized = false;
  }
}

GuiHost.CHANNELS = CHANNELS;
module.exports = GuiHost;
