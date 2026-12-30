// NODE_PATH=<jsdom のある node_modules> node --test tests/ime.mock.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

function setup(stored = {}, url = 'https://drive.google.com/drive/my-drive') {
  const dom = new JSDOM('<!doctype html><body><div id="details"><textarea id="desc"></textarea><div contenteditable="true" id="ce"></div></div><div id="grid" tabindex="0"></div></body>',
    { url, runScripts: 'outside-only' });
  const w = dom.window;
  const listeners = [];
  w.chrome = { runtime: { lastError: null }, storage: { sync: { get(def, cb) { cb({ ...def, ...stored }); } }, onChanged: { addListener(fn) { listeners.push(fn); } } } };
  w.eval(fs.readFileSync(path.join(__dirname, '..', 'ime.js'), 'utf8'));
  // ドライブの処理（拡張機能より後に登録される）
  const seen = [];
  w.addEventListener('keydown', (e) => seen.push(['win', e.target.id, e.keyCode]), true);
  w.document.addEventListener('keydown', (e) => seen.push(['doc', e.target.id, e.keyCode]));
  const key = (el, keyCode, opts = {}) => {
    const ev = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: opts.key || 'Process', isComposing: !!opts.isComposing });
    Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
    el.dispatchEvent(ev);
    return ev;
  };
  return { w, seen, key, change: (c) => listeners.forEach((fn) => fn(c, 'sync')) };
}

test('入力欄の中の変換のキー入力だけ、ドライブの処理に渡さない', () => {
  const { w, seen, key } = setup();
  try {
    const d = w.document;
    const ev = key(d.getElementById('desc'), 229);
    assert.strictEqual(ev.defaultPrevented, false, '日本語入力そのものは止めない');
    key(d.getElementById('ce'), 65, { key: 'a', isComposing: true });
    assert.deepStrictEqual(seen, []);
    key(d.getElementById('desc'), 65, { key: 'a' }); // 半角入力のふつうのキー
    key(d.getElementById('grid'), 229); // 入力欄の外
    assert.deepStrictEqual(JSON.parse(JSON.stringify(seen)), [['win', 'desc', 65], ['doc', 'desc', 65], ['win', 'grid', 229], ['doc', 'grid', 229]]);
    const dump = w.__dpdIme.dump();
    assert.strictEqual(dump.blocked, 2);
    assert.ok(dump.events.every((e) => !('key' in e)), '打った文字は記録しない');
  } finally { w.close(); }
});

test('設定でオフにすると何もしない', () => {
  const { w, seen, key, change } = setup();
  try {
    change({ imeFix: { newValue: false } });
    key(w.document.getElementById('desc'), 229);
    assert.strictEqual(seen.length, 2);
  } finally { w.close(); }
});

test('ドライブ以外のページでは何もしない', () => {
  const { w, seen, key } = setup({}, 'https://mail.google.com/mail/u/0/');
  try {
    key(w.document.getElementById('desc'), 229);
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(w.__dpdIme, undefined);
  } finally { w.close(); }
});

test('変換の途中の入力の知らせはドライブに渡さず、変換が終わった時に1回だけ知らせる', async () => {
  const { w } = setup();
  try {
    const d = w.document;
    const ce = d.getElementById('ce');
    const seen = [];
    d.addEventListener('input', (e) => seen.push(['input', e.isComposing === true]));
    d.addEventListener('beforeinput', () => seen.push(['beforeinput']));
    d.addEventListener('compositionend', () => seen.push(['compositionend']));
    const fire = (type, init = {}) => {
      const Ctor = /^composition/.test(type) ? w.CompositionEvent : w.InputEvent;
      const ev = new Ctor(type, { bubbles: true, ...init });
      if ('isComposing' in init) Object.defineProperty(ev, 'isComposing', { get: () => init.isComposing });
      if ('inputType' in init) Object.defineProperty(ev, 'inputType', { get: () => init.inputType });
      ce.dispatchEvent(ev);
    };
    fire('compositionstart');
    fire('beforeinput', { isComposing: true, inputType: 'insertCompositionText' });
    fire('input', { isComposing: true, inputType: 'insertCompositionText' });
    fire('compositionend');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(seen)), [['compositionend'], ['input', false]]);
    // 半角のふつうの入力はそのまま渡す
    fire('input', { isComposing: false, inputType: 'insertText' });
    assert.strictEqual(seen.length, 3);
  } finally { w.close(); }
});
