'use strict';

const IGNORE_ADD = new Set(['add', '+']);
const IGNORE_DELETE = new Set(['del', 'delete', 'remove', 'rm', '-']);
const IGNORE_LIST = new Set(['list', 'ls']);

class CommandHandler {
  constructor(mod, translator, service, gui) {
    this.mod = mod;
    this.service = service;
    this.gui = gui;
    this.registered = false;
  }

  registerCommands() {
    if (this.registered) return;
    this.mod.command.add('translate', {
      $default: () => this.showGui(),
      gui: () => this.showGui(),
      ignore: (action, ...words) => this.ignore(action, words)
    });
    this.registered = true;
  }

  showGui() {
    return this.gui.show();
  }

  t(key, ...args) {
    return this.service.i18n.t(key, ...args);
  }

  // Toolbox renders chat markup: keep user words literal.
  say(text) {
    this.mod.command.message(String(text).replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char])));
  }

  /**
   * /8 translate ignore                 - show the list
   * /8 translate ignore add ty, min cd  - add (several separated by commas)
   * /8 translate ignore del ty          - remove
   * /8 translate ignore reset           - back to the built-in list
   */
  async ignore(action, words) {
    const name = typeof action === 'string' ? action.toLowerCase() : '';
    const text = words.join(' ');
    try {
      if (!name || IGNORE_LIST.has(name)) {
        const list = this.service.getState().exceptionWords;
        this.say(this.t('exceptionList', list.length, list.join(', ')));
        return;
      }
      let result;
      if (IGNORE_ADD.has(name) && text.trim()) result = await this.service.execute('exceptions:add', { text });
      else if (IGNORE_DELETE.has(name) && text.trim()) result = await this.service.execute('exceptions:delete', { text });
      else if (name === 'reset') result = await this.service.execute('exceptions:reset', {});
      else {
        this.say(this.t('exceptionHelp'));
        return;
      }
      this.say(result.message);
    } catch (error) {
      this.mod.error('Exception words command failed:', error);
      this.say(error.message || String(error));
    }
  }

  destructor() {
    if (!this.registered) return;
    this.mod.command.remove('translate');
    this.registered = false;
  }
}

module.exports = CommandHandler;
