'use strict';
// 一覧の「要対応」欄に出す項目を判定する。
// level: error（今すぐ直す） / warn（そのうち直す） / info（確認だけ）
// action: 画面で出すボタンの種類（edit=編集, logs=起動ログ, reveal=フォルダ, save=保存,
//         fix-identity=コミットする人を合わせる, fix-remote=ログイン名を URL に入れる）
const fs = require('node:fs');
const { fileURLToPath } = require('node:url');

function fileUrlExists(url) {
  try {
    return fs.existsSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

function detect(app, { git = {}, runtime = {}, manifest = {}, account = null, accountCount = 0 } = {}) {
  if (app.status === 'archived') return []; // 凍結中のものは追いかけない
  const issues = [];
  const add = (level, code, message, action = null) => issues.push({ level, code, message, action });

  // GitHub にだけあるアプリ（この Mac に取り込んでいない）は、行の「取り込む」で足りるので要対応には出さない
  const githubOnly = !app.repoPath && Boolean(app.github);
  if (!app.repoPath) {
    if (!githubOnly) add('warn', 'no_folder', 'フォルダが登録されていません', 'edit');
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
  if (!githubOnly && !app.startCommand && !app.url && !app.port && git.exists !== false) {
    add('warn', 'no_launch', '起動コマンドも開くURLも未設定です', 'edit');
  }

  if (git.exists !== false && app.repoPath) {
    if (git.isRepo === false) {
      add('warn', 'not_repo', 'git で管理されていません（変更が記録されません）', 'reveal');
    } else if (git.isRepo) {
      const onlyManifest = git.dirtyCount === 1 && git.dirtyFiles?.[0] === 'kanri.json';
      if (onlyManifest) {
        // kanri が書いた設定ファイルだけなら、次にコミットするときに一緒に入れれば十分
        add('info', 'manifest_uncommitted', 'kanri.json がまだコミットされていません（次の保存で一緒に記録されます）', 'save');
      } else if (git.dirtyCount > 0) {
        add('warn', 'dirty', `コミットしていない変更が ${git.dirtyCount}件あります`, 'save');
      }
      if (git.unpushed > 0) add('warn', 'unpushed', `GitHub に送っていないコミットが ${git.unpushed}件あります`, 'save');

      // 別アカウントのリポジトリ：コミットする人・ログイン名の取り違えを見つける
      if (account?.email && git.email && git.email.toLowerCase() !== account.email.toLowerCase()) {
        add('warn', 'identity_mismatch', `@${account.login} のリポジトリですが、コミットする人が ${git.email} になっています`, 'fix-identity');
      }
      const httpsWithoutLogin = /^https:\/\/github\.com\//i.test(git.remote || '');
      if (account && accountCount >= 2 && httpsWithoutLogin) {
        add('warn', 'remote_login_missing', `GitHub に送るとき、どのアカウント（@${account.login}）でログインするかが決まっていません`, 'fix-remote');
      }
      if (!git.remote) add('info', 'no_remote', 'GitHub に保存されていません（この Mac にしかありません）', null);
    }
  }

  if (app.autoDetected) add('info', 'unreviewed', '自動検出されたままです。内容を確認して保存してください', 'edit');

  const order = { error: 0, warn: 1, info: 2 };
  return issues.sort((a, b) => order[a.level] - order[b.level]);
}

module.exports = { detect };
