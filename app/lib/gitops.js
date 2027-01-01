'use strict';
// kanri の画面から行う git 操作（取り込み・新規作成・コミット・GitHub への送信）。
// どれもシェルを通さず引数の配列で git を呼ぶ（パスやメッセージに記号があっても安全なように）。
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// パスワードを聞かれても画面からは答えられないので、待たずにすぐ失敗させる。
// Mac のキーチェーンに保存済みの認証情報は今までどおり使われる。
const credentials = require('./credentials');

const NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
};

// login: GitHub とやりとりするアカウント。キーチェーンに複数のアカウントがあっても取り違えないように指定する。
const loginArgs = (login) => (login ? ['-c', `credential.https://github.com.username=${login}`] : []);

function run(args, { cwd, login, timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile('git', [...credentials.helper(), ...loginArgs(login), ...args], {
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

// ログインしていない・権限が足りないことによる失敗か
const needsLogin = (stderr) => /Authentication failed|could not read (Username|Password)|terminal prompts disabled|returned error: 40[13]|Permission to .* denied|Repository not found|Permission denied \(publickey\)/i.test(stderr || '');

// GitHub とのやりとりに失敗したときに、何をすればいいかを日本語で添える
function explainFailure(stderr, { login } = {}) {
  const text = stderr || '';
  if (needsLogin(text)) {
    return [
      'GitHub にログインできませんでした（非公開リポジトリか、別のアカウントの権限が必要です）。',
      `「設定」から ${login ? `@${login} で` : ''}ログインすると、できるようになります。`,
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
async function save(repoPath, { message, push = true, identity = null, login } = {}) {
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
          ? '記録に残す名前とメールが未設定です。「設定」に GitHub のアカウントを登録してください。'
          : 'コミットできませんでした',
      };
    }
  }

  if (!push) return { ok: true, steps, pushed: false };
  if (!before.remote) return { ok: true, steps, pushed: false, note: 'GitHub が未登録なので、この Mac の中にだけ記録しました。' };

  const pushArgs = before.upstream ? ['push'] : ['push', '-u', 'origin', 'HEAD'];
  let pushed = await run(pushArgs, { cwd: repoPath, login });
  steps.push({ step: 'push', ...pushed });
  // GitHub の方が先に進んでいたら、その上に自分の変更を載せ直して、もう一度だけ送る
  if (!pushed.ok && /fetch first|non-fast-forward|\[rejected\]/i.test(pushed.stderr)) {
    await fetch(repoPath, { login });
    const rebased = await run([...idArgs, 'rebase', '@{upstream}'], { cwd: repoPath });
    steps.push({ step: 'rebase', ...rebased });
    if (!rebased.ok) {
      await run(['rebase', '--abort'], { cwd: repoPath });
      return { ok: false, steps, committed: before.files.length > 0, error: 'GitHub でも同じところが変更されていたため、送れませんでした。この Mac の変更は記録済みで、消えていません。Claude Code に「GitHub の最新を取り込んで送って」と頼んでください。' };
    }
    pushed = await run(pushArgs, { cwd: repoPath, login });
    steps.push({ step: 'push', ...pushed });
  }
  if (!pushed.ok) {
    return { ok: false, steps, needLogin: needsLogin(pushed.stderr), committed: before.files.length > 0, error: `GitHub に送れませんでした。${explainFailure(pushed.stderr) ? `\n${explainFailure(pushed.stderr)}` : ''}` };
  }
  return { ok: true, steps, pushed: true };
}

// ダウンロード（clone）。onProgress には 0〜100 の数字が来る。
function clone(url, dest, { onProgress } = {}) {
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn('git', [...credentials.helper(), 'clone', '--progress', '--', url, dest], {
      env: { ...process.env, ...NO_PROMPT_ENV }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 60 * 60_000);
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      const percent = [...text.matchAll(/Receiving objects:\s+(\d+)%/g)].at(-1);
      if (percent) onProgress?.(Number(percent[1]));
      // 進み具合の行（%）は失敗の説明に要らない
      stderr += text.split(/[\r\n]+/).filter((l) => l && !/\d+% \(|^remote: (Enumerating|Counting|Compressing|Total)/.test(l)).join('\n') + '\n';
      stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, stdout: '', stderr: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout: '', stderr: stderr.trim() }); });
  });
}

