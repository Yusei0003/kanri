'use strict';
// 一覧の「要対応」欄に出す項目を判定する。
// level: error（今すぐ直す） / warn（そのうち直す） / info（確認だけ）
// action: 画面で出すボタンの種類（edit=編集, logs=起動ログ, reveal=フォルダ）
const fs = require('node:fs');
const { fileURLToPath } = require('node:url');

function fileUrlExists(url) {
  try {
    return fs.existsSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

function detect(app, { git = {}, runtime = {}, manifest = {} } = {}) {
  if (app.status === 'archived') return []; // 凍結中のものは追いかけない
  const issues = [];
  const add = (level, code, message, action = null) => issues.push({ level, code, message, action });

  if (!app.repoPath) {
    add('warn', 'no_folder', 'フォルダが登録されていません', 'edit');
  } else if (git.exists === false) {
    add('error', 'missing_folder', 'フォルダが見つかりません（移動・名前変更した？）', 'edit');
  }

  if (manifest.state === 'broken') {
    add('error', 'manifest_broken', `kanri.json の書式が壊れています（${manifest.error}）`, 'reveal');
  } else if (manifest.writeError) {
    add('warn', 'manifest_write_failed', `kanri.json を保存できませんでした（${manifest.writeError}）`, 'reveal');
  }

  if (runtime.exitedAt && !runtime.stopRequested && runtime.exitCode !== 0 && runtime.exitCode != null) {
    add('error', 'start_failed', `前回の起動が失敗しました（終了コード ${runtime.exitCode}）`, 'logs');
  }

  if (app.url?.startsWith('file://') && !fileUrlExists(app.url)) {
    add('error', 'open_file_missing', '「開く」で開くファイルが見つかりません', 'edit');
  }
  if (!app.startCommand && !app.url && !app.port && git.exists !== false) {
    add('warn', 'no_launch', '起動コマンドも開くURLも未設定です', 'edit');
  }

  if (git.exists !== false && app.repoPath) {
    if (git.isRepo === false) {
      add('warn', 'not_repo', 'git で管理されていません（変更が記録されません）', 'reveal');
    } else if (git.isRepo) {
      const onlyManifest = git.dirtyCount === 1 && git.dirtyFiles?.[0] === 'kanri.json';
      if (onlyManifest) {
        // kanri が書いた設定ファイルだけなら、次にコミットするときに一緒に入れれば十分
        add('info', 'manifest_uncommitted', 'kanri.json がまだコミットされていません（次のコミットで一緒に保存してください）', 'reveal');
      } else if (git.dirtyCount > 0) {
        add('warn', 'dirty', `コミットしていない変更が ${git.dirtyCount}件あります`, 'reveal');
      }
      if (git.unpushed > 0) add('warn', 'unpushed', `GitHub に送っていないコミットが ${git.unpushed}件あります`, 'reveal');
      if (!git.remote) add('info', 'no_remote', 'GitHub に保存されていません（この Mac にしかありません）', null);
    }
  }

  if (app.autoDetected) add('info', 'unreviewed', '自動検出されたままです。内容を確認して保存してください', 'edit');

  const order = { error: 0, warn: 1, info: 2 };
  return issues.sort((a, b) => order[a.level] - order[b.level]);
}

module.exports = { detect };
