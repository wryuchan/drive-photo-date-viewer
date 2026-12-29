// Service worker: 写真ファイルの先頭部分だけを読み、EXIF の撮影日時を取り出す。
// Google Cloud の設定やログイン画面は不要。ブラウザで Google ドライブにサインインしている状態を
// そのまま使って、ドライブの「ダウンロード」と同じアドレスから先頭の数百 KB だけを取得し、残りは読まずに切る。
import './lib.js';

const CONCURRENCY = 3;
const CACHE_PREFIX = 'd:';     // chrome.storage.local に "d:<fileId>" → 撮影日時（なければ ""）
const memo = new Map();
const inflight = new Map();
const queue = [];
let running = 0;

class FetchError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function downloadUrl(id, authUser) {
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&authuser=${authUser}`;
}

// 先頭 limit バイトだけ読む。Range が効かない場合も、読み終えたら通信を中断する。
async function fetchHead(id, authUser, limit) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30 * 1000);
  try {
    const res = await fetch(downloadUrl(id, authUser), {
      credentials: 'include',
      headers: { Range: `bytes=0-${limit - 1}` },
      signal: ctrl.signal
    });
    let host = '';
    try { host = new URL(res.url).hostname; } catch (e) { /* ignore */ }
    if (host === 'accounts.google.com') throw new FetchError('SIGNED_OUT');
    if (res.status === 401 || res.status === 403) throw new FetchError('NO_ACCESS');
    if (!res.ok) throw new FetchError(`HTTP_${res.status}`);
    const type = res.headers.get('content-type') || '';
    if (type.includes('text/html')) throw new FetchError('NOT_FILE');
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      return buf.subarray(0, limit);
    }
    const reader = res.body.getReader();
    const out = new Uint8Array(limit);
    let got = 0;
    while (got < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const n = Math.min(value.length, limit - got);
      out.set(value.subarray(0, n), got);
      got += n;
    }
    reader.cancel().catch(() => {});
    return out.subarray(0, got);
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

async function readCached(ids) {
  const out = {};
  const keys = [];
  for (const id of ids) {
    if (memo.has(id)) out[id] = memo.get(id);
    else keys.push(CACHE_PREFIX + id);
  }
  if (keys.length) {
    const stored = await chrome.storage.local.get(keys);
    for (const [k, v] of Object.entries(stored)) {
      const id = k.slice(CACHE_PREFIX.length);
      memo.set(id, v);
      out[id] = v;
    }
  }
  return out;
}

function pump() {
  while (running < CONCURRENCY && queue.length) {
    const job = queue.shift();
    running++;
    job().finally(() => { running--; pump(); });
  }
}

// 1 ファイルの撮影日時を取得（同じファイルの同時取得はまとめる）
function dateOf(id, name, authUser) {
  if (inflight.has(id)) return inflight.get(id);
  const p = new Promise((resolve, reject) => {
    queue.push(async () => {
      try {
        const bytes = await fetchHead(id, authUser, DPD.readLimitFor(name));
        const time = DPD.findExifTime(bytes) || '';
        memo.set(id, time);
        await chrome.storage.local.set({ [CACHE_PREFIX + id]: time });
        resolve(time);
      } catch (e) {
        reject(e);
      }
    });
    pump();
  });
  inflight.set(id, p);
  p.finally(() => inflight.delete(id)).catch(() => {});
  return p;
}

async function getDates(items, authUser) {
  const valid = items
    .filter((x) => x && DPD.isLikelyFileId(x.id) && DPD.isPhotoName(x.name))
    .slice(0, 60);
  const dates = await readCached(valid.map((x) => x.id));
  let error = null;
  await Promise.all(valid.filter((x) => !(x.id in dates)).map(async (x) => {
    try {
      dates[x.id] = await dateOf(x.id, x.name, authUser);
    } catch (e) {
      if (e && (e.code === 'SIGNED_OUT')) error = 'SIGNED_OUT';
      // ほかの失敗（権限なし・一時的なエラー）は「撮影日不明」として扱い、記録しない
    }
  }));
  return { dates, error };
}

async function clearCache() {
  memo.clear();
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
  return { removed: keys.length };
}

async function handle(msg) {
  switch (msg && msg.type) {
    case 'getDates': {
      if (!Array.isArray(msg.items)) return { error: 'BAD_REQUEST' };
      const authUser = Number.isInteger(msg.authUser) && msg.authUser >= 0 && msg.authUser < 20 ? msg.authUser : 0;
      return getDates(msg.items, authUser);
    }
    case 'clearCache':
      return clearCache();
    default:
      return { error: 'UNKNOWN_MESSAGE' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  handle(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ error: 'FAILED', detail: String((e && e.message) || e) }));
  return true;
});