// GitHub の様子を見るだけ（手元のファイルは変えない）
const fetch = (repoPath, { login } = {}) => run(['fetch', '--quiet', 'origin'], { cwd: repoPath, login, timeout: 25_000 });

// GitHub の新しい内容を取り込む。手元の変更とぶつかるときは何も変えずに失敗する。
async function pull(repoPath, { login } = {}) {
  const fetched = await fetch(repoPath, { login });
  if (!fetched.ok) {
    return { ok: false, needLogin: needsLogin(fetched.stderr), error: explainFailure(fetched.stderr, { login }) || 'GitHub から読めませんでした' };
  }
  const merged = await run(['merge', '--ff-only', '@{upstream}'], { cwd: repoPath });
  if (merged.ok) return { ok: true };
  const text = `${merged.stderr}${merged.stdout}`;
  if (/would be overwritten|local changes/i.test(text)) {
    return { ok: false, error: 'この Mac で変更したファイルが、GitHub でも変わっています。「⋯」の「GitHub に保存」を試すか、Claude Code に「GitHub の最新を取り込んで」と頼んでください（何も上書きしていません）' };
  }
  if (/fast-forward|diverg/i.test(text)) {
    return { ok: false, error: 'この Mac と GitHub の両方で変更されています。Claude Code に「GitHub の最新を取り込んで」と頼んでください（何も上書きしていません）' };
  }
  return { ok: false, error: `最新にできませんでした。\n${text.trim()}` };
}

// kanri 自身の更新をどこから受け取るか。main がいまの版を含んでいれば main、まだなら今のブランチの続き。
async function updateSource(repoPath) {
  const contained = await run(['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main'], { cwd: repoPath });
  return contained.ok ? 'origin/main' : '@{upstream}';
}

// kanri 自身を最新にする。作業用のブランチにいるときは、main に追いつかれていれば main に移る。
async function updateFromMain(repoPath) {
  const fetched = await fetch(repoPath);
  if (!fetched.ok) return { ok: false, error: explainFailure(fetched.stderr) || 'GitHub から読めませんでした' };
  if (await updateSource(repoPath) === 'origin/main') {
    const branch = (await run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath })).stdout.trim();
    if (branch !== 'main') {
      const hasMain = await run(['show-ref', '--verify', '--quiet', 'refs/heads/main'], { cwd: repoPath });
      // 手元に main が無ければ、いまの版と同じところに作ってから進める（途中で古い版に戻らないように）
      const moved = hasMain.ok
        ? await run(['fetch', '--quiet', '.', 'refs/remotes/origin/main:refs/heads/main'], { cwd: repoPath })
          .then((r) => (r.ok ? run(['switch', '--quiet', 'main'], { cwd: repoPath }) : r))
        : await run(['switch', '--quiet', '-c', 'main', '--no-track'], { cwd: repoPath });
      if (moved.ok) await run(['branch', '--quiet', '--set-upstream-to=origin/main', 'main'], { cwd: repoPath });
    }
  }
  return pull(repoPath);
}

// GitHub にある別のブランチに切り替える（手元に変更が残っているときは何もしない）
async function switchBranch(repoPath, branch) {
  const exists = await run(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: repoPath });
  if (!exists.ok) return { ok: false, error: `「${branch}」が見つかりませんでした` };
  const result = await run(['switch', branch], { cwd: repoPath });
  if (result.ok) return { ok: true };
  return {
    ok: false,
    error: /would be overwritten|local changes/i.test(result.stderr)
      ? 'この Mac で変更したファイルがあるため、切り替えられませんでした。先に「GitHub に保存」してください（何も変えていません）'
      : `切り替えられませんでした。\n${result.stderr.trim()}`,
  };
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
  run, status, save, clone, fetch, pull, switchBranch, updateSource, updateFromMain, init, setIdentity, needsLogin,
  parseGithubUrl, cloneUrlFor, safeFolderName, isDirectChild, explainFailure,
};
