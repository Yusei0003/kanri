'use strict';
// 手元の git コマンドからリポジトリ情報を読む（通信はしない）。
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CACHE_TTL_MS = 12_000;
const cache = new Map(); // repoPath -> { at, info }

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5000, windowsHide: true }, (err, stdout) => {
      // 先頭は削らない（status --porcelain の " M file" の空白に意味がある）
      resolve(err ? null : stdout.trimEnd());
    });
  });
}

function isRepo(dir) {
  try {
    return fs.statSync(path.join(dir, '.git')).isDirectory() || fs.statSync(path.join(dir, '.git')).isFile();
  } catch {
    return false;
  }
}

// git@github.com:owner/repo.git / https://github.com/owner/repo.git → ブラウザで開けるURL
function toBrowserUrl(remote) {
  if (!remote) return '';
  const m = remote.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/i);
  return m ? `https://github.com/${m[1]}/${m[2]}` : '';
}

// リポジトリの持ち主（GitHub のアカウント名・組織名）
function ownerOf(remote) {
  const m = String(remote || '').match(/github\.com[:/]([^/]+)\//i);
  return m ? m[1] : '';
}

// https://ユーザー:トークン@github.com/… のようにトークンが埋め込まれていても画面に出さない
const hideSecret = (remote) => String(remote || '').replace(/\/\/([^:@/]+):[^@/]+@/, '//$1:***@');

async function readInfo(repoPath) {
  if (!repoPath || !isRepo(repoPath)) return { exists: fs.existsSync(repoPath || ''), isRepo: false };

  const [branch, log, status, remote, email] = await Promise.all([
    git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repoPath, ['log', '-1', '--format=%h%x1f%cI%x1f%s']),
    git(repoPath, ['status', '--porcelain']),
    git(repoPath, ['remote', 'get-url', 'origin']).then((r) => (r == null ? r : hideSecret(r))),
    git(repoPath, ['config', 'user.email']), // このリポジトリでコミットする人のメール
  ]);

  // GitHub（リモート）に送っていないコミット数。手元にあるリモートの記録と比べるだけで、通信はしない。
  const unpushed = remote && log
    ? Number(await git(repoPath, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])) || 0
    : 0;

  // GitHub にあって、この Mac にまだ取り込んでいないコミット数（最後に fetch した時点）
  const behind = remote && log
    ? Number(await git(repoPath, ['rev-list', '--count', 'HEAD..@{upstream}'])) || 0
    : 0;

  const [hash, date, subject] = (log || '').split('\x1f');

  // GitHub の別のブランチ（Claude Code が作る claude/… など）に、いまより新しい作業があるか
  let newerBranch = null;
  if (remote && hash) {
    const [refs, upstream] = await Promise.all([
      git(repoPath, ['for-each-ref', '--no-merged', 'HEAD', '--sort=-committerdate', '--count=6',
        '--format=%(refname)%1f%(committerdate:iso-strict)', 'refs/remotes/origin']),
      git(repoPath, ['rev-parse', '--symbolic-full-name', '@{upstream}']),
    ]);
    const top = (refs || '').split('\n').filter(Boolean).map((line) => line.split('\x1f'))
      .filter(([ref]) => ref !== 'refs/remotes/origin/HEAD')[0];
    if (top && top[0] !== upstream && Date.parse(top[1]) > Date.parse(date)) {
      newerBranch = { name: top[0].replace('refs/remotes/origin/', ''), date: top[1] };
    }
  }
  return {
    newerBranch,
    unpushed,
    behind,
    exists: true,
    isRepo: true,
    branch: branch || '',
    lastCommit: hash ? { hash, date: date || '', subject: subject || '' } : null,
    dirtyCount: status ? status.split('\n').filter(Boolean).length : 0,
    // 「kanri.json だけが未コミット」を見分けるため、変更されたファイル名も少しだけ持つ
    dirtyFiles: status ? status.split('\n').filter(Boolean).slice(0, 20).map((l) => l.slice(3)) : [],
    remote: remote || '',
    githubUrl: toBrowserUrl(remote),
    owner: ownerOf(remote),
    email: email || '',
  };
}

async function info(repoPath, { force = false } = {}) {
  const hit = cache.get(repoPath);
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.info;
  const fresh = await readInfo(repoPath);
  cache.set(repoPath, { at: Date.now(), info: fresh });
  return fresh;
}

module.exports = { info, isRepo, toBrowserUrl, ownerOf, invalidate: (p) => cache.delete(p), invalidateAll: () => cache.clear() };
