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
    runtime: { id: 'ext', lastError: null, sendMessage(msg, cb) { sent.push(msg); setTimeout(() => cb(respond(msg)), 0); } },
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
