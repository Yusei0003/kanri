'use strict';
// 各アプリのフォルダに置く kanri.json の読み書き。
// 起動方法や説明をアプリ自身のフォルダ（＝GitHub）にも残しておくことで、
// kanri 側の台帳（data/apps.json）が消えたり食い違ったりしても元に戻せるようにする。
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

const FILE_NAME = 'kanri.json';
const VERSION = 1;

// kanri.json に書き出す項目。メモ・TODO・お気に入りは手元だけのものなので含めない
// （GitHub に公開されても困らない情報だけにする）。
const FIELDS = [
  'name', 'description', 'category', 'status', 'startCommand', 'port', 'url', 'tags',
  'business', 'users', 'personalInfo', 'dataLocation',
];

const fileOf = (repoPath) => path.join(repoPath, FILE_NAME);

// file:///…/アプリ/index.html のような絶対パスは Mac ごと・置き場所ごとに変わるので、
// アプリのフォルダ内を指していれば "index.html" のような相対パスで保存する。
function toPortableUrl(url, repoPath) {
  if (!url || !url.startsWith('file://')) return url || '';
  try {
    const abs = fileURLToPath(url);
    const rel = path.relative(repoPath, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  } catch { /* 変換できなければそのまま */ }
  return url;
}

// 相対パスで書かれていれば、このフォルダの中のファイルとして file:// URL に戻す。
function fromPortableUrl(url, repoPath) {
  if (!url) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url; // http:// や file:// はそのまま
  return pathToFileURL(path.join(repoPath, url)).href;
}

function toManifest(app) {
  const out = { kanri: VERSION };
  for (const key of FIELDS) {
    let value = app[key];
    if (key === 'url') value = toPortableUrl(value, app.repoPath);
    out[key] = value ?? (key === 'tags' ? [] : key === 'port' ? null : '');
  }
  return out;
}

// kanri.json に書かれている項目だけをアプリの項目として返す（書かれていない項目は触らない）。
function fromManifest(data, repoPath) {
  const patch = {};
  for (const key of FIELDS) {
    if (!(key in data)) continue;
    patch[key] = key === 'url' ? fromPortableUrl(String(data.url || ''), repoPath) : data[key];
  }
  return patch;
}

// { state: 'ok', data } / { state: 'missing' } / { state: 'broken', error }
function read(repoPath) {
  let raw;
  try {
    raw = fs.readFileSync(fileOf(repoPath), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'missing' };
    return { state: 'broken', error: err.message };
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('オブジェクトではありません');
    return { state: 'ok', data };
  } catch (err) {
    return { state: 'broken', error: err.message };
  }
}

const serialize = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;

// 中身が変わるときだけ書く（毎回書くと git の差分が出続けるため）。書いたら true。
function write(repoPath, app) {
  const text = serialize(toManifest(app));
  const file = fileOf(repoPath);
  try {
    if (fs.readFileSync(file, 'utf8') === text) return false;
  } catch { /* まだ無い */ }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

// 比較用：kanri.json の内容を「アプリの項目」に直したうえで、書き出し形式にそろえる。
function sameAs(data, app, normalize) {
  const merged = normalize({ ...app, ...fromManifest(data, app.repoPath) }, app);
  return serialize(toManifest(merged)) === serialize(toManifest(app));
}

module.exports = { FILE_NAME, FIELDS, read, write, toManifest, fromManifest, sameAs, toPortableUrl, fromPortableUrl };
