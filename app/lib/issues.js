'use strict';
// 直したほうがいいところを判定する（台帳の CSV の「要対応」と、行の下のお知らせに使う）。
// level: error（今すぐ直す） / warn（そのうち直す） / info（確認だけ）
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
  const add = (level, code, message) => issues.push({ level, code, message });

  // GitHub にだけあるアプリ（この Mac に取り込んでいない）は、行の「ダウンロード」で足りるので要対応には出さない
  const githubOnly = !app.repoPath && Boolean(app.github);
  if (!app.repoPath) {
    if (!githubOnly) add('warn', 'no_folder', 'フォルダが登録されていません');
  } else if (git.exists === false) {
    add('error', 'missing_folder', 'フォルダが見つかりません（移動・名前変更した？）');
  }

  if (manifest.state === 'broken') {
    add('error', 'manifest_broken', `kanri.json の書式が壊れています（${manifest.error}）`);
  } else if (manifest.writeError) {
    add('warn', 'manifest_write_failed', `kanri.json を保存できませんでした（${manifest.writeError}）`);
  }

  if (runtime.exitedAt && !runtime.stopRequested && runtime.exitCode !== 0 && runtime.exitCode != null) {
    add('error', 'start_failed', `前回の起動が失敗しました（終了コード ${runtime.exitCode}）`);
  }

  if (app.url?.startsWith('file://') && !fileUrlExists(app.url)) {
    add('error', 'open_file_missing', '「開く」で開くファイルが見つかりません');
  }
  if (!githubOnly && !app.startCommand && !app.url && !app.port && git.exists !== false) {
    add('warn', 'no_launch', '起動コマンドも開くURLも未設定です');
  }

  if (git.exists !== false && app.repoPath) {
    if (git.isRepo === false) {
      add('warn', 'not_repo', 'git で管理されていません（変更が記録されません）');
    } else if (git.isRepo) {
      const onlyManifest = git.dirtyCount === 1 && git.dirtyFiles?.[0] === 'kanri.json';
      if (onlyManifest) {
        // kanri が書いた設定ファイルだけなら、次にコミットするときに一緒に入れれば十分
        add('info', 'manifest_uncommitted', 'kanri.json がまだコミットされていません（次の保存で一緒に記録されます）');
      } else if (git.dirtyCount > 0) {
        add('warn', 'dirty', `コミットしていない変更が ${git.dirtyCount}件あります`);
      }
      if (git.unpushed > 0) add('warn', 'unpushed', `GitHub に送っていないコミットが ${git.unpushed}件あります`);

      if (!git.remote) add('info', 'no_remote', 'GitHub に保存されていません（この Mac にしかありません）');
    }
  }

  if (app.autoDetected) add('info', 'unreviewed', '自動検出されたままです。内容を確認して保存してください');

  const order = { error: 0, warn: 1, info: 2 };
  return issues.sort((a, b) => order[a.level] - order[b.level]);
}

module.exports = { detect, fileUrlExists };
