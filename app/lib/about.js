'use strict';
// 「これは何のリポジトリか」を、README と HTML の <title> から読み取る。
// 自分で書いた名前・説明があるときはそちらを使い、これは無いときの代わりにする（server.js の displayOf）。
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 64 * 1024; // 先頭だけ読めば足りる
const MAX_SUMMARY = 90;
const README = /^readme(\.(md|markdown|txt))?$/i;
const HTML = /\.html?$/i;

const hasJapanese = (text) => /[\u3040-\u30ff\u3400-\u9fff]/.test(text);
const squash = (text) => String(text || '').toLowerCase().replace(/[\s\-_.]+/g, '');

// 道具が自動で入れる決まり文句。何のアプリかの手がかりにならない。
const BOILERPLATE_TITLE = /^(document|index|home|title|untitled|無題.*|readme|vite app|react app|my app|app|create next app|getting started.*|react \+ .*vite.*|vite \+ .*|next\.?js.*|this is a .*|welcome to .*)$/i;
const BOILERPLATE_TEXT = /bootstrapped with|this template (provides|should)|getting started with|edit this (file|readme)|^todo\b/i;

// 文字コードの宣言が Shift_JIS などなら、それで読む
function decode(buffer) {
  const text = new TextDecoder('utf-8').decode(buffer);
  const charset = text.includes('\uFFFD') && /charset=["']?\s*(shift_jis|x-sjis|sjis|windows-31j|euc-jp)/i.exec(text)?.[1];
  return charset ? new TextDecoder(/euc/i.test(charset) ? 'euc-jp' : 'shift_jis').decode(buffer) : text;
}

const unescapeHtml = (text) => text
  .replace(/&(amp|lt|gt|quot|nbsp|#39|#x27);/gi, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'", '#x27': "'" }[name.toLowerCase()]));

// Markdown や HTML の飾りを落として、ふつうの文にする
function plain(text) {
  return unescapeHtml(String(text || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)\*([^*\s][^*]*)\*(?=\s|$|[、。])/g, '$1$2'))
    .replace(/\s+/g, ' ').trim();
}

// 長い文は、文の切れ目か上限で止める
function shorten(text) {
  if (text.length <= MAX_SUMMARY) return text;
  const head = text.slice(0, MAX_SUMMARY);
  const end = Math.max(head.lastIndexOf('。'), head.lastIndexOf('. '));
  return end > 15 ? head.slice(0, end + 1).trim() : `${head.trim()}…`;
}

// 「勤務カレンダー — 係の予定を見る」は、名前と説明に分ける
function splitTitle(text) {
  const title = plain(text);
  const m = title.match(/^(.{2,}?)\s*(?:\s[—–\-|:]\s|[—｜]|：)\s*(.{2,})$/);
  if (m && title.length > 16) return { title: m[1].trim(), rest: m[2].trim() };
  return { title, rest: '' };
}

const usableTitle = (title) => title && title.length <= 60 && !BOILERPLATE_TITLE.test(title);

function parseReadme(text) {
  const body = String(text || '').replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').replace(/<!--[\s\S]*?-->/g, '');
  const heading = body.match(/^#[ \t]+(.+?)[ \t]*#*$/m)?.[1] || body.match(/^(.+)\r?\n=+[ \t]*$/m)?.[1] || body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '';
  const { title, rest } = splitTitle(heading);

  // 見出しのあとの、最初のふつうの文章（画像・表・箇条書き・コードは飛ばす）
  let inCode = false;
  const paragraph = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { inCode = !inCode; if (paragraph.length) break; continue; }
    if (inCode) continue;
    const skip = !line || /^(#|=+$|-{3,}$|\*{3,}$|\||[-*+]\s|\d+[.)]\s)/.test(line) || raw.startsWith('    ') || plain(line) === title || line === heading.trim();
    const words = skip ? '' : plain(line.replace(/^>\s*(\[![A-Z]+\])?/, ''));
    if (!words || BOILERPLATE_TEXT.test(words) || /^https?:\/\/\S+$/.test(words)) { if (paragraph.length) break; continue; }
    paragraph.push(words);
  }
  // 日本語の途中の改行は、空白を入れずにつなぐ
  const joined = paragraph.reduce((all, line) => (!all ? line : hasJapanese(all.slice(-1) + line[0]) ? all + line : `${all} ${line}`), '');
  return { title: usableTitle(title) ? title : '', summary: shorten(joined || rest) };
}

function parseHtml(text) {
  const head = String(text || '');
  const { title, rest } = splitTitle(head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
  const meta = head.match(/<meta\s[^>]*name=["']?description["']?[^>]*>/i)?.[0] || '';
  const content = meta.match(/content="([^"]*)"|content='([^']*)'/i);
  return { title: usableTitle(title) ? title : '', summary: shorten(plain(content?.[1] || content?.[2] || rest)) };
}

// どのファイルを読めばよいか。HTML は index.html か、1つだけ置いてあるもの。
function choose(names) {
  const html = names.filter((n) => HTML.test(n));
  return {
    readme: names.find((n) => README.test(n)) || '',
    html: html.find((n) => /^index\.html?$/i.test(n)) || (html.length === 1 ? html[0] : ''),
  };
}

// 候補から選ぶ。日本語のものを優先し、リポジトリ名と同じだけの見出しは名前として使わない。
const japaneseFirst = (list) => [...list].sort((a, b) => hasJapanese(b) - hasJapanese(a))[0] || '';
const pickTitle = (titles, names) => japaneseFirst(titles.filter((t) => t && !names.some((n) => squash(n) === squash(t))));
const pickSummary = (summaries) => japaneseFirst(summaries.filter(Boolean));

function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(MAX_BYTES);
    return decode(buffer.subarray(0, fs.readSync(fd, buffer, 0, MAX_BYTES, 0)));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// この Mac にあるフォルダから読む。ファイルが変わっていなければ読み直さない。
const cache = new Map(); // dir -> { stamp, value }
function local(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return { titles: [], summaries: [], packageName: '' }; }
  const { readme, html } = choose(names);
  const files = [readme, html, names.includes('package.json') ? 'package.json' : ''];
  const stamp = files.map((f) => {
    try { return f && `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`; } catch { return ''; }
  }).join('|');
  if (cache.get(dir)?.stamp === stamp) return cache.get(dir).value;
  const fromReadme = parseReadme(readme && readHead(path.join(dir, readme)));
  const fromHtml = parseHtml(html && readHead(path.join(dir, html)));
  let packageName = '';
  try { packageName = files[2] ? String(JSON.parse(readHead(path.join(dir, files[2]))).name || '') : ''; } catch { /* 名前が読めなくても困らない */ }
  const value = { titles: [fromReadme.title, fromHtml.title], summaries: [fromReadme.summary, fromHtml.summary], packageName };
  cache.set(dir, { stamp, value });
  return value;
}

module.exports = { MAX_BYTES, decode, plain, squash, choose, parseReadme, parseHtml, pickTitle, pickSummary, local };
