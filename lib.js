// 共通の小さな関数群。content script / service worker / サイドパネルで共有する。
// classic script としても ES module の副作用 import としても動くよう、globalThis に載せる。
(function (root) {
  'use strict';

  // 撮影日を読みに行く対象（拡張子で判定）。EXIF が先頭付近にある形式だけ。
  const PHOTO_EXT = /\.(jpe?g|jfif|heic|heif|tiff?|dng|arw|nef|orf|rw2|pef|srw|raf)$/i;
  // 一覧に並べる画像（撮影日が取れなくても並べる）
  const IMAGE_EXT = /\.(jpe?g|jfif|heic|heif|tiff?|dng|arw|nef|orf|rw2|pef|srw|raf|cr2|cr3|png|gif|webp|bmp|avif)$/i;

  function isPhotoName(name) { return typeof name === 'string' && PHOTO_EXT.test(name.trim()); }
  function isImageName(name) { return typeof name === 'string' && IMAGE_EXT.test(name.trim()); }

  // 何バイト読めば EXIF に届くか。JPEG は先頭 64KB 以内に必ず入る。HEIC や RAW は少し多めに。
  function readLimitFor(name) {
    return /\.(jpe?g|jfif)$/i.test(name || '') ? 128 * 1024 : 1024 * 1024;
  }

  // EXIF の撮影日時 "2019:07:13 18:31:52" を読む
  function parseExifTime(value) {
    if (typeof value !== 'string') return null;
    const m = value.trim().match(/^(\d{4})[:\-/](\d{2})[:\-/](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) return null;
    const [, y, mo, d, h = '00', mi = '00', s = '00'] = m;
    const year = Number(y), month = Number(mo), day = Number(d);
    if (year < 1800 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    return {
      year, month, day,
      hour: Number(h), minute: Number(mi), second: Number(s),
      key: `${y}-${mo}-${d}T${h}:${mi}:${s}`
    };
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function formatTaken(t, withTime) {
    if (!t) return '';
    const date = `${t.year}/${pad(t.month)}/${pad(t.day)}`;
    return withTime ? `${date} ${pad(t.hour)}:${pad(t.minute)}` : date;
  }

  // ---- EXIF（TIFF 構造）の読み取り ----
  function isTiffAt(b, i) {
    return i + 8 <= b.length &&
      ((b[i] === 0x49 && b[i + 1] === 0x49 && b[i + 2] === 0x2a && b[i + 3] === 0x00) ||
       (b[i] === 0x4d && b[i + 1] === 0x4d && b[i + 2] === 0x00 && b[i + 3] === 0x2a));
  }

  function readTiffDates(b, t) {
    const le = b[t] === 0x49;
    const u16 = (o) => (o < 0 || o + 2 > b.length ? -1 : le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
    const u32 = (o) => (o < 0 || o + 4 > b.length ? -1 : le
      ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
      : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
    const found = {};

    function readAscii(entry) {
      const type = u16(entry + 2), count = u32(entry + 4);
      if (type !== 2 || count < 10 || count > 64) return null;
      const start = t + u32(entry + 8);
      const len = Math.min(count, 19);
      if (start < 0 || start + len > b.length) return null;
      let s = '';
      for (let i = 0; i < len; i++) {
        const c = b[start + i];
        if (c === 0) break;
        s += String.fromCharCode(c);
      }
      return s;
    }

    function walk(ifdOffset, depth) {
      if (depth > 2 || ifdOffset <= 0) return;
      const base = t + ifdOffset;
      const n = u16(base);
      if (n < 0 || n > 500) return;
      for (let k = 0; k < n; k++) {
        const e = base + 2 + k * 12;
        if (e + 12 > b.length) return;
        const tag = u16(e);
        if (tag === 0x9003 || tag === 0x9004 || tag === 0x0132) {
          const s = readAscii(e);
          if (s && !(tag in found)) found[tag] = s;
        } else if (tag === 0x8769) {
          walk(u32(e + 8), depth + 1);
        }
      }
    }

    walk(u32(t + 4), 0);
    // 撮影日時 → デジタル化日時 → 更新日時 の順で採用
    for (const tag of [0x9003, 0x9004, 0x0132]) {
      if (found[tag] && parseExifTime(found[tag])) return found[tag];
    }
    return null;
  }

  // ファイル先頭のバイト列から撮影日時の文字列を探す。見つからなければ null。
  function findExifTime(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    // JPEG の APP1、HEIC/RAF の Exif ブロックは "Exif\0\0" の直後に TIFF ヘッダが続く
    for (let i = 0; i + 14 <= b.length; i++) {
      if (b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 &&
          b[i + 4] === 0 && b[i + 5] === 0 && isTiffAt(b, i + 6)) {
        const r = readTiffDates(b, i + 6);
        if (r) return r;
      }
    }
    // TIFF / DNG / 多くの RAW はファイル自体が TIFF 構造
    if (isTiffAt(b, 0)) return readTiffDates(b, 0);
    return null;
  }

  // Drive の URL から表示中のフォルダ ID を取り出す。フォルダ以外の画面は null。
  function extractFolderId(url) {
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    if (u.hostname !== 'drive.google.com') return null;
    const p = u.pathname;
    const m = p.match(/^\/drive(?:\/u\/\d+)?\/folders\/([A-Za-z0-9_-]{10,})/);
    if (m) return m[1];
    if (/^\/drive(?:\/u\/\d+)?\/my-drive\/?$/.test(p)) return 'root';
    return null;
  }

  function extractAuthUser(url) {
    let u;
    try { u = new URL(url); } catch (e) { return 0; }
    const m = u.pathname.match(/^\/drive\/u\/(\d+)\//);
    if (m) return Number(m[1]);
    const q = u.searchParams.get('authuser');
    return q && /^\d+$/.test(q) ? Number(q) : 0;
  }

  function isLikelyFileId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{20,80}$/.test(id);
  }

  // item: { name, time }（time は EXIF 文字列か空）
  // 撮影日のあるものを撮影日順に、ないものは名前順で後ろにまとめる
  function compareByTaken(a, b, order) {
    const dir = order === 'asc' ? 1 : -1;
    const ta = parseExifTime(a.time), tb = parseExifTime(b.time);
    if (ta && tb) {
      if (ta.key !== tb.key) return ta.key < tb.key ? -dir : dir;
      return (a.name || '').localeCompare(b.name || '', 'ja');
    }
    if (ta) return -1;
    if (tb) return 1;
    return (a.name || '').localeCompare(b.name || '', 'ja', { numeric: true });
  }

  root.DPD = {
    isPhotoName, isImageName, readLimitFor, parseExifTime, formatTaken, findExifTime,
    extractFolderId, extractAuthUser, isLikelyFileId, compareByTaken
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
