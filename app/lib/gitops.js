'use strict';
// kanri の画面から行う git 操作（取り込み・新規作成・コミット・GitHub への送信）。
// どれもシェルを通さず引数の配列で git を呼ぶ（パスやメッセージに記号があっても安全なように）。
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// パスワードを聞かれても画面からは答えられないので、待たずにすぐ失敗させる。
// Mac のキーチェーンに保存済みの認証情報は今までどおり使われる。
const NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
};

function run(args, { cwd, timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ...NO_PROMPT_ENV },
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// https://github.com/owner/repo(.git) / git@github.com:owner/repo(.git) / owner/repo を受け付ける
function parseGithubUrl(input) {
  const text = String(input || '').trim();
  let m = text.match(/^https:\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  if (m) return { owner: m[1], repo: m[2], ssh: false };
  m = text.match(/^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/);
  if (m) return { owner: m[1], repo: m[2], ssh: true };
  m = text.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/);
  if (m) return { owner: m[1], repo: m[2], ssh: false };
  return null;
}

// https の場合は URL にログイン名を入れる。Mac のキーチェーンはログイン名ごとに
// 認証情報を分けて覚えるので、アカウントが2つあっても取り違えなくなる。
function cloneUrlFor({ owner, repo, ssh }, login) {
  if (ssh) return `git@github.com:${owner}/${repo}.git`;
  return `https://${login ? `${encodeURIComponent(login)}@` : ''}github.com/${owner}/${repo}.git`;
}

// フォルダ名として安全か（区切り文字・先頭のドットやハイフンを許さない）
function safeFolderName(name) {
  const text = String(name || '').trim();
  if (!text || text.length > 100) return null;
  if (/[/\\:*?"<>|\0]/.test(text) || /^[.-]/.test(text)) return null;
  return text;
}

// 指定フォルダ（監視フォルダ）の直下であることを確かめる
function isDirectChild(parent, child) {
  return path.dirname(path.resolve(child)) === path.resolve(parent);
}

// GitHub 認証で失敗したときに、何をすればいいかを日本語で添える
function explainFailure(stderr, { login } = {}) {
  const text = stderr || '';
  if (/Authentication failed|could not read Username|terminal prompts disabled|403|Permission to .* denied|Repository not found|Permission denied \(publickey\)/i.test(text)) {
    return [
      'GitHub にログインできませんでした（非公開リポジトリか、別のアカウントの権限が必要です）。',
      `ターミナルで一度だけ ${login ? `「${login}」アカウントの` : ''}認証を済ませると、次からは kanri から操作できます。`,
      'README の「別のアカウントのアプリ」を見てください。',
    ].join('\n');
  }
  if (/Could not resolve host|Failed to connect|timed out/i.test(text)) {
    return 'GitHub につながりませんでした。ネットワークを確認して、もう一度試してください。';
  }
  if (/already exists and is not an empty directory/i.test(text)) {
    return '同じ名前のフォルダがすでにあります。';
  }
  return '';
}

function changedFiles(statusText) {
  return statusText.split('\n').filter(Boolean).map((line) => ({ state: line.slice(0, 2).trim(), file: line.slice(3) }));
}

async function status(repoPath) {
  const [st, branch, upstream, name, email, remote] = await Promise.all([
    run(['status', '--porcelain', '--untracked-files=all'], { cwd: repoPath }),
    run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath }),
    run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: repoPath }),
    run(['config', 'user.name'], { cwd: repoPath }),
    run(['config', 'user.email'], { cwd: repoPath }),
    run(['remote', 'get-url', 'origin'], { cwd: repoPath }),
  ]);
  return {
    files: st.ok ? changedFiles(st.stdout.replace(/\s+$/, '')) : [],
    branch: branch.stdout.trim(),
    upstream: upstream.ok ? upstream.stdout.trim() : '',
    identity: { name: name.stdout.trim(), email: email.stdout.trim() },
    remote: remote.ok ? remote.stdout.trim() : '',
  };
}

// 変更をすべてコミットし、必要なら GitHub に送る。
// identity を渡すとこのコミットだけその名前・メールで記録する（アカウント別の設定用）。
async function save(repoPath, { message, push = true, identity = null } = {}) {
  const steps = [];
  const idArgs = identity?.name && identity?.email
    ? ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`]
    : [];
  const before = await status(repoPath);

  if (before.files.length) {
    const add = await run(['add', '-A'], { cwd: repoPath });
    steps.push({ step: 'add', ...add });
    if (!add.ok) return { ok: false, steps, error: '変更をまとめられませんでした（git add）' };
    const commit = await run([...idArgs, 'commit', '-m', message || 'kanri から保存'], { cwd: repoPath });
    steps.push({ step: 'commit', ...commit });
    if (!commit.ok) {
      const noIdentity = /Please tell me who you are|empty ident/i.test(commit.stderr);
      return {
        ok: false, steps,
        error: noIdentity
          ? 'コミットする人の名前・メールが未設定です。設定 →「GitHub アカウント」で登録してください。'
          : 'コミットできませんでした',
      };
    }
  }

  if (!push) return { ok: true, steps, pushed: false };
  if (!before.remote) return { ok: true, steps, pushed: false, note: 'GitHub が未登録なので、この Mac の中にだけ記録しました。' };

  const pushArgs = before.upstream ? ['push'] : ['push', '-u', 'origin', 'HEAD'];
  const pushed = await run(pushArgs, { cwd: repoPath });
  steps.push({ step: 'push', ...pushed });
  if (!pushed.ok) {
    return { ok: false, steps, committed: before.files.length > 0, error: `GitHub に送れませんでした。${explainFailure(pushed.stderr) ? `\n${explainFailure(pushed.stderr)}` : ''}` };
  }
  return { ok: true, steps, pushed: true };
}

async function clone(url, dest) {
  const result = await run(['clone', '--', url, dest], { timeout: 300_000 });
  return result;
}

async function setIdentity(repoPath, identity) {
  if (!identity?.name || !identity?.email) return;
  await run(['config', 'user.name', identity.name], { cwd: repoPath });
  await run(['config', 'user.email', identity.email], { cwd: repoPath });
}

// 新しいアプリのフォルダを作り、git で管理を始める
async function init(dir) {
  fs.mkdirSync(dir);
  const result = await run(['init', '-q'], { cwd: dir });
  if (!result.ok) throw new Error(`git init に失敗しました: ${result.stderr}`);
}

module.exports = {
  run, status, save, clone, init, setIdentity,
  parseGithubUrl, cloneUrlFor, safeFolderName, isDirectChild, explainFailure,
};
