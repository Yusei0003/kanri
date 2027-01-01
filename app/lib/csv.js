'use strict';
// 台帳を Excel でそのまま開ける CSV にする（UTF-8 BOM 付き）。

const PERSONAL_INFO_LABELS = { yes: 'あり', no: 'なし', unknown: '未確認' };

// Excel が数式として実行しないよう、= + - @ で始まる値は先頭に ' を付ける
function cell(value) {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const day = (iso) => (iso ? iso.slice(0, 10) : '');

const COLUMNS = [
  ['アプリ名', (a) => a.name],
  ['分類', (a) => a.category],
  ['ステータス', (a, o) => o.statusLabels[a.status] || a.status],
  ['説明・用途', (a) => a.description],
  ['対象業務', (a) => a.business],
  ['利用者', (a) => a.users],
  ['個人情報', (a) => PERSONAL_INFO_LABELS[a.personalInfo] || ''],
  ['データの保存先', (a) => a.dataLocation],
  ['タグ', (a) => (a.tags || []).join('、')],
  ['フォルダ', (a) => a.repoPath],
  ['GitHub', (a) => a.github || a.git?.githubUrl || ''],
  ['GitHub の最終更新', (a) => day(a.githubPushedAt)],
  ['最終コミット', (a) => day(a.git?.lastCommit?.date)],
  ['要対応', (a) => (a.issues || []).filter((i) => i.level !== 'info').map((i) => i.message).join(' / ')],
  ['登録日', (a) => day(a.createdAt)],
  ['更新日', (a) => day(a.updatedAt)],
];

function exportCsv(apps, options) {
  const rows = [COLUMNS.map(([title]) => title)];
  for (const app of apps) rows.push(COLUMNS.map(([, get]) => get(app, options)));
  return `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

module.exports = { exportCsv, PERSONAL_INFO_LABELS };
