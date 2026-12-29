// node --test tests/background.mock.test.mjs
// chrome API と fetch を模擬して、先頭だけ読む・キャッシュ・サインアウト時の扱いを確かめる。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

const jpg = new Uint8Array(fs.readFileSync(new URL('./fixtures/with_exif.jpg', import.meta.url)));
const big = new Uint8Array(5 * 1024 * 1024);
big.set(jpg, 0);

function area() {
  const data = {};
  return {
    data,
    async get(k) {
      if (k === null) return { ...data };
      const keys = [].concat(k);
      return Object.fromEntries(keys.filter((x) => x in data).map((x) => [x, data[x]]));
    },
    async set(o) { Object.assign(data, o); },
    async remove(k) { for (const x of [].concat(k)) delete data[x]; }
  };
}

let onMessage;
globalThis.chrome = {
  runtime: { id: 'ext', onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener(fn) { onMessage = fn; } } },
  sidePanel: { setPanelBehavior: async () => {} },
  storage: { local: area(), sync: area() }
};

const calls = [];
let pulledBytes = 0;
let mode = 'ok';
function streamOf(bytes) {
  let pos = 0;
  return new ReadableStream({
    pull(c) {
      if (pos >= bytes.length) { c.close(); return; }
      const chunk = bytes.subarray(pos, pos + 16384);
      pos += chunk.length;
      pulledBytes += chunk.length;
      c.enqueue(chunk);
    }
  }, { highWaterMark: 0 });
}
globalThis.fetch = async (url, opts) => {
  calls.push({ url, opts });
  const headers = new Headers({ 'content-type': mode === 'html' ? 'text/html; charset=utf-8' : 'image/jpeg' });
  if (mode === 'signedout') return { url: 'https://accounts.google.com/ServiceLogin?x', ok: true, status: 200, headers, body: null, arrayBuffer: async () => new ArrayBuffer(0) };
  // Range を無視して全体を返すサーバーを想定
  return { url: 'https://drive.usercontent.google.com/download?id=x', ok: true, status: 200, headers, body: streamOf(big) };
};

await import('../background.js');
const ask = (msg) => new Promise((resolve) => onMessage(msg, { id: 'ext' }, resolve));
const ID = '1PhotoAAAAAAAAAAAAAAAAAAAAAAAAAA1';

test('先頭だけ読んで撮影日時を返す（Range 付き・Cookie 付き）', async () => {
  const r = await ask({ type: 'getDates', authUser: 1, items: [{ id: ID, name: 'IMG_0001.JPG' }] });
  assert.deepStrictEqual(r, { dates: { [ID]: '2023:08:15 10:20:30' }, error: null });
  const c = calls[0];
  assert.strictEqual(c.url, `https://drive.usercontent.google.com/download?id=${ID}&export=download&authuser=1`);
  assert.strictEqual(c.opts.credentials, 'include');
  assert.strictEqual(c.opts.headers.Range, 'bytes=0-131071');
  assert.ok(pulledBytes < 200 * 1024, `読んだ量 ${pulledBytes} バイト`);
});

test('2 回目はキャッシュから返し、通信しない', async () => {
  const before = calls.length;
  const r = await ask({ type: 'getDates', authUser: 0, items: [{ id: ID, name: 'IMG_0001.JPG' }] });
  assert.strictEqual(r.dates[ID], '2023:08:15 10:20:30');
  assert.strictEqual(calls.length, before);
  assert.strictEqual(chrome.storage.local.data['d:' + ID], '2023:08:15 10:20:30');
});

test('写真以外の名前や不正な ID は読みに行かない', async () => {
  const before = calls.length;
  const r = await ask({ type: 'getDates', items: [{ id: '1PdfBBBBBBBBBBBBBBBBBBBBBBBBBBBB2', name: 'memo.pdf' }, { id: 'x', name: 'a.jpg' }] });
  assert.deepStrictEqual(r.dates, {});
  assert.strictEqual(calls.length, before);
});

test('サインアウト中は SIGNED_OUT を返し、結果を記録しない', async () => {
  mode = 'signedout';
  const id = '1PhotoCCCCCCCCCCCCCCCCCCCCCCCCCC3';
  const r = await ask({ type: 'getDates', items: [{ id, name: 'IMG_3.jpg' }] });
  assert.strictEqual(r.error, 'SIGNED_OUT');
  assert.ok(!(id in r.dates));
  assert.ok(!('d:' + id in chrome.storage.local.data));
});

test('ファイルではなくページが返った時も撮影日なしとして記録しない', async () => {
  mode = 'html';
  const id = '1PhotoDDDDDDDDDDDDDDDDDDDDDDDDDD4';
  const r = await ask({ type: 'getDates', items: [{ id, name: 'IMG_4.jpg' }] });
  assert.strictEqual(r.error, null);
  assert.ok(!(id in r.dates));
  mode = 'ok';
});

test('キャッシュを消せる / 他の拡張からのメッセージは無視', async () => {
  const r = await ask({ type: 'clearCache' });
  assert.strictEqual(r.removed, 1);
  assert.strictEqual(onMessage({ type: 'clearCache' }, { id: 'other' }, () => {}), false);
});
