'use strict';
// 台帳の変更履歴（いつ・どこから・何を変えたか）を data/history.jsonl に追記する。
// 「設定したはずの URL が消えた」ような事故が起きたときに、原因をたどって元に戻せるようにするため。
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 2 * 1024 * 1024; // これを超えたら古い半分を捨てる

let file = path.join(process.env.KANRI_DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'history.jsonl');

// 毎回の自動保存で履歴が埋まらないよう、メモ・TODO・日時などは記録しない
const IGNORED = new Set(['notes', 'todos', 'pinned', 'updatedAt', 'createdAt', 'lastStartedAt', 'githubPushedAt', 'id', 'about', 'fixed']);

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function diff(before, after) {
  const changes = {};
  for (const key of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    if (IGNORED.has(key)) continue;
    if (!same(before?.[key], after?.[key])) changes[key] = [before?.[key] ?? null, after?.[key] ?? null];
  }
  return changes;
}

function trimIfLarge() {
  try {
    if (fs.statSync(file).size <= MAX_BYTES) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(file, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`, 'utf8');
  } catch { /* 履歴の整理に失敗しても本体の保存は止めない */ }
}

function append(entry) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8');
    trimIfLarge();
  } catch (err) {
    console.error('[kanri] 変更履歴を書けませんでした:', err.message);
  }
}

// 新しい順
function list({ appId = null, limit = 200 } = {}) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return [];
  }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    try {
      const entry = JSON.parse(lines[i]);
      if (!appId || entry.appId === appId) out.push(entry);
    } catch { /* 壊れた行は飛ばす */ }
  }
  return out;
}

module.exports = {
  diff,
  append,
  list,
  // テスト用に保存先を差し替える
  _setFile: (f) => { file = f; },
};
