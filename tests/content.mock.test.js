// NODE_PATH=<jsdom のある node_modules> node --test tests/content.mock.test.js
// 本物の Drive の DOM ではなく、それらしい模擬ページで content script の動きを確かめる。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const EXT = path.join(__dirname, '..');

const id = (c, n) => `1${c.repeat(31)}${n}`;
const IDS = { a: id('A', 1), b: id('B', 2), c: id('C', 3), d: id('D', 4), f: id('F', 5), p: id('P', 6), x: id('X', 7) };
const DATES = { [IDS.a]: '2019:03:01 08:00:00', [IDS.b]: '2024:07:20 19:45:00', [IDS.c]: '2021:01:02 03:04:05', [IDS.d]: '' };

function tile(key, name, w = 200, h = 200) {
  return `<div class="wrap"><div data-id="${IDS[key]}" data-w="${w}" data-h="${h}"><div><img></div><div>${name}</div></div></div>`;
}

function setup({ url, respond, stored = {} }) {
  // グリッドは「行ごとの入れ物」に分かれている形にしておく（行をまたいだ入れ替えも確かめる）
  const dom = new JSDOM(`<!doctype html><body>
    <nav><div data-id="${IDS.x}" data-w="200" data-h="30"><span>nav.jpg</span></div></nav>
    <div class="toolbar"><div role="button" aria-haspopup="menu" id="sortbtn"><span class="lbl">名前</span><span>↑</span></div>
      <div role="button" aria-haspopup="menu" id="newbtn"><span>新規</span></div></div>
    <div role="row"><div role="columnheader" id="colname">名前</div><div role="columnheader">最終更新日</div></div>
    <div role="grid" id="grid">
      <div class="row">${tile('f', 'フォルダ')}${tile('a', 'old.jpg')}</div>
      <div class="row">${tile('p', 'memo.pdf')}${tile('d', 'noexif.jpg')}</div>
      <div class="row">${tile('b', 'new.JPG')}${tile('c', 'mid.heic')}</div>
    </div>
    <div role="menu" id="sortmenu">
      <div class="grp">
        <div role="menuitemradio" aria-checked="true" id="m-name">名前</div>
        <div role="menuitemradio" id="m-mod">最終更新日</div>
        <div role="menuitemradio">自分が最後に開いた日</div>
      </div>
      <div class="grp2"><div role="menuitemradio">A～Z</div></div>
    </div>
    <div role="menu" id="newmenu"><div role="menuitem">フォルダ</div><div role="menuitem">ファイルのアップロード</div></div>
  </body>`, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = function () {
    const el = this.closest('[data-w]');
    return { width: el ? Number(el.dataset.w) : 0, height: el ? Number(el.dataset.h) : 0 };
  };
  w.CSS = w.CSS || {};
  w.CSS.escape = (s) => s;
  const sent = [];
  const local = { ...stored };
  const changeListeners = [];
  w.chrome = {
    runtime: { id: 'ext', lastError: null, getManifest: () => ({ version: 'test' }), onMessage: { addListener(fn) { w.__dpdOnMessage = fn; } }, sendMessage(msg, cb) { sent.push(msg); setTimeout(() => Promise.resolve(respond(msg)).then(cb), 0); } },
    storage: {
      sync: { get(def, cb) { setTimeout(() => cb({ ...def }), 0); } },
      local: {
        get(def, cb) { setTimeout(() => cb({ ...def, ...local }), 0); },
        set(o) { Object.assign(local, o); }
      },
      onChanged: { addListener(fn) { changeListeners.push(fn); } }
    }
  };
  w.__dpdTestStorageChange = (changes, area) => changeListeners.forEach((fn) => fn(changes, area));
  w.eval(fs.readFileSync(path.join(EXT, 'lib.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(EXT, 'content.js'), 'utf8'));
  const order = () => [...w.document.querySelectorAll('#grid [data-id]')].map((e) => e.textContent.replace(/\d{4}\/\d\d\/\d\d/, '').trim());
  return { w, sent, local, order };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const okRespond = (m) => ({ dates: Object.fromEntries(m.items.filter((x) => x.id in DATES).map((x) => [x.id, DATES[x.id]])), error: null });

test('並べ替えメニューにだけ撮影日の項目が入る', async () => {
  const { w } = setup({ url: 'https://drive.google.com/drive/u/1/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', respond: okRespond });
  try {
    await sleep(600);
    const d = w.document;
    const added = [...d.querySelectorAll('#sortmenu .dpd-menuitem')].map((x) => x.textContent.replace('✓', ''));
    assert.deepStrictEqual(added, ['撮影日（新しい順）', '撮影日（古い順）']);
    // 「名前」と同じグループの最後に入る
    assert.strictEqual(d.querySelector('#sortmenu .grp').lastElementChild.textContent.replace('✓', ''), '撮影日（古い順）');
    assert.strictEqual(d.querySelectorAll('#newmenu .dpd-menuitem').length, 0);
    // 何度走っても重複しない
    d.body.appendChild(d.createElement('div'));
    await sleep(500);
    assert.strictEqual(d.querySelectorAll('.dpd-menuitem').length, 2);
  } finally { w.close(); }
});

test('撮影日（新しい順）→（古い順）→ ドライブの項目で元に戻る', async () => {
  const { w, sent, local, order } = setup({ url: 'https://drive.google.com/drive/u/1/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', respond: okRespond });
  try {
    await sleep(800);
    const d = w.document;
    const original = order();
    assert.deepStrictEqual(original, ['フォルダ', 'old.jpg', 'memo.pdf', 'noexif.jpg', 'new.JPG', 'mid.heic']);
    const req = sent.find((m) => m.type === 'getDates');
    assert.strictEqual(req.authUser, 1);
    // ナビゲーション内の要素は対象外
    assert.ok(!JSON.parse(JSON.stringify(req.items)).some((x) => x.name === 'nav.jpg'));

    let escaped = 0;
    d.addEventListener('keydown', (e) => { if (e.key === 'Escape') escaped++; });
    let driveGotClick = 0;
    d.getElementById('sortmenu').addEventListener('click', () => driveGotClick++);

    d.querySelector('.dpd-menuitem[data-dpd-mode="desc"]').click();
    await sleep(600);
    assert.strictEqual(local.sortMode, 'desc');
    assert.ok(escaped >= 1, 'メニューを閉じる');
    assert.strictEqual(driveGotClick, 0, 'ドライブ側にはクリックを渡さない');
    // フォルダと PDF の席はそのまま、写真だけが撮影日順（撮影日なしは後ろ）
    assert.deepStrictEqual(order(), ['フォルダ', 'new.JPG', 'memo.pdf', 'mid.heic', 'old.jpg', 'noexif.jpg']);
    assert.strictEqual(d.querySelector('.dpd-menuitem[data-dpd-mode="desc"]').getAttribute('aria-checked'), 'true');
    // 並べ替えボタンの表示が「撮影日（新しい順）」になる（列見出しや他のボタンは変えない）
    const lbl = () => d.querySelector('#sortbtn .lbl').textContent;
    assert.strictEqual(lbl(), '撮影日（新しい順）');
    assert.strictEqual(d.getElementById('colname').textContent, '名前');
    assert.strictEqual(d.querySelector('#newbtn span').textContent, '新規');
    // ドライブが描き直して「名前」に戻しても、また書き換える
    d.querySelector('#sortbtn .lbl').textContent = '名前';
    await sleep(600);
    assert.strictEqual(lbl(), '撮影日（新しい順）');
    // 要素ごと作り直された場合も
    d.querySelector('#sortbtn').innerHTML = '<span class="lbl">名前</span><span>↑</span>';
    await sleep(600);
    assert.strictEqual(lbl(), '撮影日（新しい順）');

    d.querySelector('.dpd-menuitem[data-dpd-mode="asc"]').click();
    await sleep(600);
    assert.deepStrictEqual(order(), ['フォルダ', 'old.jpg', 'memo.pdf', 'mid.heic', 'new.JPG', 'noexif.jpg']);
    assert.strictEqual(d.querySelector('#sortbtn .lbl').textContent, '撮影日（古い順）');

    // ドライブ側で新しく読み込まれた写真も並びに入る
    const row = d.createElement('div');
    row.className = 'row';
    row.innerHTML = `<div class="wrap"><div data-id="${id('E', 8)}" data-w="200" data-h="200"><div>late.jpg</div></div></div>`;
    DATES[id('E', 8)] = '2018:01:01 00:00:00';
    d.getElementById('grid').appendChild(row);
    await sleep(900);
    assert.deepStrictEqual(order(), ['フォルダ', 'late.jpg', 'memo.pdf', 'old.jpg', 'mid.heic', 'new.JPG', 'noexif.jpg']);

    // ドライブの「最終更新日」を選ぶと撮影日順をやめ、元の並びに戻す（ボタンの表示はドライブが書いた物を残す）
    d.getElementById('m-mod').addEventListener('click', () => { d.querySelector('#sortbtn .lbl').textContent = '最終更新日'; });
    d.getElementById('m-mod').click();
    await sleep(600);
    assert.strictEqual(local.sortMode, '');
    assert.strictEqual(d.querySelector('#sortbtn .lbl').textContent, '最終更新日');
    assert.deepStrictEqual(order(), ['フォルダ', 'old.jpg', 'memo.pdf', 'noexif.jpg', 'new.JPG', 'mid.heic', 'late.jpg']);
    // バッジは付いたまま
    assert.ok(d.querySelector(`[data-id="${IDS.b}"] .dpd-badge`));
  } finally { w.close(); }
});

test('保存された撮影日順は、開いた時から適用され、読み終えたら読み込み中の表示は消える', async () => {
  const { w, order } = setup({
    url: 'https://drive.google.com/drive/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX',
    stored: { sortMode: 'desc' },
    respond: okRespond
  });
  try {
    await sleep(900);
    assert.deepStrictEqual(order(), ['フォルダ', 'new.JPG', 'memo.pdf', 'mid.heic', 'old.jpg', 'noexif.jpg']);
    assert.strictEqual(w.document.querySelector('.dpd-toast'), null, '読み終えたら消える');
  } finally { w.close(); }
});

test('サインアウト中は何も付けず、問い合わせを繰り返さない', async () => {
  const { w, sent } = setup({ url: 'https://drive.google.com/drive/recent', respond: () => ({ dates: {}, error: 'SIGNED_OUT' }) });
  try {
    await sleep(1500);
    assert.strictEqual(w.document.querySelectorAll('.dpd-badge').length, 0);
    assert.strictEqual(sent.filter((m) => m.type === 'getDates').length, 1);
  } finally { w.close(); }
});

test('アイコンの画面から元に戻した時は、ボタンの表示も元の「名前」に戻る', async () => {
  const { w, local } = setup({ url: 'https://drive.google.com/drive/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', stored: { sortMode: 'asc' }, respond: okRespond });
  try {
    await sleep(700);
    const d = w.document;
    assert.strictEqual(d.querySelector('#sortbtn .lbl').textContent, '撮影日（古い順）');
    w.__dpdTestStorageChange({ sortMode: { newValue: '' } }, 'local');
    await sleep(500);
    assert.strictEqual(d.querySelector('#sortbtn .lbl').textContent, '名前');
    assert.strictEqual(d.querySelectorAll('[data-dpd-orig-label]').length, 0);
  } finally { w.close(); }
});

test('写真をクリックしてドライブが一覧を描き直しても、元の並びが見えずに撮影日順のまま', async () => {
  const { w, order } = setup({ url: 'https://drive.google.com/drive/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', stored: { sortMode: 'desc' }, respond: okRespond });
  try {
    await sleep(900);
    const d = w.document;
    const sorted = ['フォルダ', 'new.JPG', 'memo.pdf', 'mid.heic', 'old.jpg', 'noexif.jpg'];
    assert.deepStrictEqual(order(), sorted);
    const grid = d.getElementById('grid');
    const originalHtml = `<div class="row">${tile('f', 'フォルダ')}${tile('a', 'old.jpg')}</div>
      <div class="row">${tile('p', 'memo.pdf')}${tile('d', 'noexif.jpg')}</div>
      <div class="row">${tile('b', 'new.JPG')}${tile('c', 'mid.heic')}</div>`;
    // 1) クリックで、ドライブが要素をドライブの順に並べ直す
    const rows = [...grid.querySelectorAll('.row')];
    const wraps = [...grid.querySelectorAll('.wrap')];
    const byText = (t) => wraps.find((x) => x.textContent.includes(t));
    rows[0].append(byText('フォルダ'), byText('old.jpg'));
    rows[1].append(byText('memo.pdf'), byText('noexif.jpg'));
    rows[2].append(byText('new.JPG'), byText('mid.heic'));
    // 次の描画より前（MutationObserver の処理が終わった時点）で、もう撮影日順に戻っている
    await new Promise((r) => w.setTimeout(r, 0));
    assert.deepStrictEqual(order(), sorted);
    // 2) クリックで、ドライブが一覧を丸ごと作り直す
    grid.innerHTML = originalHtml;
    await new Promise((r) => w.setTimeout(r, 0));
    assert.deepStrictEqual(order(), sorted);
    // 並べ替えボタンの表示も描き直し直後から「撮影日」
    d.getElementById('sortbtn').innerHTML = '<span class="lbl">名前</span>';
    await new Promise((r) => w.setTimeout(r, 0));
    assert.strictEqual(d.querySelector('#sortbtn .lbl').textContent, '撮影日（新しい順）');
  } finally { w.close(); }
});

// リスト表示の模擬ページ（見出し行と、行ごとのセル）
function setupList({ stored = {}, respond = okRespond, absolute = false, idOnCell = false } = {}) {
  let rowIndex = 0;
  const row = (key, name, mod) => `<div role="row" ${idOnCell ? '' : `data-id="${IDS[key]}"`} data-w="900" data-h="48"${absolute ? ` style="position: absolute; top: ${48 * rowIndex++}px"` : ''}>
      <div role="gridcell" class="c-name"${idOnCell ? ` data-id="${IDS[key]}"` : ''}><span>${name}</span></div>
      <div role="gridcell" class="c-owner"><span>自分</span></div>
      <div role="gridcell" class="c-mod" jsaction="click:abc"><span>${mod}</span><span>自分</span></div>
      <div role="gridcell" class="c-size"><span>1 MB</span></div>
    </div>`;
  const dom = new JSDOM(`<!doctype html><body>
    <div role="grid" id="list">
      <div role="row" id="hdr" data-w="900" data-h="40">
        <div role="columnheader" class="h-name"><span>名前</span><svg></svg></div>
        <div role="columnheader" class="h-owner"><span>オーナー</span></div>
        <div role="columnheader" class="h-mod" jsaction="click:sort"><span>最終更新日</span></div>
        <div role="columnheader" class="h-size"><span>ファイルサイズ</span></div>
      </div>
      ${row('f', 'フォルダ', '2024/01/01')}
      ${row('a', 'old.jpg', '2024/02/02')}
      ${row('b', 'new.JPG', '2024/03/03')}
      ${row('d', 'noexif.jpg', '2024/04/04')}
    </div></body>`, { url: 'https://drive.google.com/drive/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = function () {
    const el = this.closest('[data-w]');
    if (!el) return { width: 0, height: 0, top: 0, left: 0 };
    // 位置を style で決めている行はその値、それ以外は要素の順番から高さを積む
    let top = 0;
    if (el.id !== 'hdr') {
      if (el.style.top) top = 40 + parseFloat(el.style.top);
      else top = 40 + 48 * [...el.parentElement.children].filter((c) => c.id !== 'hdr').indexOf(el);
    }
    return { width: Number(el.dataset.w), height: Number(el.dataset.h), top, left: 0 };
  };
  w.CSS = w.CSS || {};
  w.CSS.escape = (s) => s;
  const local = { ...stored };
  const listeners = [];
  w.chrome = {
    runtime: { id: 'ext', lastError: null, getManifest: () => ({ version: 'test' }), onMessage: { addListener(fn) { w.__dpdOnMessage = fn; } }, sendMessage(msg, cb) { setTimeout(() => Promise.resolve(respond(msg)).then(cb), 0); } },
    storage: {
      sync: { get(def, cb) { setTimeout(() => cb({ ...def }), 0); } },
      local: { get(def, cb) { setTimeout(() => cb({ ...def, ...local }), 0); }, set(o) { Object.assign(local, o); } },
      onChanged: { addListener(fn) { listeners.push(fn); } }
    }
  };
  w.eval(fs.readFileSync(path.join(EXT, 'lib.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(EXT, 'content.js'), 'utf8'));
  return { w, local };
}

test('リスト表示: 「最終更新日」の右に「撮影日時」の列が入る', async () => {
  const { w, local } = setupList();
  try {
    await sleep(900);
    const d = w.document;
    const heads = [...d.querySelectorAll('#hdr [role="columnheader"]')].map((h) => h.textContent.trim());
    assert.deepStrictEqual(heads, ['名前', 'オーナー', '撮影日時', '最終更新日', 'ファイルサイズ']);
    const head = d.querySelector('#hdr .dpd-col');
    assert.ok(head.classList.contains('h-mod'), '見た目は最終更新日の見出しを写す');
    assert.strictEqual(head.getAttribute('jsaction'), null, 'ドライブの動きは写さない');
    assert.strictEqual(head.querySelector('svg'), null);
    const cellOf = (key) => d.querySelector(`[data-id="${IDS[key]}"] .dpd-col`);
    assert.strictEqual(cellOf('b').textContent.trim(), '2024/07/20 19:45');
    assert.strictEqual(cellOf('a').textContent.trim(), '2019/03/01 08:00');
    assert.strictEqual(cellOf('d').textContent.trim(), '—');
    assert.strictEqual(cellOf('f').textContent.trim(), '—');
    assert.ok(cellOf('b').nextElementSibling.classList.contains('c-mod'));
    assert.strictEqual(cellOf('b').getAttribute('jsaction'), null);
    // 列が出ている行には、名前の横のバッジは付けない
    assert.strictEqual(d.querySelectorAll('#list .dpd-badge').length, 0);
    // 行が描き直されてセルが消えても、すぐ戻る
    const rowB = d.querySelector(`[data-id="${IDS.b}"]`);
    rowB.innerHTML = '<div role="gridcell" class="c-name"><span>new.JPG</span></div><div role="gridcell"><span>自分</span></div><div role="gridcell" class="c-mod"><span>2024/03/03</span></div><div role="gridcell"><span>1 MB</span></div>';
    await new Promise((r) => w.setTimeout(r, 0));
    assert.strictEqual(cellOf('b').textContent.trim(), '2024/07/20 19:45');
    // 見出しを押すと撮影日順（新しい順 → 古い順）
    head.click();
    await sleep(600);
    assert.strictEqual(local.sortMode, 'desc');
    assert.strictEqual(d.querySelector('#hdr .dpd-col .dpd-col-text').textContent.trim(), '撮影日時');
    assert.ok(d.querySelector('#hdr .dpd-col .dpd-col-arrow svg'), 'ドライブの見出しの svg を矢印として使う');
    const names = () => [...d.querySelectorAll('#list [data-id]')].map((r) => r.querySelector('.c-name:not(.dpd-col)').textContent.trim());
    assert.deepStrictEqual(names(), ['フォルダ', 'new.JPG', 'old.jpg', 'noexif.jpg']);
    d.querySelector('#hdr .dpd-col').click();
    await sleep(600);
    assert.strictEqual(local.sortMode, 'asc');
    assert.deepStrictEqual(names(), ['フォルダ', 'old.jpg', 'new.JPG', 'noexif.jpg']);
    // ドライブの見出し（最終更新日）を押すと撮影日順をやめる
    d.querySelector('#hdr .h-mod:not(.dpd-col)').click();
    await sleep(600);
    assert.strictEqual(local.sortMode, '');
    assert.strictEqual(d.querySelector('#hdr .dpd-col').textContent.trim(), '撮影日時');
  } finally { w.close(); }
});

test('読み込み中: グリッド表示では左下に小さく件数が出て、読み終えると消える', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { w } = setup({ url: 'https://drive.google.com/drive/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', respond: (m) => gate.then(() => okRespond(m)) });
  try {
    await sleep(600);
    const d = w.document;
    const toast = d.querySelector('.dpd-toast');
    assert.ok(toast, '並べ替えていなくても出る');
    assert.strictEqual(toast.querySelector('.dpd-toast-text').textContent, '撮影日を読み込み中 0 / 4');
    assert.ok(toast.querySelector('.dpd-spin'));
    release();
    await sleep(700);
    assert.strictEqual(d.querySelector('.dpd-toast'), null);
  } finally { w.close(); }
});

test('読み込み中: リスト表示では「撮影日時」列に「読み込み中…」、見出しに小さな印', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { w } = setupList({ respond: (m) => gate.then(() => okRespond(m)) });
  try {
    await sleep(600);
    const d = w.document;
    const cellOf = (key) => d.querySelector(`[data-id="${IDS[key]}"] .dpd-col`);
    assert.strictEqual(cellOf('b').textContent.trim(), '読み込み中…');
    assert.ok(cellOf('b').classList.contains('dpd-col-pending'));
    assert.strictEqual(cellOf('f').textContent.trim(), '—', 'フォルダは読み込まない');
    assert.ok(d.querySelector('#hdr .dpd-col').classList.contains('dpd-col-loading'));
    assert.ok(d.querySelector('.dpd-toast'));
    release();
    await sleep(700);
    assert.strictEqual(cellOf('b').textContent.trim(), '2024/07/20 19:45');
    assert.ok(!cellOf('b').classList.contains('dpd-col-pending'));
    assert.ok(!d.querySelector('#hdr .dpd-col').classList.contains('dpd-col-loading'));
    assert.strictEqual(d.querySelector('.dpd-toast'), null);
  } finally { w.close(); }
});

// 見た目の並び（上から順）での名前
function visualNames(d) {
  const rows = [...d.querySelectorAll('#list [role="row"]')].filter((r) => r.id !== 'hdr');
  return rows.map((r) => ({ r, top: r.getBoundingClientRect().top }))
    .sort((a, b) => a.top - b.top).map((x) => x.r.querySelector('.c-name:not(.dpd-col)').textContent.trim());
}

test('リスト表示: 行の位置を style で決めている一覧でも、見た目が撮影日順になる', async () => {
  const { w, local } = setupList({ absolute: true });
  try {
    await sleep(900);
    const d = w.document;
    assert.deepStrictEqual(visualNames(d), ['フォルダ', 'old.jpg', 'new.JPG', 'noexif.jpg']);
    d.querySelector('#hdr .dpd-col').click();
    await sleep(700);
    assert.strictEqual(local.sortMode, 'desc');
    assert.deepStrictEqual(visualNames(d), ['フォルダ', 'new.JPG', 'old.jpg', 'noexif.jpg']);
    // ドライブが位置を書き戻しても、すぐ直す
    const rows = [...d.querySelectorAll('#list [role="row"]')].filter((r) => r.id !== 'hdr');
    const byName = (n) => rows.find((r) => r.querySelector('.c-name:not(.dpd-col)').textContent.trim() === n);
    byName('old.jpg').style.top = '48px';
    byName('new.JPG').style.top = '96px';
    await new Promise((r) => w.setTimeout(r, 0));
    assert.deepStrictEqual(visualNames(d), ['フォルダ', 'new.JPG', 'old.jpg', 'noexif.jpg']);
    // 元に戻す
    d.querySelector('#hdr .h-mod:not(.dpd-col)').click();
    await sleep(700);
    assert.deepStrictEqual(visualNames(d), ['フォルダ', 'old.jpg', 'new.JPG', 'noexif.jpg']);
  } finally { w.close(); }
});

test('リスト表示: data-id が行の中のセルに付いていても、行ごと並び替わる', async () => {
  const { w, local } = setupList({ idOnCell: true, stored: { sortMode: 'desc' } });
  try {
    await sleep(900);
    const d = w.document;
    const rows = [...d.querySelectorAll('#list [role="row"]')].filter((r) => r.id !== 'hdr');
    // 名前と最終更新日が同じ行のまま動いている
    const pairs = rows.map((r) => [r.querySelector('.c-name:not(.dpd-col)').textContent.trim(), r.querySelector('.c-mod:not(.dpd-col) span').textContent.trim()]);
    assert.deepStrictEqual(pairs, [['フォルダ', '2024/01/01'], ['new.JPG', '2024/03/03'], ['old.jpg', '2024/02/02'], ['noexif.jpg', '2024/04/04']]);
    assert.strictEqual(local.sortMode, 'desc');
  } finally { w.close(); }
});

test('調査用の情報にはファイル名や ID が入らない', async () => {
  const { w } = setupList({ absolute: true, stored: { sortMode: 'desc' } });
  try {
    await sleep(900);
    const res = await new Promise((r) => w.__dpdOnMessage({ type: 'diagnose' }, { id: 'ext' }, r));
    assert.ok(res.ok);
    const text = JSON.stringify(res.info);
    for (const n of ['old.jpg', 'new.JPG', 'noexif.jpg', 'フォルダ', ...Object.values(IDS), '1FolderXXXXXXXXXXXXXXXXXXXXXXXXX']) {
      assert.ok(!text.includes(n), `${n} が入っていない`);
    }
    assert.strictEqual(res.info.items, 3);
    assert.strictEqual(res.info.sortMode, 'desc');
    assert.ok(res.info.columnsActive);
    assert.strictEqual(res.info.sample[0].unit.position, 'absolute');
    // ほかの拡張機能からの問い合わせには答えない
    assert.strictEqual(w.__dpdOnMessage({ type: 'diagnose' }, { id: 'other' }, () => {}), false);
  } finally { w.close(); }
});

// ドライブの実際のリスト表示に近い形: <table role="grid"> の <thead><th> と <tbody><tr role="row"><td>
// （見出しのセルに role が付いていない）。2026-12-29 に送ってもらった調査情報をもとにした
function setupTable({ stored = {} } = {}) {
  const row = (key, name, mod) => `<tr role="row" data-id="${IDS[key]}" data-w="900" data-h="48" style="display:flex">
      <td class="c-name"><div><span>${name}</span></div></td><td class="c-owner"><span>自分</span></td>
      <td class="c-mod" jsaction="click:abc"><span>${mod}</span></td><td class="c-size"><span>1 MB</span></td><td class="c-more"></td></tr>`;
  const dom = new JSDOM(`<!doctype html><body><div role="region"><section><div>
    <table role="grid" id="tbl">
      <thead><tr id="hdr" data-w="900" data-h="40" style="display:flex">
        <th class="h-name"><span>名前</span></th><th class="h-owner"><span>オーナー</span></th>
        <th class="h-mod" jsaction="click:sort"><span>更新日時</span></th><th class="h-size"><span>ファイルサイズ</span></th><th class="h-more"><button aria-haspopup="menu">並べ替えのオプションを表示</button> 並べ替え 最終更新日</th>
      </tr></thead>
      <tbody>
        ${row('a', 'old.jpg', '2024/02/02')}
        ${row('b', 'new.JPG', '2024/03/03')}
        ${row('d', 'noexif.jpg', '2024/04/04')}
        ${row('c', 'mid.heic', '2024/05/05')}
      </tbody>
    </table></div></section></div></body>`, { url: 'https://drive.google.com/drive/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = function () {
    const el = this.closest('[data-w]');
    if (!el) return { width: 0, height: 0, top: 0, left: 0 };
    const top = el.id === 'hdr' ? 0 : 40 + 48 * [...el.parentElement.children].indexOf(el);
    return { width: Number(el.dataset.w), height: Number(el.dataset.h), top, left: 0 };
  };
  w.CSS = w.CSS || {};
  w.CSS.escape = (s) => s;
  const local = { ...stored };
  w.chrome = {
    runtime: { id: 'ext', lastError: null, getManifest: () => ({ version: 'test' }), onMessage: { addListener(fn) { w.__dpdOnMessage = fn; } },
      sendMessage(msg, cb) { setTimeout(() => cb(okRespond(msg)), 0); } },
    storage: {
      sync: { get(def, cb) { setTimeout(() => cb({ ...def }), 0); } },
      local: { get(def, cb) { setTimeout(() => cb({ ...def, ...local }), 0); }, set(o) { Object.assign(local, o); } },
      onChanged: { addListener() {} }
    }
  };
  w.eval(fs.readFileSync(path.join(EXT, 'lib.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(EXT, 'content.js'), 'utf8'));
  return { w, local };
}

test('ドライブのリスト表示（table / th / td）: 「撮影日時」列が出て、見出しで撮影日順に並び替わる', async () => {
  const { w, local } = setupTable();
  try {
    await sleep(900);
    const d = w.document;
    const heads = [...d.querySelectorAll('#hdr > *')].map((h) => h.textContent.trim());
    assert.deepStrictEqual(heads, ['名前', 'オーナー', '撮影日時', '更新日時', 'ファイルサイズ', '並べ替えのオプションを表示 並べ替え 最終更新日']);
    const cellOf = (key) => d.querySelector(`tr[data-id="${IDS[key]}"] .dpd-col`);
    assert.strictEqual(cellOf('b').tagName, 'TD');
    assert.strictEqual(cellOf('b').textContent.trim(), '2024/07/20 19:45');
    assert.ok(cellOf('b').nextElementSibling.classList.contains('c-mod'));
    const names = () => [...d.querySelectorAll('#tbl tbody tr')].map((r) => r.querySelector('.c-name:not(.dpd-col)').textContent.trim());
    assert.deepStrictEqual(names(), ['old.jpg', 'new.JPG', 'noexif.jpg', 'mid.heic']);
    d.querySelector('#hdr .dpd-col').click();
    await sleep(700);
    assert.strictEqual(local.sortMode, 'desc');
    assert.deepStrictEqual(names(), ['new.JPG', 'mid.heic', 'old.jpg', 'noexif.jpg']);
    assert.strictEqual(d.querySelector('#hdr .dpd-col').textContent.trim(), '撮影日時↓');
    d.querySelector('#hdr .dpd-col').click();
    await sleep(700);
    assert.deepStrictEqual(names(), ['old.jpg', 'mid.heic', 'new.JPG', 'noexif.jpg']);
    // ドライブ側の見出し（role なしの th）を押すと撮影日順をやめて元に戻る
    d.querySelector('#hdr .h-name').click();
    await sleep(700);
    assert.strictEqual(local.sortMode, '');
    assert.deepStrictEqual(names(), ['old.jpg', 'new.JPG', 'noexif.jpg', 'mid.heic']);
    // 調査情報でもリスト表示と認識される
    const res = await new Promise((r) => w.__dpdOnMessage({ type: 'diagnose' }, { id: 'ext' }, r));
    assert.ok(res.info.columnsActive);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(res.info.listLayout)), { headers: 5, modIdx: 2 });
    // 幅のスタイルシートが入り、名前の列（1列目）に幅が付く
    const css = d.querySelector('style.dpd-col-style').textContent;
    assert.match(css, /:nth-child\(1\)/);
    // ドライブが行を使い回して別のファイルにしても、セルは作り直されて正しい日付になる
    const r0 = d.querySelector('#tbl tbody tr');
    r0.setAttribute('data-id', IDS.b);
    await new Promise((r) => w.setTimeout(r, 0));
    assert.strictEqual(r0.querySelectorAll('.dpd-col').length, 1);
    assert.strictEqual(r0.querySelector('.dpd-col').getAttribute('data-dpd-id'), IDS.b);
  } finally { w.close(); }
});

test('並べ替えの矢印: ドライブの矢印を写して使い、撮影日順の間はドライブ側の矢印を隠す', async () => {
  const { w, local } = setupTable();
  try {
    const d = w.document;
    // ドライブが「名前」で昇順に並べている状態にする（矢印つき）
    const nameTh = d.querySelector('#hdr .h-name');
    nameTh.setAttribute('aria-sort', 'ascending');
    nameTh.insertAdjacentHTML('beforeend', '<svg class="drive-arrow" width="18" height="18" viewBox="0 0 24 24" jsname="x"><path d="M4 12l8-8 8 8"/></svg>');
    await sleep(900);
    const head = () => d.querySelector('#hdr .dpd-col');
    assert.strictEqual(head().querySelector('.dpd-col-arrow'), null, '撮影日順でない時は矢印なし');
    head().click();
    await sleep(700);
    assert.strictEqual(local.sortMode, 'desc');
    const ours = head().querySelector('.dpd-col-arrow svg');
    assert.ok(ours, 'ドライブの矢印を写した svg がある');
    assert.strictEqual(ours.getAttribute('class'), 'drive-arrow');
    assert.strictEqual(ours.getAttribute('jsname'), null);
    assert.strictEqual(ours.querySelector('path').getAttribute('d'), 'M4 12l8-8 8 8');
    assert.strictEqual(ours.style.transform, 'rotate(180deg)', 'ドライブの矢印は昇順なので、新しい順では逆向き');
    // ドライブ側の矢印には隠すための印が付き、表には「撮影日順」の印が付く
    assert.strictEqual(nameTh.querySelector('svg').getAttribute('data-dpd-drive-arrow'), '1');
    assert.ok(d.getElementById('tbl').hasAttribute('data-dpd-sorting'));
    assert.match(d.querySelector('style.dpd-col-style').textContent, /\[data-dpd-sorting\] \[data-dpd-drive-arrow\] \{ visibility: hidden/);
    head().click();
    await sleep(700);
    assert.strictEqual(local.sortMode, 'asc');
    assert.strictEqual(head().querySelector('.dpd-col-arrow svg').style.transform, '');
    // ドライブの見出しを押すと撮影日順をやめ、ドライブの矢印が戻る
    nameTh.click();
    await sleep(700);
    assert.strictEqual(local.sortMode, '');
    assert.ok(!d.getElementById('tbl').hasAttribute('data-dpd-sorting'));
    assert.strictEqual(head().querySelector('.dpd-col-arrow'), null);
  } finally { w.close(); }
});

test('並べ替えの矢印: 矢印の下の水色の丸ごと写し、元の列では丸ごと隠す', async () => {
  const { w, local } = setupTable();
  try {
    const d = w.document;
    const modTh = d.querySelector('#hdr .h-mod');
    modTh.setAttribute('aria-sort', 'descending');
    modTh.insertAdjacentHTML('beforeend', '<span class="sort-badge" data-w="24" data-h="24" style="display: inline-flex; background-color: rgb(194, 231, 255); border-radius: 50%; width: 24px; height: 24px"><svg class="drive-arrow" width="18" height="18" viewBox="0 0 24 24"><path d="M4 12l8 8 8-8"/></svg></span>');
    await sleep(900);
    d.querySelector('#hdr .dpd-col').click();
    await sleep(700);
    assert.strictEqual(local.sortMode, 'desc');
    // ドライブ側は、丸を含む入れ物ごと隠す印が付く
    assert.strictEqual(modTh.querySelector('.sort-badge').getAttribute('data-dpd-drive-arrow'), '1');
    assert.strictEqual(modTh.querySelector('svg').getAttribute('data-dpd-drive-arrow'), null);
    // 撮影日時の見出しには、丸と矢印が一緒に出る
    const badge = d.querySelector('#hdr .dpd-col .dpd-col-arrow .sort-badge');
    assert.ok(badge, '丸の入れ物も写す');
    assert.strictEqual(badge.style.backgroundColor, 'rgb(194, 231, 255)');
    assert.ok([badge.style.borderTopLeftRadius, badge.style.borderRadius].includes('50%'));
    assert.ok(badge.querySelector('svg'));
    // ドライブの矢印は「新しい順」向きなので、新しい順のままでは回さない。古い順で矢印だけ回す
    assert.strictEqual(badge.querySelector('svg').style.transform, '');
    d.querySelector('#hdr .dpd-col').click();
    await sleep(700);
    const badge2 = d.querySelector('#hdr .dpd-col .dpd-col-arrow .sort-badge');
    assert.strictEqual(badge2.querySelector('svg').style.transform, 'rotate(180deg)');
    assert.strictEqual(badge2.style.transform || '', '');
    // 調査情報に丸の情報が入る
    const res = await new Promise((r) => w.__dpdOnMessage({ type: 'diagnose' }, { id: 'ext' }, r));
    const arrow = JSON.parse(JSON.stringify(res.info.columns.arrow));
    assert.strictEqual(arrow.dir, 'desc');
    assert.ok(arrow.chain.some((c) => c.isBox && c.bg === 'rgb(194, 231, 255)'));
  } finally { w.close(); }
});

function makeScroller(w, el, { height = 300, full = 3000, start = 0 } = {}) {
  let top = start;
  el.style.overflowY = 'auto';
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => full });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => height });
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v) => { top = v; } });
  return { scrollTo(v) { top = v; el.dispatchEvent(new w.Event('scroll')); } };
}

test('写真をクリックした直後に、写真が見えなくなるほど飛んだら元の位置に戻す', async () => {
  const { w } = setup({ url: 'https://drive.google.com/drive/u/1/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', respond: okRespond, stored: { sortMode: 'desc' } });
  try {
    await sleep(600);
    const d = w.document;
    const grid = d.getElementById('grid');
    const sc = makeScroller(w, grid, { start: 400 });
    const tileA = d.querySelector(`[data-id="${IDS.a}"]`);
    // 見えている判定のため、クリックした写真の位置を決める（飛んだ後は画面の外）
    tileA.getBoundingClientRect = () => ({ top: grid.scrollTop === 400 ? 50 : -2000, bottom: grid.scrollTop === 400 ? 250 : -1800, width: 200, height: 200, left: 0 });
    grid.getBoundingClientRect = () => ({ top: 0, bottom: 300, width: 800, height: 300, left: 0 });
    tileA.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    sc.scrollTo(2600);
    assert.strictEqual(grid.scrollTop, 400);
    // 自分でホイールを回した時は戻さない
    tileA.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    d.dispatchEvent(new w.Event('wheel'));
    sc.scrollTo(2600);
    assert.strictEqual(grid.scrollTop, 2600);
    const res = await new Promise((r) => w.__dpdOnMessage({ type: 'diagnose' }, { id: 'ext' }, r));
    assert.strictEqual(res.info.scroll.clickJumpsUndone, 1);
  } finally { w.close(); }
});

test('並べ直しで要素を付け替えても、スクロール位置と選んでいた写真のフォーカスは動かさない', async () => {
  const { w, local, order } = setup({ url: 'https://drive.google.com/drive/u/1/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', respond: okRespond });
  try {
    await sleep(600);
    const d = w.document;
    const grid = d.getElementById('grid');
    makeScroller(w, grid, { start: 500 });
    const tileC = d.querySelector(`[data-id="${IDS.c}"]`);
    tileC.setAttribute('tabindex', '0');
    tileC.focus();
    // 付け替えのたびにブラウザが位置を変えてしまう状況をまねる
    const orig = w.Node.prototype.replaceChild;
    w.Node.prototype.replaceChild = function (...a) { grid.scrollTop = 0; return orig.apply(this, a); };
    local.sortMode = 'desc';
    w.__dpdTestStorageChange({ sortMode: { newValue: 'desc' } }, 'local');
    await sleep(700);
    w.Node.prototype.replaceChild = orig;
    assert.strictEqual(order().filter((x) => /\.(jpg|JPG|heic)$/.test(x))[0], 'new.JPG');
    assert.strictEqual(grid.scrollTop, 500);
    assert.strictEqual(d.activeElement, tileC);
  } finally { w.close(); }
});

test('入力欄で文字を変換している間は、並べ直しも列の描画もフォーカスの戻しもしない', async () => {
  const { w, local, order } = setup({ url: 'https://drive.google.com/drive/u/1/folders/1FolderXXXXXXXXXXXXXXXXXXXXXXXXX', respond: okRespond });
  try {
    await sleep(600);
    const d = w.document;
    d.body.insertAdjacentHTML('beforeend', '<div id="details"><textarea id="desc"></textarea><div contenteditable="true" id="ce">a</div></div>');
    const ta = d.getElementById('desc');
    ta.focus();
    ta.dispatchEvent(new w.Event('compositionstart', { bubbles: true }));
    const before = order().join('|');
    let moves = 0;
    const orig = w.Node.prototype.replaceChild;
    w.Node.prototype.replaceChild = function (...a) { moves++; return orig.apply(this, a); };
    local.sortMode = 'desc';
    w.__dpdTestStorageChange({ sortMode: { newValue: 'desc' } }, 'local');
    d.getElementById('ce').firstChild.data = 'aあ'; // 入力欄の中の変化
    d.body.appendChild(d.createElement('span')); // ドライブ側の描き直し
    await sleep(700);
    assert.strictEqual(moves, 0, '変換中は並べ直さない');
    assert.strictEqual(order().join('|'), before);
    assert.strictEqual(d.activeElement, ta);
    // 変換が終わって入力の手が止まれば並べ直す
    ta.dispatchEvent(new w.Event('compositionend', { bubbles: true }));
    w.Node.prototype.replaceChild = orig;
    await sleep(2300);
    assert.strictEqual(order().filter((x) => /\.(jpg|JPG|heic)$/.test(x))[0], 'new.JPG');
    assert.strictEqual(d.activeElement, ta);
  } finally { w.close(); }
});
