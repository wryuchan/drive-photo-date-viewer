// ドライブの入力欄（詳細パネルの「説明を追加」など）で、日本語入力なのに
// 1文字目だけ半角で確定されてしまう問題への回避策（試験中）。
// 拡張機能をオフにしても起きる、ドライブ側の問題。
// ドライブのショートカット処理などが、変換の始まりのキー入力（keyCode 229）にも反応して
// 入力欄を触るために、変換が始まる前に確定されていると見ている。
// そこで、入力欄の中で変換に関わるキー入力は、ドライブのページの処理へ渡さないようにする。
// 文字の入力そのもの（ブラウザと日本語入力の動き）は止めない。
// ドライブより先に受け取るため、ページの読み込み開始時（document_start）に登録する。
(() => {
  if (window.__dpdIme) return;
  // ドライブのページの中（ドライブの中に埋め込まれた枠も含む）だけで動く
  const isTop = window.top === window;
  let inDrive = false;
  try {
    if (isTop) inDrive = location.hostname === 'drive.google.com';
    else {
      const anc = location.ancestorOrigins ? [...location.ancestorOrigins] : [];
      inDrive = anc.length > 0 && anc[anc.length - 1] === 'https://drive.google.com';
    }
  } catch (e) { inDrive = false; }
  if (!inDrive) return;
  const frameKey = isTop ? 'top' : `${location.origin}#${Math.random().toString(36).slice(2, 7)}`;
  let enabled = true;
  const log = [];
  const ids = new WeakMap();
  let nextId = 1;
  const t0 = Date.now();
  const stats = { blocked: 0 };

  const EDITABLE_SEL = 'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
  function targetOf(ev) {
    const p = ev.composedPath ? ev.composedPath() : [];
    return (p[0] && p[0].nodeType === 1 ? p[0] : ev.target);
  }
  function editableOf(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.isContentEditable) return el;
    const e = el.closest && el.closest(EDITABLE_SEL);
    if (!e) return null;
    if (e.tagName === 'INPUT' && !/^(text|search|url|email|tel|password|)$/i.test(e.type || '')) return null;
    return e;
  }
  function idOf(el) {
    if (!el) return 0;
    if (!ids.has(el)) ids.set(el, nextId++);
    return ids.get(el);
  }
  // 調査用の記録。打った文字そのものは残さない
  function note(type, ev, extra) {
    const el = targetOf(ev);
    const ed = editableOf(el);
    log.push(Object.assign({
      t: Date.now() - t0, type,
      tag: el && el.tagName ? el.tagName.toLowerCase() : '', role: (el && el.getAttribute && el.getAttribute('role')) || '',
      editable: !!ed, el: idOf(ed || el), active: idOf(document.activeElement)
    }, extra || {}));
    if (log.length > 40) log.shift();
    saveSoon();
  }

  // 埋め込まれた枠の中の記録は、調査情報に入れるため Chrome の中に一時保存する（打った文字は含まない）
  let saveTimer = null;
  function saveSoon() {
    if (isTop || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        chrome.storage.local.get({ imeFrames: {} }, (o) => {
          if (chrome.runtime.lastError) return;
          const frames = o.imeFrames || {};
          const now = Date.now();
          for (const k of Object.keys(frames)) if (now - (frames[k].at || 0) > 30 * 60 * 1000) delete frames[k];
          frames[frameKey] = { at: now, enabled, blocked: stats.blocked, events: log.slice(-40) };
          chrome.storage.local.set({ imeFrames: frames });
        });
      } catch (e) { /* 拡張機能が止まっている時は何もしない */ }
    }, 700);
  }

  function onKey(ev) {
    const ed = editableOf(targetOf(ev));
    const ime = ev.isComposing || ev.keyCode === 229;
    if (ev.type === 'keydown') {
      note('keydown', ev, { k229: ev.keyCode === 229, composing: !!ev.isComposing, letter: /^[a-z]$/i.test(ev.key || ''), mod: !!(ev.ctrlKey || ev.metaKey || ev.altKey) });
    }
    if (enabled && ed && ime) {
      // ドライブのページ側の処理には渡さない（既定の動き＝日本語入力はそのまま）
      ev.stopImmediatePropagation();
      if (ev.type === 'keydown') { stats.blocked++; log[log.length - 1].blocked = true; }
    }
  }
  for (const t of ['keydown', 'keypress', 'keyup']) window.addEventListener(t, onKey, true);
  // v3.8.1 の調査で、1文字目の変換が始まった直後（最初の文字が入った時）に、変換が終わる合図なしに
  // 打ち切られていた。入力欄が空から文字ありに変わったのを見て、ドライブが入力欄の中身を描き直すため
  // と見ている。そこで、変換の途中の入力の知らせ（beforeinput / input）はドライブに渡さず、
  // 変換が終わった時に、まとめて1回だけ「入力があった」と知らせる。
  let compTarget = null;
  let compMutations = 0;
  let compObserver = null;
  function onComposition(ev) {
    const ed = editableOf(targetOf(ev));
    if (ev.type === 'compositionstart') {
      const restarted = !!compTarget; // 前の変換が終わる合図なしに次が始まった
      note('compositionstart', ev, restarted ? { restartedWithoutEnd: true, mutationsBefore: compMutations } : null);
      compTarget = ed;
      compMutations = 0;
      if (compObserver) compObserver.disconnect();
      if (ed && typeof MutationObserver === 'function') {
        compObserver = new MutationObserver((ms) => { for (const m of ms) if (m.type === 'childList' || m.type === 'attributes') compMutations++; });
        compObserver.observe(ed, { childList: true, subtree: true, attributes: true });
      }
      return;
    }
    // compositionend
    note('compositionend', ev, { mutations: compMutations });
    if (compObserver) { compObserver.disconnect(); compObserver = null; }
    const target = compTarget || ed;
    compTarget = null;
    if (enabled && target && target.isConnected) {
      // ドライブに、確定した文字が入ったことを知らせる（保存などのため）
      setTimeout(() => {
        try {
          const ie = typeof InputEvent === 'function'
            ? new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: null })
            : new Event('input', { bubbles: true, composed: true });
          passThrough = true;
          target.dispatchEvent(ie);
        } catch (e) { /* ignore */ } finally { passThrough = false; }
      }, 0);
    }
  }
  let passThrough = false;
  window.addEventListener('compositionstart', onComposition, true);
  window.addEventListener('compositionend', onComposition, true);

  function onInput(ev) {
    if (passThrough) return;
    const ed = editableOf(targetOf(ev));
    const comp = ev.isComposing || /Composition/.test(ev.inputType || '');
    const block = enabled && ed && comp;
    if (ev.type === 'beforeinput' || !comp) note(ev.type, ev, { inputType: ev.inputType || '', composing: !!ev.isComposing, blocked: !!block });
    if (block) ev.stopImmediatePropagation(); // 既定の動き（文字が入ること）は止めない
  }
  window.addEventListener('focusin', (ev) => note('focusin', ev), true);
  window.addEventListener('beforeinput', onInput, true);
  window.addEventListener('input', onInput, true);

  try {
    chrome.storage.sync.get({ imeFix: true }, (s) => { if (!chrome.runtime.lastError) enabled = s.imeFix !== false; });
    chrome.storage.onChanged.addListener((c, area) => { if (area === 'sync' && c.imeFix) enabled = c.imeFix.newValue !== false; });
  } catch (e) { /* 拡張機能が止まっている時は何もしない */ }

  if (isTop) { try { chrome.storage.local.remove('imeFrames'); } catch (e) { /* ignore */ } }
  window.__dpdIme = { dump: () => ({ enabled, blocked: stats.blocked, events: log.slice() }) };
})();
