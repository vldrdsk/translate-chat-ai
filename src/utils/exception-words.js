'use strict';

// Built-in list of incoming messages that are not translated. Only letters and spaces are compared,
// case-insensitive: ' CD 30! ' -> 'cd'. Phrases work too ('min cd').
// This is only the default: the working list lives in config.json (exceptionWords) and is edited
// with "/8 translate ignore ..." or in the settings window.
module.exports.EXCEPTION_WORDS = [
  'ar', 'bb', 'brb', 'bs', 'bye', 'cd', 'dp', 'ds', 'ez', 'fu', 'gg', 'gg wp', 'gl', 'go', 'gtg',
  'ha', 'haha', 'hahaha', 'hello', 'hi', 'hihi', 'hun', 'idc', 'lol', 'mb', 'min', 'min cd', 'mins',
  'no', 'np', 'oh', 'ok', 'ok ok', 'okay', 'oo', 'owo', 'pt', 'qq', 'rd', 'rdy', 'ready', 'redi',
  'relog', 'sec', 'sps', 'start', 'thanks', 'thx', 'ty', 'uu', 'uwu', 'vow', 'wb', 'wp', 'ww',
  'xd', 'xdd', 'xddd', 'yep', 'yes', 'yo', 'aga'
];
