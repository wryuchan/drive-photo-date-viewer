// node --test tests/lib.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
require(path.join(__dirname, '..', 'lib.js'));
const D = globalThis.DPD;
const fx = (n) => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', n)));

test('JPEG の EXIF から撮影日時（DateTimeOriginal）を読む', () => {
  assert.strictEqual(D.findExifTime(fx('with_exif.jpg')), '2023:08:15 10:20:30');
});

test('TIFF で撮影日時がなければ DateTime を使う', () => {
  assert.strictEqual(D.findExifTime(fx('only_datetime.tif')), '2018:12:24 18:00:00');
});

test('EXIF なしは null、壊れたデータでも例外を出さない', () => {
  assert.strictEqual(D.findExifTime(fx('no_exif.jpg')), null);
  assert.strictEqual(D.findExifTime(new Uint8Array(0)), null);
  const broken = fx('with_exif.jpg').slice(0, 40);
  assert.strictEqual(D.findExifTime(broken), null);
  // ランダムなバイト列
  const rnd = new Uint8Array(200000);
  for (let i = 0; i < rnd.length; i++) rnd[i] = (i * 2654435761) >>> 24;
  assert.doesNotThrow(() => D.findExifTime(rnd));
});

test('HEIC のように Exif ブロックが途中にあっても読める', () => {
  const jpg = fx('with_exif.jpg');
  let at = -1;
  for (let i = 0; i < jpg.length - 6; i++) if (jpg[i] === 0x45 && jpg[i + 1] === 0x78 && jpg[i + 2] === 0x69 && jpg[i + 3] === 0x66 && jpg[i + 4] === 0 && jpg[i + 5] === 0) { at = i; break; }
  const exif = jpg.slice(at);
  const buf = new Uint8Array(50000 + exif.length);
  buf.set(Buffer.from('....ftypheic'), 0);
  buf.set(exif, 50000);
  assert.strictEqual(D.findExifTime(buf), '2023:08:15 10:20:30');
});

test('日時の解釈と表示', () => {
  const t = D.parseExifTime('2019:07:13 18:31:52');
  assert.strictEqual(D.formatTaken(t, false), '2019/07/13');
  assert.strictEqual(D.formatTaken(t, true), '2019/07/13 18:31');
  assert.strictEqual(D.parseExifTime('0000:00:00 00:00:00'), null);
  assert.strictEqual(D.parseExifTime(''), null);
});

test('ファイル名で写真かどうかを判定し、読む量を決める', () => {
  assert.ok(D.isPhotoName('IMG_0001.JPG'));
  assert.ok(D.isPhotoName('IMG_1234.HEIC'));
  assert.ok(!D.isPhotoName('screenshot.png'));
  assert.ok(D.isImageName('screenshot.png'));
  assert.ok(!D.isImageName('memo.pdf'));
  assert.strictEqual(D.readLimitFor('a.jpg'), 128 * 1024);
  assert.strictEqual(D.readLimitFor('a.heic'), 1024 * 1024);
});

test('URL からフォルダ ID と authuser を読む', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  assert.strictEqual(D.extractFolderId(`https://drive.google.com/drive/u/1/folders/${id}?resourcekey=x`), id);
  assert.strictEqual(D.extractFolderId('https://drive.google.com/drive/my-drive'), 'root');
  assert.strictEqual(D.extractFolderId('https://drive.google.com/drive/recent'), null);
  assert.strictEqual(D.extractFolderId(`https://evil.example/drive/folders/${id}`), null);
  assert.strictEqual(D.extractAuthUser(`https://drive.google.com/drive/u/2/folders/${id}`), 2);
  assert.strictEqual(D.extractAuthUser('https://drive.google.com/file/d/x/view?authuser=3'), 3);
});

test('撮影日順に並べ、撮影日なしは名前順で後ろ', () => {
  const items = [
    { name: 'b', time: '2021:05:01 10:00:00' }, { name: 'img10.png', time: '' },
    { name: 'a', time: '2019:01:01 09:00:00' }, { name: 'c', time: '2023:12:31 23:59:59' },
    { name: 'img2.png' }
  ];
  const sorted = (o) => [...items].sort((x, y) => D.compareByTaken(x, y, o)).map((x) => x.name);
  assert.deepStrictEqual(sorted('asc'), ['a', 'b', 'c', 'img2.png', 'img10.png']);
  assert.deepStrictEqual(sorted('desc'), ['c', 'b', 'a', 'img2.png', 'img10.png']);
});
