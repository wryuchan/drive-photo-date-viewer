// drive.google.com のページに入る content script。
// 1) 写真に「撮影日」のバッジを付ける
// 2) ドライブの並べ替えメニューに「撮影日（新しい順／古い順）」を足し、選ばれたら画面上の写真を並べ替える
// Drive の画面構造は予告なく変わるので、想定と違う時は何もしないで終わるように作ってある。
(function () {
  'use strict';
  if (window.__dpdLoaded) return;
  window.__dpdLoaded = true;

  const DPD = globalThis.DPD;
  const BADGE_CLASS = 'dpd-badge';
  const MENU_CLASS = 'dpd-menuitem';
  const SCAN_DELAY_MS = 300;
  const PAUSE_MS = 60 * 1000;
  const SECTION_SELECTOR = '[role="grid"],[role="treegrid"],[role="table"],[role="list"],[role="listbox"],[role="rowgroup"],main';

  let settings = { showBadges: true, showTime: false, showColumn: true };
  let sortMode = '';              // '' = ドライブの並び / 'desc' = 撮影日の新しい順 / 'asc' = 古い順
  const dates = new Map();        // fileId -> EXIF 撮影日時（"" はなし、null は取得失敗）
  const requested = new Set();
  let seq = new Map();            // fileId -> 最初に見た時の順番（元の並びに戻す時に使う）
  let seqCounter = 0;
  let pausedUntil = 0;
  let scanTimer = null;
  let lastHref = location.href;
  let observer = null;
  let stopped = false;
  let restorePending = false;

  function alive() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }

  function shutdown() {
    stopped = true;
    if (observer) observer.disconnect();
    document.querySelectorAll(`.${BADGE_CLASS}, .${MENU_CLASS}, .dpd-menu-sep, .dpd-toast, .dpd-col, .dpd-col-style`).forEach((b) => b.remove());
  }

  function send(msg) {
    return new Promise((resolve) => {
      if (!alive()) { shutdown(); resolve({ error: 'DEAD' }); return; }
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) { resolve({ error: 'NO_RESPONSE' }); return; }
          resolve(res || { error: 'NO_RESPONSE' });
        });
      } catch (e) {
        shutdown();
        resolve({ error: 'DEAD' });
      }
    });
  }

  function scheduleScan(delay) {
    if (stopped) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => { scan().catch(() => {}); }, delay == null ? SCAN_DELAY_MS : delay);
  }

  function setSortMode(mode) {
    if (mode !== 'asc' && mode !== 'desc') mode = '';
    if (!mode && sortMode) restorePending = true;
    sortMode = mode;
    try { chrome.storage.local.set({ sortMode: mode }); } catch (e) { /* ignore */ }
    scheduleScan(0);
  }

  // ---------- 写真の要素を集める ----------

  // 要素の中から画像ファイル名を探す（文字だけの要素 → aria-label の順）
  function findName(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
    let n = walker.nextNode();
    let count = 0;
    while (n && count < 300) {
      if (n.childElementCount === 0 && !n.classList.contains(BADGE_CLASS)) {
        const t = (n.textContent || '').trim();
        if (t && DPD.isImageName(t)) return { name: t, node: n };
      }
      n = walker.nextNode();
      count++;
    }
    const labelled = [el, ...el.querySelectorAll('[aria-label]')].slice(0, 30);
    for (const x of labelled) {
      const label = x.getAttribute && x.getAttribute('aria-label');
      if (!label) continue;
      const m = label.match(/[^\s"「」]+\.(jpe?g|jfif|heic|heif|tiff?|dng|arw|nef|orf|rw2|pef|srw|raf|cr2|cr3|png|gif|webp|bmp|avif)\b/i);
      if (m) return { name: m[0], node: null };
    }
    return null;
  }

  // 並べ替えで動かす単位: 写真の要素を包むだけの入れ物（子が 1 つだけの親）まで広げる
  function unitOf(el) {
    let u = el;
    // リスト表示で data-id が行の中の要素（名前のセルなど）に付いている時は、行ごと動かす
    const row = el.closest('[role="row"]');
    if (row && row !== el) {
      const id = el.getAttribute('data-id');
      const ids = [...row.querySelectorAll('[data-id]')].map((n) => n.getAttribute('data-id'));
      if (ids.every((x) => x === id)) u = row;
    }
    for (let i = 0; i < 3; i++) {
      const p = u.parentElement;
      if (!p || p === document.body || p.childElementCount !== 1 || p.matches(SECTION_SELECTOR)) break;
      u = p;
    }
    return u;
  }

  // 要素ごとのファイル名の読み取り結果を覚えておく（すばやく並べ直すため）
  const nameCache = new WeakMap();

  function cachedName(el, id) {
    const c = nameCache.get(el);
    if (c && c.id === id && (!c.node || (c.node.isConnected && el.contains(c.node) &&
        (c.node.textContent || '').trim() === c.name))) return c;
    const found = findName(el);
    const entry = found ? { id, name: found.name, node: found.node } : { id, name: null, node: null };
    nameCache.set(el, entry);
    return entry;
  }

  function collectItems() {
    const out = [];
    for (const el of document.querySelectorAll('[data-id]')) {
      const id = el.getAttribute('data-id');
      if (!DPD.isLikelyFileId(id)) continue;
      if (el.closest(`.${BADGE_CLASS}, [role="menu"], [role="navigation"], nav, [role="tree"]`)) continue;
      const parent = el.parentElement && el.parentElement.closest('[data-id]');
      if (parent && parent.getAttribute('data-id') === id) continue;
      const found = cachedName(el, id);
      if (!found.name) continue;
      if (!seq.has(id)) seq.set(id, seqCounter++);
      out.push({ el, id, name: found.name, nameNode: found.node });
    }
    return out;
  }

  // ---------- 撮影日の取得 ----------

  async function fetchDates(items) {
    if (Date.now() < pausedUntil) return;
    const need = items.filter((x) => DPD.isPhotoName(x.name) && !dates.has(x.id) && !requested.has(x.id));
    if (!need.length) return;
    const batch = need.slice(0, 30);
    batch.forEach((x) => requested.add(x.id));
    const res = await send({
      type: 'getDates',
      authUser: DPD.extractAuthUser(location.href),
      items: batch.map((x) => ({ id: x.id, name: x.name }))
    });
    batch.forEach((x) => requested.delete(x.id));
    if (!res || res.error === 'DEAD') return;
    for (const [id, t] of Object.entries(res.dates || {})) dates.set(id, t);
    if (res.error === 'SIGNED_OUT') pausedUntil = Date.now() + PAUSE_MS;
    batch.forEach((x) => { if (!dates.has(x.id)) dates.set(x.id, null); });
    scheduleScan(0);
  }

  // ---------- バッジ ----------

  function makeBadge(id, taken) {
    const b = document.createElement('span');
    b.className = BADGE_CLASS;
    b.setAttribute('data-dpd-id', id);
    b.textContent = DPD.formatTaken(taken, settings.showTime);
    b.title = `撮影日時: ${DPD.formatTaken(taken, true)}`;
    return b;
  }

  function placeBadge(item, taken) {
    const { el, id, nameNode } = item;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const rowLike = rect.width > rect.height * 3;
    const badge = makeBadge(id, taken);
    if (rowLike && nameNode && nameNode.parentElement) {
      badge.classList.add('dpd-inline');
      nameNode.insertAdjacentElement('afterend', badge);
      return;
    }
    badge.classList.add(rowLike ? 'dpd-overlay-row' : 'dpd-overlay');
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
    el.appendChild(badge);
  }

  function renderBadges(items) {
    document.querySelectorAll('.' + BADGE_CLASS).forEach((b) => {
      const owner = b.closest('[data-id]');
      if (!settings.showBadges || !owner || owner.getAttribute('data-id') !== b.getAttribute('data-dpd-id')) b.remove();
    });
    if (!settings.showBadges) return;
    for (const item of items) {
      const taken = DPD.parseExifTime(dates.get(item.id));
      if (!taken) continue;
      // リスト表示で「撮影日時」列が出ている行には、名前の横のバッジは付けない
      const rowEl = item.el.closest('[role="row"]') || item.el;
      if (columnsActive && rowEl.querySelector(`.${COL_CLASS}[data-dpd-col="cell"]`)) {
        rowEl.querySelectorAll('.' + BADGE_CLASS).forEach((b) => b.remove());
        continue;
      }
      const existing = item.el.querySelector(`.${BADGE_CLASS}[data-dpd-id="${CSS.escape(item.id)}"]`);
      if (existing) {
        const text = DPD.formatTaken(taken, settings.showTime);
        if (existing.textContent !== text) existing.textContent = text;
        continue;
      }
      try { placeBadge(item, taken); } catch (e) { /* 画面構造が想定外なら何もしない */ }
    }
  }

  // ---------- 並べ替え ----------

  function docOrder(a, b) {
    if (a === b) return 0;
    return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }

  function compareForMode(a, b, mode) {
    if (mode) {
      const ta = DPD.parseExifTime(dates.get(a.id));
      const tb = DPD.parseExifTime(dates.get(b.id));
      if (ta && tb && ta.key !== tb.key) return (ta.key < tb.key ? -1 : 1) * (mode === 'asc' ? 1 : -1);
      if (ta && !tb) return -1;
      if (!ta && tb) return 1;
    }
    return (seq.get(a.id) || 0) - (seq.get(b.id) || 0);
  }

  // 写真が置かれている「席」はそのままに、席に座る写真だけを入れ替える。
  // フォルダや写真以外のファイルの位置は動かさない。
  // 画面上の見た目の位置（上から下、左から右の読み順）
  function visualKey(u) {
    const r = u.getBoundingClientRect();
    return { top: r.top || 0, left: r.left || 0, h: r.height || 0 };
  }

  function visuallyOrdered(units) {
    const keys = units.map(visualKey);
    if (keys.some((k) => !k.h)) return true; // 見えていない時は判定しない
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1], b = keys[i];
      if (b.top < a.top - 2) return false;
      if (Math.abs(b.top - a.top) <= 2 && b.left < a.left - 2) return false;
    }
    return true;
  }

  // 行の位置を style（top や transform）で決めている一覧向け:
  // 見た目の「席」の位置を入れ替える
  const POS_PROPS = ['top', 'left', 'transform', 'translate', 'insetBlockStart', 'insetInlineStart'];
  function swapPositions(desired) {
    const bySight = [...desired].sort((a, b) => {
      const ka = visualKey(a), kb = visualKey(b);
      return Math.abs(ka.top - kb.top) > 2 ? ka.top - kb.top : ka.left - kb.left;
    });
    const snaps = bySight.map((u) => {
      const o = {};
      for (const k of POS_PROPS) o[k] = u.style[k];
      return o;
    });
    if (snaps.every((o) => POS_PROPS.every((k) => !o[k]))) return false; // style で位置を決めていない
    desired.forEach((u, i) => {
      for (const k of POS_PROPS) if (u.style[k] !== snaps[i][k]) u.style[k] = snaps[i][k];
      u.setAttribute('data-dpd-pos', '1');
    });
    return true;
  }

  const diag = { lastGroups: 0, lastMoved: 0, lastVisualFix: 0, lastVisualFail: 0, lastSkippedOverlap: 0 };

  // 写真が置かれている「席」はそのままに、席に座る写真だけを入れ替える。
  // フォルダや写真以外のファイルの位置は動かさない。
  function permute(items, mode) {
    const groups = new Map();
    for (const it of items) {
      it.unit = unitOf(it.el);
      const section = (it.unit.parentElement && it.unit.parentElement.closest(SECTION_SELECTOR)) || document.body;
      if (!groups.has(section)) groups.set(section, []);
      groups.get(section).push(it);
    }
    let moved = false;
    Object.assign(diag, { lastGroups: groups.size, lastMoved: 0, lastVisualFix: 0, lastVisualFail: 0, lastSkippedOverlap: 0 });
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const units = group.map((x) => x.unit);
      if (new Set(units).size !== units.length) { diag.lastSkippedOverlap++; continue; } // 単位が重なる時は触らない
      const current = [...units].sort(docOrder);
      const desired = [...group].sort((a, b) => compareForMode(a, b, mode)).map((x) => x.unit);
      if (!current.every((u, i) => u === desired[i])) {
        const keep = saveView(current[0]);
        const slots = current.map((u) => {
          const mark = document.createComment('dpd-slot');
          u.parentNode.insertBefore(mark, u);
          return mark;
        });
        desired.forEach((u, i) => slots[i].parentNode.replaceChild(u, slots[i]));
        restoreView(keep);
        moved = true;
        diag.lastMoved++;
      }
      // 要素の順番を変えても見た目が変わらない一覧（位置を style で決めている）なら、位置を入れ替える
      if (!visuallyOrdered(desired)) {
        if (swapPositions(desired) && visuallyOrdered(desired)) { moved = true; diag.lastVisualFix++; }
        else diag.lastVisualFail++;
      }
    }
    return moved;
  }

  // 診断用: 画面の作りを、ファイル名や ID を含めずにまとめる
  function describeLayout() {
    const items = collectItems();
    const desc = (n) => {
      if (!n || n.nodeType !== 1) return null;
      const cs = getComputedStyle(n);
      return {
        tag: n.tagName.toLowerCase(), role: n.getAttribute('role') || '', children: n.childElementCount,
        hasDataId: n.hasAttribute('data-id'), display: cs.display, position: cs.position,
        styleTop: n.style.top || '', styleTransform: n.style.transform || '', order: cs.order
      };
    };
    const sample = items.slice(0, 3).map((it) => {
      const unit = unitOf(it.el);
      const chain = [];
      let n = it.el;
      for (let i = 0; i < 7 && n && n !== document.body; i++) { chain.push(desc(n)); n = n.parentElement; }
      const r = unit.getBoundingClientRect();
      return { unitIsEl: unit === it.el, unit: desc(unit), unitRect: [Math.round(r.top), Math.round(r.left), Math.round(r.height)], chain };
    });
    const headerRow = (() => { try { const l = findListLayout(); return l ? { headers: l.headers.length, modIdx: l.modIdx } : null; } catch (e) { return 'error'; } })();
    return {
      version: chrome.runtime.getManifest().version,
      view: location.pathname.replace(/[A-Za-z0-9_-]{20,}/g, '<id>'),
      sortMode, items: items.length, photos: items.filter((x) => DPD.isPhotoName(x.name)).length,
      datesKnown: items.filter((x) => DPD.parseExifTime(dates.get(x.id))).length,
      columnsActive, columnsBroken, listLayout: headerRow,
      sortMenusFound: (() => { try { return findSortMenus().length; } catch (e) { return 'error'; } })(),
      quickPaused: Date.now() < quickPausedUntil, diag: { ...diag }, scroll: { ...scrollDiag }, ime: (() => { try { return window.__dpdIme ? window.__dpdIme.dump() : null; } catch (e) { return 'error'; } })(), columns: { ...colDiag },
      sortCheck: (() => {
        try {
          if (!sortMode) return null;
          const photos = items.filter((x) => DPD.isPhotoName(x.name));
          const units = photos.map((x) => unitOf(x.el));
          const desired = [...photos].sort((a, b) => compareForMode(a, b, sortMode)).map((x) => unitOf(x.el));
          const dom = [...units].sort(docOrder);
          return { domMatches: dom.every((u, i) => u === desired[i]), visualOk: visuallyOrdered(desired),
            withDate: photos.filter((x) => DPD.parseExifTime(dates.get(x.id))).length };
        } catch (e) { return 'error'; }
      })(),
      sample
    };
  }

  // 撮影日を読み込み中の写真（リストの列やボタンの表示にも使う）
  let pendingIds = new Set();

  // 読み込み中の小さな表示（左下）。グリッド表示・リスト表示のどちらでも出す。
  function updateToast(items) {
    const photos = items.filter((x) => DPD.isPhotoName(x.name));
    pendingIds = new Set(photos.filter((x) => !dates.has(x.id)).map((x) => x.id));
    const pending = pendingIds.size;
    let toast = document.querySelector('.dpd-toast');
    // サインアウト中は読み込みが止まっているので出さない
    if (!pending || Date.now() < pausedUntil) {
      if (toast) toast.remove();
      return;
    }
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'dpd-toast';
      toast.setAttribute('role', 'status');
      const spin = document.createElement('span');
      spin.className = 'dpd-spin';
      const text = document.createElement('span');
      text.className = 'dpd-toast-text';
      toast.append(spin, text);
      document.body.appendChild(toast);
    }
    const text = `撮影日を読み込み中 ${photos.length - pending} / ${photos.length}`;
    const t = toast.querySelector('.dpd-toast-text');
    if (t && t.textContent !== text) t.textContent = text;
  }

  // ---------- 並べ替えメニューへの追加 ----------

  const ITEM_ROLES = '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"]';

  function textOf(n) { return (n.textContent || '').replace(/\s+/g, ' ').trim(); }

  function findSortMenus() {
    const menus = [];
    for (const menu of document.querySelectorAll('[role="menu"],[role="listbox"]')) {
      const items = [...menu.querySelectorAll(ITEM_ROLES)].filter((x) => !x.classList.contains(MENU_CLASS));
      const nameItem = items.find((x) => /^(名前|Name)$/.test(textOf(x)));
      const hasModified = items.some((x) => /最終更新|Last modified|Date modified/.test(textOf(x)));
      if (nameItem && hasModified) menus.push({ menu, nameItem, items });
    }
    return menus;
  }

  function closeMenu(menu) {
    const opts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    try {
      menu.dispatchEvent(new KeyboardEvent('keydown', opts));
      document.dispatchEvent(new KeyboardEvent('keydown', opts));
    } catch (e) { /* ignore */ }
  }

  function makeMenuItem(label, mode, menu, sample) {
    const item = document.createElement('div');
    item.className = MENU_CLASS;
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('tabindex', '-1');
    item.setAttribute('data-dpd-mode', mode);
    item.setAttribute('aria-checked', String(sortMode === mode));
    const check = document.createElement('span');
    check.className = 'dpd-check';
    check.textContent = '✓';
    const text = document.createElement('span');
    text.textContent = label;
    item.append(check, text);
    try {
      const cs = getComputedStyle(sample);
      item.style.fontFamily = cs.fontFamily;
      item.style.fontSize = cs.fontSize;
      item.style.color = cs.color;
    } catch (e) { /* ignore */ }
    const choose = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      if (ev.type !== 'click') return;
      setSortMode(mode);
      closeMenu(menu);
    };
    item.addEventListener('mousedown', choose, true);
    item.addEventListener('mouseup', choose, true);
    item.addEventListener('click', choose, true);
    item.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { choose(new MouseEvent('click')); ev.preventDefault(); ev.stopPropagation(); }
    }, true);
    return item;
  }

  function injectMenus() {
    const menus = findSortMenus();
    if (menus.length) rememberOpenTrigger();
    for (const { menu, nameItem } of menus) {
      const existing = menu.querySelectorAll('.' + MENU_CLASS);
      if (existing.length) {
        existing.forEach((x) => x.setAttribute('aria-checked', String(sortMode === x.getAttribute('data-dpd-mode'))));
        continue;
      }
      // ドライブの項目が選ばれたら、撮影日順をやめてドライブの並びに戻す
      if (!menu.__dpdListening) {
        menu.__dpdListening = true;
        menu.addEventListener('click', (ev) => {
          const hit = ev.target.closest && ev.target.closest(ITEM_ROLES);
          if (hit && !hit.classList.contains(MENU_CLASS) && sortMode) setSortMode('');
        }, true);
      }
      // 「名前」と同じグループ（並べ替えの基準）の最後に足す
      const groupParent = nameItem.parentElement;
      const sep = document.createElement('div');
      sep.className = 'dpd-menu-sep';
      sep.setAttribute('role', 'separator');
      const newer = makeMenuItem('撮影日（新しい順）', 'desc', menu, nameItem);
      const older = makeMenuItem('撮影日（古い順）', 'asc', menu, nameItem);
      const siblings = [...groupParent.children].filter((c) => c.matches(ITEM_ROLES) || c.querySelector(ITEM_ROLES));
      const last = siblings[siblings.length - 1] || nameItem;
      last.after(sep, newer, older);
    }
  }

  // ---------- 並べ替えボタンの表示 ----------
  // 撮影日順の間は、ドライブの並べ替えボタン（「名前」などと表示される所）を「撮影日（…）」に書き換える。
  // ドライブが描き直して元の文字に戻しても、見つけ次第また書き換える。
  const FIELD_RE = /^(名前|更新日時|最終更新|最終更新日|自分が最終更新した日|自分による最終更新|自分が最後に開いた日|最終閲覧日|最終閲覧|共有日|Name|Last modified|Last modified by me|Last opened by me|Date modified|Date opened)$/;
  const LABEL_ATTR = 'data-dpd-orig-label';
  const sortTriggers = new Set();

  function labelFor(mode) { return mode === 'asc' ? '撮影日（古い順）' : '撮影日（新しい順）'; }

  function rememberOpenTrigger() {
    for (const t of document.querySelectorAll('[aria-expanded="true"]')) {
      if (t.closest('[role="menu"],[role="tree"],nav,[role="navigation"]')) continue;
      sortTriggers.add(t);
    }
  }

  function triggerCandidates() {
    const out = new Set();
    for (const t of sortTriggers) if (t.isConnected) out.add(t); else sortTriggers.delete(t);
    for (const t of document.querySelectorAll('[aria-haspopup]:not([aria-haspopup="false"])')) {
      if (t.closest('[role="menu"],[role="tree"],nav,[role="navigation"],[role="dialog"]')) continue;
      out.add(t);
    }
    return out;
  }

  function fieldLeaves(root) {
    const leaves = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    let count = 0;
    while (n && count < 60) {
      if (n.childElementCount === 0 && !n.classList.contains(MENU_CLASS)) {
        const t = (n.textContent || '').trim();
        if (FIELD_RE.test(t) || n.hasAttribute(LABEL_ATTR)) leaves.push(n);
      }
      n = walker.nextNode();
      count++;
    }
    return leaves;
  }

  function relabelTriggers() {
    const wanted = sortMode ? labelFor(sortMode) : '';
    if (sortMode) {
      for (const t of triggerCandidates()) {
        for (const leaf of fieldLeaves(t)) {
          const text = (leaf.textContent || '').trim();
          if (text === wanted) continue;
          if (FIELD_RE.test(text)) {
            leaf.setAttribute(LABEL_ATTR, text);
            leaf.textContent = wanted;
          } else if (/^撮影日（/.test(text)) {
            leaf.textContent = wanted; // 新しい順 ⇔ 古い順の切り替え
          }
        }
      }
    } else {
      for (const leaf of document.querySelectorAll(`[${LABEL_ATTR}]`)) {
        // ドライブが別の項目名に書き換えていたら、そちらを優先して触らない
        if (/^撮影日（/.test((leaf.textContent || '').trim())) leaf.textContent = leaf.getAttribute(LABEL_ATTR);
        leaf.removeAttribute(LABEL_ATTR);
      }
    }
  }

  // 描き直しへの即時対応。ドライブと並べ替えの取り合いになった時は、しばらく即時対応を止める。
  let quickTimes = [];
  let quickPausedUntil = 0;

  function quickResort() {
    if (stopped || !sortMode || Date.now() < quickPausedUntil || typing()) return;
    try {
      if (location.href !== lastHref) return; // 画面が変わった時は通常の処理に任せる
      const moved = permute(collectItems(), sortMode);
      relabelTriggers();
      if (moved) {
        const now = Date.now();
        quickTimes = quickTimes.filter((t) => now - t < 1000);
        quickTimes.push(now);
        if (quickTimes.length > 15) quickPausedUntil = now + 5000;
      }
    } catch (e) { /* 想定外の画面構造なら何もしない */ }
  }

  // ---------- リスト表示の「撮影日時」列 ----------
  // リスト表示の見出し行で「更新日時（最終更新日）」の列を見つけ、そのすぐ左に「撮影日時」の列を足す。
  // セルは自前の簡単な要素で作り、ドライブの同じ列の class だけ借りて文字の見た目をそろえる。
  // 幅はスタイルシートで決めるので、スクロールで新しく描かれた行にもすぐ効く。
  // 列を足して見えなくなるなど形が崩れたら、列はやめて名前の横のバッジ表示に戻す。
  const COL_CLASS = 'dpd-col';
  const COL_HEADER_TEXT = '撮影日時';
  const COL_WIDTH = 150;
  // 見出しの文字の「先頭」で判定する（並べ替えボタンの見出しの中に「最終更新」が含まれることがあるため）
  const MODIFIED_RE = /^(更新日時|最終更新|Last modified|Date modified|Modified)/;
  const LIST_ATTR = 'data-dpd-list';
  let columnsBroken = false;
  let columnsActive = false;
  const colDiag = {};

  function visible(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function rectOf(n) {
    const r = n.getBoundingClientRect();
    const left = r.left || 0, width = r.width || 0;
    return { left: Math.round(left), right: Math.round(left + width), top: Math.round(r.top || 0), width: Math.round(width), height: Math.round(r.height || 0) };
  }

  function shownIn(el, row) {
    const r = rectOf(el), rr = rectOf(row);
    let vis = 'visible';
    try { vis = getComputedStyle(el).visibility; } catch (e) { /* ignore */ }
    return r.width > 0 && r.height > 0 && vis !== 'hidden' && r.left >= rr.left - 1 && r.right <= rr.right + 1;
  }

  // 自前のセル。タグ（th / td）と class だけドライブの同じ列から借りる
  function makeCell(src, kind, text) {
    const c = document.createElement(src.tagName === 'TH' || src.tagName === 'TD' ? src.tagName : 'div');
    c.className = `${src.className || ''} ${COL_CLASS}`.trim();
    c.setAttribute('data-dpd-col', kind);
    c.setAttribute('role', kind === 'header' ? 'columnheader' : 'gridcell');
    const span = document.createElement('span');
    span.className = 'dpd-col-text';
    span.textContent = text;
    c.appendChild(span);
    return c;
  }

  function setCellText(c, text) {
    let span = c.querySelector('.dpd-col-text');
    if (!span) {
      c.textContent = '';
      span = document.createElement('span');
      span.className = 'dpd-col-text';
      c.appendChild(span);
    }
    if (span.textContent !== text) span.textContent = text;
  }

  // 見出し行と「更新日時」の列の位置を探す。
  // ドライブのリスト表示は <table role="grid"> の中の <tr>／<th>／<td> で、
  // 見出しのセルに role が付いていないことがあるので、th や行の直下の子要素も見出しとして扱う。
  const ROW_SEL = 'tr, [role="row"]';
  const notOurs = (n) => !n.classList.contains(COL_CLASS);

  function headerCellsOf(row) {
    const byRole = [...row.querySelectorAll('[role="columnheader"], th')].filter(notOurs)
      .filter((h) => !(h.parentElement && h.parentElement.closest('[role="columnheader"], th')));
    if (byRole.length >= 2) return byRole;
    return [...row.children].filter(notOurs);
  }

  function findListLayout() {
    for (const headerRow of document.querySelectorAll(ROW_SEL)) {
      if (headerRow.closest('[role="menu"],[role="dialog"],[role="tree"],nav')) continue;
      if (headerRow.hasAttribute('data-id') || headerRow.querySelector('[data-id]')) continue;
      const headers = headerCellsOf(headerRow);
      if (headers.length < 2) continue;
      const modIdx = headers.findIndex((h) => MODIFIED_RE.test((h.textContent || '').trim()));
      if (modIdx < 0) continue;
      const nameIdx = headers.findIndex((h) => /^(名前|Name)/.test((h.textContent || '').trim()));
      if (nameIdx < 0) continue;
      if (!visible(headers[modIdx])) continue;
      return { headerRow, headers, modIdx, nameIdx };
    }
    return null;
  }

  // 1 行のセル。見出しと同じ数になる取り方を選ぶ
  function dataCells(row, count) {
    const direct = [...row.children].filter(notOurs);
    if (direct.length === count) return direct;
    const byRole = [...row.querySelectorAll('[role="gridcell"],[role="cell"],td')]
      .filter((c) => notOurs(c) && c.parentElement && !c.parentElement.closest('[role="gridcell"],[role="cell"],td'));
    if (byRole.length === count) return byRole;
    return direct.length > byRole.length ? direct : byRole;
  }

  // ファイルの行（data-id を持つ行）を集める
  function dataRows(headerRow) {
    const rows = new Set();
    for (const el of document.querySelectorAll('[data-id]')) {
      if (!DPD.isLikelyFileId(el.getAttribute('data-id'))) continue;
      const row = el.closest(ROW_SEL);
      if (!row || row === headerRow) continue;
      if (row.closest('[role="menu"],[role="dialog"],[role="tree"],nav,[role="navigation"]')) continue;
      rows.add(row);
    }
    return [...rows];
  }

  function columnTextFor(id) {
    const t = dates.has(id) ? DPD.parseExifTime(dates.get(id)) : null;
    if (t) return DPD.formatTaken(t, true);
    if (pendingIds.has(id)) return '読み込み中…';
    return '—';
  }

  // 幅のスタイルシート。足した列は固定幅、名前の列はその分だけ縮める（見出しと全行で同じ幅にする）
  let styleEl = null;
  let styleText = '';
  function applyWidthStyle(nameIdx, nameWidth) {
    const css = `
      .${COL_CLASS} { flex: 0 0 ${COL_WIDTH}px !important; width: ${COL_WIDTH}px !important; min-width: ${COL_WIDTH}px !important; max-width: ${COL_WIDTH}px !important; box-sizing: border-box !important; display: flex !important; align-items: center !important; overflow: hidden !important; visibility: visible !important; }
      .${COL_CLASS} .dpd-col-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .${COL_CLASS} .dpd-col-arrow { display: inline-flex; align-items: center; flex: 0 0 auto; margin-left: 4px; }
      .${COL_CLASS} .dpd-col-arrow svg { transition: transform 0.15s; }
      [${LIST_ATTR}][data-dpd-sorting] [data-dpd-drive-arrow] { visibility: hidden !important; }
      ${nameWidth > 0 ? `[${LIST_ATTR}] tr > :nth-child(${nameIdx + 1}):not(.${COL_CLASS}), [${LIST_ATTR}] [role="row"] > :nth-child(${nameIdx + 1}):not(.${COL_CLASS}) { flex: 0 0 ${nameWidth}px !important; width: ${nameWidth}px !important; max-width: ${nameWidth}px !important; min-width: 0 !important; box-sizing: border-box !important; }` : ''}
    `;
    if (!styleEl || !styleEl.isConnected) {
      styleEl = document.createElement('style');
      styleEl.className = COL_CLASS + '-style';
      (document.head || document.documentElement).appendChild(styleEl);
      styleText = '';
    }
    if (css !== styleText) {
      styleEl.textContent = css;
      styleText = css;
    }
  }

  function removeColumns() {
    document.querySelectorAll('.' + COL_CLASS).forEach((n) => n.remove());
    document.querySelectorAll(`[${LIST_ATTR}]`).forEach((n) => { n.removeAttribute(LIST_ATTR); n.removeAttribute('data-dpd-sorting'); });
    document.querySelectorAll('[data-dpd-drive-arrow]').forEach((n) => n.removeAttribute('data-dpd-drive-arrow'));
    if (styleEl) { styleEl.remove(); styleEl = null; styleText = ''; }
    columnsActive = false;
  }

  function placeBefore(target, el) {
    if (el.nextElementSibling !== target) target.before(el);
  }

  // ---- 並べ替えの矢印 ----
  // ドライブの見出しで、今並べ替えに使われている列の矢印（svg）を見つける。
  // その矢印を写して「撮影日時」の見出しに使い（形・大きさ・色をそろえる）、
  // 撮影日順の間はドライブ側の矢印を隠す（ドライブの見出しを押せば元に戻る）。
  let arrowTemplate = null; // { node, dir: 'asc' | 'desc' }

  // 矢印の「まとまり」: 矢印の svg と、その下に敷かれた水色の丸などを含む小さな入れ物。
  // svg から親へたどり、見出しの文字を含まない小さな（48px 以下の）要素までを一つとみなす。
  function arrowContainer(svg, header) {
    let best = svg;
    let n = svg.parentElement;
    while (n && n !== header && header.contains(n)) {
      const r = rectOf(n);
      if (!(r.width > 0) || r.width > 56 || r.height > 56) break;
      if (n.querySelectorAll('svg').length > 1) break;
      if ((n.textContent || '').trim()) break; // 見出しの文字まで含んだら止める
      best = n;
      n = n.parentElement;
    }
    return best;
  }

  function findDriveArrow(headers) {
    const usable = (svg) => svg && !svg.closest('[aria-haspopup], button, [role="button"], .' + COL_CLASS);
    const pick = (h, dir) => {
      const svg = [...h.querySelectorAll('svg')].find(usable);
      return svg ? { svg, box: arrowContainer(svg, h), dir, header: h } : null;
    };
    for (const h of headers) {
      const sort = (h.getAttribute('aria-sort') || '').toLowerCase();
      if (sort !== 'ascending' && sort !== 'descending') continue;
      const f = pick(h, sort === 'descending' ? 'desc' : 'asc');
      if (f) return f;
    }
    for (const h of headers) {
      if (h.querySelector('[aria-haspopup]')) continue;
      const f = pick(h, 'asc');
      if (f) return f;
    }
    return null;
  }

  // 見た目に関わるスタイルを、写した要素に直接書き込む（ドライブの class が効かない場所でも同じ見た目にする）
  const LOOK_PROPS = ['display', 'position', 'top', 'right', 'bottom', 'left', 'width', 'height', 'minWidth', 'minHeight',
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'boxSizing', 'backgroundColor', 'backgroundImage', 'borderRadius', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius',
    'borderBottomRightRadius', 'borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderRightWidth', 'borderRightStyle',
    'borderRightColor', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor', 'borderLeftWidth', 'borderLeftStyle',
    'borderLeftColor', 'color', 'fill', 'stroke', 'opacity', 'alignItems', 'justifyContent', 'flexShrink', 'overflow', 'verticalAlign'];

  function inlineLook(orig, copy) {
    let cs;
    try { cs = getComputedStyle(orig); } catch (e) { return; }
    for (const k of LOOK_PROPS) { if (cs[k]) copy.style[k] = cs[k]; }
    copy.style.visibility = 'visible';
    // ::before / ::after で描かれた丸も、中に要素を作って写す
    for (const pseudo of ['::before', '::after']) {
      let ps;
      try { ps = getComputedStyle(orig, pseudo); } catch (e) { continue; }
      if (!ps || !ps.content || ps.content === 'none') continue;
      const bg = ps.backgroundColor;
      if (!bg || bg === 'transparent' || /rgba\(.*,\s*0\)$/.test(bg)) continue;
      const dot = document.createElement('span');
      dot.className = 'dpd-col-arrow-bg';
      for (const k of ['position', 'top', 'right', 'bottom', 'left', 'width', 'height', 'backgroundColor', 'borderTopLeftRadius',
        'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius', 'opacity', 'transform']) {
        if (ps[k]) dot.style[k] = ps[k];
      }
      if (!dot.style.position || dot.style.position === 'static') dot.style.position = 'absolute';
      dot.style.pointerEvents = 'none';
      if (!copy.style.position || copy.style.position === 'static') copy.style.position = 'relative';
      if (pseudo === '::before') copy.insertBefore(dot, copy.firstChild); else copy.appendChild(dot);
      if (pseudo === '::before') { const svg = copy.querySelector('svg'); if (svg) svg.style.position = 'relative'; }
    }
  }

  function copyArrow(box) {
    const c = box.cloneNode(true);
    const origs = [box, ...box.querySelectorAll('*')];
    const copies = [c, ...c.querySelectorAll('*')];
    origs.forEach((o, i) => { if (copies[i]) inlineLook(o, copies[i]); });
    for (const n of [c, ...c.querySelectorAll('*')]) {
      for (const a of [...n.attributes]) if (/^(on|js|data-|id$|aria-|tabindex$|role$)/i.test(a.name)) n.removeAttribute(a.name);
    }
    c.setAttribute('aria-hidden', 'true');
    // 入れ物ごと写すので、位置は自分の見出しの中で普通に並べる
    c.style.position = c.style.position === 'absolute' || c.style.position === 'fixed' ? 'relative' : c.style.position;
    c.style.top = c.style.left = c.style.right = c.style.bottom = '';
    c.style.margin = '0';
    return c;
  }

  function describeArrow(found) {
    if (!found) return null;
    const chain = [];
    let n = found.svg;
    for (let i = 0; i < 5 && n && n !== found.header.parentElement; i++) {
      let cs = {}, before = {}, after = {};
      try { cs = getComputedStyle(n); before = getComputedStyle(n, '::before'); after = getComputedStyle(n, '::after'); } catch (e) { /* ignore */ }
      const r = rectOf(n);
      chain.push({
        tag: n.tagName.toLowerCase(), isBox: n === found.box, w: r.width, h: r.height,
        bg: cs.backgroundColor || '', radius: cs.borderTopLeftRadius || '', position: cs.position || '',
        beforeBg: before.content && before.content !== 'none' ? before.backgroundColor : '',
        afterBg: after.content && after.content !== 'none' ? after.backgroundColor : ''
      });
      if (n === found.header) break;
      n = n.parentElement;
    }
    return { dir: found.dir, chain };
  }

  function updateArrows(headers, head, table) {
    const found = findDriveArrow(headers);
    const mark = found ? found.box : null;
    document.querySelectorAll('[data-dpd-drive-arrow]').forEach((n) => { if (n !== mark) n.removeAttribute('data-dpd-drive-arrow'); });
    if (found) {
      mark.setAttribute('data-dpd-drive-arrow', '1');
      if (!arrowTemplate || arrowTemplate.source !== mark || arrowTemplate.dir !== found.dir) {
        arrowTemplate = { node: copyArrow(mark), dir: found.dir, source: mark };
      }
      colDiag.arrow = describeArrow(found);
    }
    if (table) table.toggleAttribute('data-dpd-sorting', !!sortMode);

    let box = head.querySelector('.dpd-col-arrow');
    if (!sortMode) { if (box) box.remove(); return; }
    if (!box) {
      box = document.createElement('span');
      box.className = 'dpd-col-arrow';
      head.appendChild(box);
    }
    const kind = arrowTemplate ? 'svg' : 'text';
    if (box.getAttribute('data-kind') !== kind || (kind === 'svg' && box.__tpl !== arrowTemplate)) {
      box.textContent = '';
      if (kind === 'svg') box.appendChild(arrowTemplate.node.cloneNode(true));
      box.setAttribute('data-kind', kind);
      box.__tpl = arrowTemplate;
    }
    if (kind === 'svg') {
      // 回すのは矢印（svg）だけ。下の丸はそのまま
      const svg = box.querySelector('svg');
      const flip = sortMode !== arrowTemplate.dir;
      if (svg) svg.style.transform = flip ? 'rotate(180deg)' : '';
    } else {
      const t = sortMode === 'asc' ? '↑' : '↓';
      if (box.textContent !== t) box.textContent = t;
    }
  }

  function renderColumns() {
    if (columnsBroken || settings.showColumn === false) { if (columnsActive) removeColumns(); return; }
    const layout = findListLayout();
    if (!layout) { if (columnsActive) removeColumns(); return; }
    const { headerRow, headers, modIdx, nameIdx } = layout;

    // 一覧（表）に印を付け、幅のスタイルを当てる
    const table = headerRow.closest('table, [role="grid"], [role="treegrid"], [role="table"]') || headerRow.parentElement;
    if (table && !table.hasAttribute(LIST_ATTR)) table.setAttribute(LIST_ATTR, '1');
    const rowWidth = rectOf(headerRow).width;
    const others = headers.reduce((sum, h, i) => (i === nameIdx ? sum : sum + rectOf(h).width), 0);
    let nameWidth = Math.floor(rowWidth - others - COL_WIDTH - 4);
    if (!(rowWidth > 0)) nameWidth = 0;               // 大きさが分からない時は名前の列に触らない
    else nameWidth = Math.max(120, nameWidth);
    applyWidthStyle(nameIdx, nameWidth);

    // 見出し（「更新日時」のすぐ左）
    let head = headerRow.querySelector(`.${COL_CLASS}[data-dpd-col="header"]`);
    const created = !head;
    if (!head) {
      head = makeCell(headers[modIdx], 'header', COL_HEADER_TEXT);
      head.title = 'クリックで撮影日順（新しい順 ⇔ 古い順）';
      head.style.cursor = 'pointer';
    }
    placeBefore(headers[modIdx], head);
    if (created && !shownIn(head, headerRow)) {
      colDiag.lastFailure = { head: rectOf(head), row: rectOf(headerRow) };
      columnsBroken = true;
      removeColumns();
      return;
    }
    head.classList.toggle('dpd-col-active', !!sortMode);
    head.classList.toggle('dpd-col-loading', pendingIds.size > 0 && Date.now() >= pausedUntil);
    setCellText(head, COL_HEADER_TEXT);
    try { updateArrows(headers, head, table); } catch (e) { /* 矢印の形が想定外でも列は出す */ }

    // 各行（ドライブが行を使い回しても、ファイルが変わればセルを作り直す）
    let firstRowInfo = null;
    for (const row of dataRows(headerRow)) {
      const idEl = row.matches('[data-id]') ? row : row.querySelector('[data-id]');
      if (!idEl) continue;
      const id = idEl.getAttribute('data-id');
      const cells = dataCells(row, headers.length);
      if (cells.length !== headers.length) continue;
      const ours = row.querySelectorAll(`.${COL_CLASS}[data-dpd-col="cell"]`);
      let cell = ours[0] || null;
      for (let i = 1; i < ours.length; i++) ours[i].remove();
      if (cell && cell.getAttribute('data-dpd-id') !== id) { cell.remove(); cell = null; }
      const text = columnTextFor(id);
      if (!cell) {
        cell = makeCell(cells[modIdx], 'cell', text);
        cell.setAttribute('data-dpd-id', id);
      }
      placeBefore(cells[modIdx], cell);
      setCellText(cell, text);
      cell.classList.toggle('dpd-col-pending', pendingIds.has(id));
      if (!firstRowInfo) {
        firstRowInfo = { cells: cells.length, row: rectOf(row), cellWidths: cells.map((c) => rectOf(c).width), ourCell: rectOf(cell), ourCellShown: shownIn(cell, row) };
      }
    }
    Object.assign(colDiag, {
      headerTexts: headers.map((h) => (h.textContent || '').trim().slice(0, 20)),
      headerWidths: headers.map((h) => rectOf(h).width),
      headerSort: headers.map((h) => h.getAttribute('aria-sort') || ''),
      headerSvgs: headers.map((h) => h.querySelectorAll('svg').length),
      arrowFound: !!arrowTemplate, arrowDir: arrowTemplate ? arrowTemplate.dir : '',
      modIdx, nameIdx, nameWidth,
      headerRow: rectOf(headerRow), ourHeader: rectOf(head), ourHeaderShown: shownIn(head, headerRow),
      firstRow: firstRowInfo
    });
    columnsActive = true;
  }

  // ---------- 文字入力中は何もしない ----------
  // 「説明を追加」などの入力欄で日本語を変換している間に画面を触ると、変換が途中で確定されることがある。
  // 変換中（compositionstart〜compositionend）と、入力欄にフォーカスがある間は、並べ直し・列の描画・
  // フォーカスの戻しをしない。入力欄の中の変化も無視する。
  let composing = false;
  const EDITABLE_SEL = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]';
  function isEditable(n) {
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return !!(el && el.closest && (el.closest(EDITABLE_SEL) || el.isContentEditable));
  }
  // 入力欄にフォーカスがあっても、最後のキー入力から少し経てば（検索欄に残ったままの時など）普段どおり動く
  let lastTypedAt = 0;
  const TYPING_QUIET_MS = 1500;
  function typing() {
    if (composing) return true;
    const ed = isEditable(document.activeElement);
    return ed && Date.now() - lastTypedAt < TYPING_QUIET_MS;
  }

  // ---------- スクロール位置を守る ----------
  // 写真の並べ直しで要素を付け替えると、ブラウザがスクロール位置を調整したり、
  // 選んでいた写真から操作の焦点（フォーカス）が外れたりすることがある。前後で元に戻す。
  function scrollersOf(el) {
    const out = [];
    for (let n = el && el.parentElement; n && n !== document.body; n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 1) {
        let oy = '';
        try { oy = getComputedStyle(n).overflowY; } catch (e) { /* ignore */ }
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') out.push(n);
      }
    }
    if (document.scrollingElement) out.push(document.scrollingElement);
    return out;
  }

  function saveView(el) {
    return {
      scrolls: scrollersOf(el).map((n) => [n, n.scrollTop, n.scrollLeft]),
      active: document.activeElement
    };
  }

  function restoreView(v) {
    for (const [n, top, left] of v.scrolls) {
      if (n.scrollTop !== top) { n.scrollTop = top; scrollDiag.restoredAfterMove++; }
      if (n.scrollLeft !== left) n.scrollLeft = left;
    }
    const a = v.active;
    if (!composing && a && a !== document.body && a.isConnected && document.activeElement !== a && !isEditable(document.activeElement)) {
      try { a.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  // 写真をクリックした直後に、クリックした写真が見えなくなるほど一気にスクロールされたら元に戻す。
  // （詳細パネルを開いたまま別の写真を選ぶと、ずっと下まで飛ぶことがあるため）
  // ホイールやキー操作など、自分でスクロールした時は何もしない。
  const scrollDiag = { restoredAfterMove: 0, clickJumpsUndone: 0, lastJump: 0 };
  let clickGuard = null;

  function inView(el, scroller) {
    const r = el.getBoundingClientRect();
    const isRoot = scroller === document.scrollingElement;
    const top = isRoot ? 0 : scroller.getBoundingClientRect().top;
    const bottom = isRoot ? window.innerHeight : scroller.getBoundingClientRect().bottom;
    return r.bottom > top && r.top < bottom;
  }

  function startClickGuard(ev) {
    clickGuard = null;
    if (stopped || ev.button !== 0) return;
    const item = ev.target && ev.target.closest && ev.target.closest('[data-id]');
    if (!item || ev.target.closest('.' + COL_CLASS + '[data-dpd-col="header"]')) return;
    const scrollers = scrollersOf(item).filter((n) => n !== document.scrollingElement || n.scrollTop > 0);
    if (!scrollers.length) return;
    clickGuard = { id: item.getAttribute('data-id'), until: Date.now() + 2500, scrolls: scrollers.map((n) => [n, n.scrollTop]) };
  }

  function onAnyScroll(ev) {
    const g = clickGuard;
    if (!g) return;
    if (Date.now() > g.until) { clickGuard = null; return; }
    const target = ev.target === document ? document.scrollingElement : ev.target;
    const rec = g.scrolls.find(([n]) => n === target);
    if (!rec) return;
    const [scroller, before] = rec;
    const jump = scroller.scrollTop - before;
    if (Math.abs(jump) < 40) return;
    let item = null;
    for (const n of document.querySelectorAll('[data-id]')) { if (n.getAttribute('data-id') === g.id) { item = n; break; } }
    if (item && inView(item, scroller)) return; // クリックした写真が見えていれば普通のスクロール
    scrollDiag.lastJump = Math.round(jump);
    scrollDiag.clickJumpsUndone++;
    scroller.scrollTop = before;
  }

  function cancelClickGuard() { clickGuard = null; }

  // ---------- 全体 ----------

  async function scan() {
    if (stopped || !alive()) { shutdown(); return; }
    if (location.href !== lastHref) {
      lastHref = location.href;
      seq = new Map();
      seqCounter = 0;
      for (const [id, t] of dates) if (t === null) dates.delete(id);
    }
    if (typing()) { scheduleScan(TYPING_QUIET_MS); return; } // 入力の手が止まってから続ける
    try { injectMenus(); } catch (e) { /* メニューの形が想定外なら何もしない */ }
    try { relabelTriggers(); } catch (e) { /* ボタンの形が想定外なら何もしない */ }
    const items = collectItems();
    updateToast(items);
    try { renderColumns(); } catch (e) { /* 想定外の画面構造なら何もしない */ }
    renderBadges(items);
    if (sortMode) {
      permute(items, sortMode);
    } else if (restorePending) {
      restorePending = false;
      permute(items, '');
    }
    if (items.length) await fetchDates(items);
  }

  function start() {
    chrome.storage.sync.get({ showBadges: true, showTime: false, showColumn: true }, (s) => {
      if (chrome.runtime.lastError) return;
      settings = s;
      scheduleScan(0);
    });
    chrome.storage.local.get({ sortMode: '' }, (s) => {
      if (chrome.runtime.lastError) return;
      sortMode = s.sortMode === 'asc' || s.sortMode === 'desc' ? s.sortMode : '';
      scheduleScan(0);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync') {
        if (changes.showBadges) settings.showBadges = changes.showBadges.newValue !== false;
        if (changes.showTime) settings.showTime = !!changes.showTime.newValue;
        if (changes.showColumn) settings.showColumn = changes.showColumn.newValue !== false;
      }
      if (area === 'local' && changes.sortMode) {
        const v = changes.sortMode.newValue;
        const next = v === 'asc' || v === 'desc' ? v : '';
        if (!next && sortMode) restorePending = true;
        sortMode = next;
      }
      scheduleScan(0);
    });
    // リスト表示の列見出し（名前・最終更新など）を押したら、ドライブの並びに戻す
    document.addEventListener('click', (ev) => {
      const header = ev.target.closest && ev.target.closest('[role="columnheader"], th');
      if (header && header.classList.contains(COL_CLASS)) {
        ev.preventDefault();
        ev.stopPropagation();
        setSortMode(sortMode === 'desc' ? 'asc' : 'desc');
        return;
      }
      if (header && sortMode) setSortMode('');
    }, true);
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id || !msg || msg.type !== 'diagnose') return false;
      let info;
      try { info = describeLayout(); } catch (e) { sendResponse({ ok: false, error: String(e) }); return false; }
      // ドライブの中に埋め込まれた枠（詳細パネルなど）での入力の記録も添える
      try {
        chrome.storage.local.get({ imeFrames: {} }, (o) => {
          info.imeFrames = chrome.runtime.lastError ? 'error' : o.imeFrames;
          sendResponse({ ok: true, info });
        });
        return true;
      } catch (e) {
        sendResponse({ ok: true, info });
        return false;
      }
    });
    observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const nodes = [...m.addedNodes, ...m.removedNodes];
        const ours = (n) => n.nodeType === 8 || (n.nodeType === 1 && n.classList &&
          (n.classList.contains(BADGE_CLASS) || n.classList.contains('dpd-toast') || n.classList.contains(COL_CLASS)));
        if (nodes.length && nodes.every(ours)) continue;
        if (isEditable(m.target)) continue; // 入力欄の中の変化は関係ない
        if (typing()) { scheduleScan(); return; } // 変換中・入力中は画面を触らない
        // ドライブが一覧を描き直した（写真をクリックした時など）ら、画面に出る前にすぐ並べ直す。
        // MutationObserver の処理は描画より先に走るので、元の並びが一瞬見えることがなくなる。
        quickResort();
        try { if (!stopped) renderColumns(); } catch (e) { /* 何もしない */ }
        scheduleScan();
        return;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-id', 'aria-expanded', 'style'] });
    window.addEventListener('resize', () => scheduleScan());
    document.addEventListener('pointerdown', startClickGuard, true);
    document.addEventListener('compositionstart', () => { composing = true; }, true);
    const noteTyping = (ev) => { if (isEditable(ev.target)) lastTypedAt = Date.now(); };
    for (const t of ['keydown', 'beforeinput', 'input', 'focusin']) document.addEventListener(t, noteTyping, true);
    document.addEventListener('compositionend', () => { composing = false; scheduleScan(300); }, true);
    document.addEventListener('scroll', onAnyScroll, true);
    for (const t of ['wheel', 'touchmove', 'keydown']) document.addEventListener(t, cancelClickGuard, { capture: true, passive: true });
    setInterval(() => {
      if (stopped) return;
      if (pausedUntil && Date.now() >= pausedUntil) {
        pausedUntil = 0;
        scheduleScan(0);
      } else if (location.href !== lastHref) {
        scheduleScan(0);
      }
    }, 1500);
  }

  try { start(); } catch (e) { /* 何もしない */ }
})();
