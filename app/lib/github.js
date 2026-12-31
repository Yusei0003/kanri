'use strict';
// GitHub からリポジトリの一覧と kanri.json を読む（書き込みは一切しない）。
//
// 非公開リポジトリも読めるよう、git がふだん使っている認証情報（Mac ならキーチェーン）を
// `git credential fill` で借りる。新しくトークンを登録してもらう必要はない。
// 認証情報が無い・別のアカウントのものだったときは、公開リポジトリだけを読む。
// 通信先は api.github.com と raw.githubusercontent.com だけ。
const { execFile } = require('node:child_process');

// テストでは偽の GitHub に向けられるようにしておく
const API = (process.env.KANRI_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const RAW = (process.env.KANRI_GITHUB_RAW || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 10; // 1ページ100件。1000件を超えるアカウントは想定しない

const keyOf = (owner, repo) => `${owner}/${repo}`.toLowerCase();

// git に覚えさせてある github.com の認証情報（トークン）を取り出す。無ければ null。
// 画面やターミナルに入力を求めることは絶対にしない（無ければ黙って諦める）。
function tokenFor(login) {
  return new Promise((resolve) => {
    const child = execFile('git', ['-c', 'core.askPass=', '-c', 'credential.interactive=false', 'credential', 'fill'], {
      timeout: 8000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
      },
    }, (err, stdout) => {
      if (err) return resolve(null);
      const fields = Object.fromEntries(String(stdout).split('\n').filter(Boolean).map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)];
      }));
      // 別のアカウントの認証情報が返ってきたときは使わない
      if (fields.username && fields.username.toLowerCase() !== login.toLowerCase()) return resolve(null);
      resolve(fields.password || null);
    });
    child.stdin.on('error', () => {}); // git がすぐ終了したときの EPIPE を無視する
    child.stdin.end(`protocol=https\nhost=github.com\nusername=${login}\n\n`);
  });
}

async function request(url, token, { raw = false } = {}) {
  const headers = { 'User-Agent': 'kanri', Accept: raw ? '*/*' : 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    return await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    throw new Error(timedOut
      ? 'GitHub から返事がありませんでした（時間切れ）'
      : 'GitHub につながりませんでした（インターネットの接続を確認してください）');
  }
}

async function getJson(url, token) {
  const res = await request(url, token);
  if (!res.ok) {
    const err = new Error(explainStatus(res));
    err.status = res.status;
    throw err;
  }
  return { data: await res.json(), link: res.headers.get('link') || '' };
}

function explainStatus(res) {
  if (res.status === 401) return 'GitHub の認証情報が無効です（期限切れのトークンかもしれません）';
  if (res.status === 404) return 'GitHub にそのアカウントが見つかりません';
  if (res.status === 403 || res.status === 429) {
    if (res.headers.get('x-ratelimit-remaining') === '0') return 'GitHub への問い合わせ回数の上限に達しました（1時間ほどで戻ります）';
    return 'GitHub に断られました（403）';
  }
  return `GitHub から読めませんでした（${res.status}）`;
}

async function getAllPages(firstUrl, token) {
  const all = [];
  let url = firstUrl;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const { data, link } = await getJson(url, token);
    if (!Array.isArray(data)) break;
    all.push(...data);
    const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] || null;
    // 認証情報を付けて送るので、GitHub の API 以外へは行かない
    url = next && next.startsWith(`${API}/`) ? next : null;
  }
  return all;
}

// GitHub Pages で公開していれば、その URL（「開く」で使う）
function pagesUrl(repo) {
  if (repo.homepage && /^https?:\/\//i.test(repo.homepage)) return repo.homepage;
  if (!repo.has_pages) return '';
  const owner = repo.owner.login.toLowerCase();
  if (repo.name.toLowerCase() === `${owner}.github.io`) return `https://${owner}.github.io/`;
  return `https://${owner}.github.io/${repo.name}/`;
}

function simplify(repo) {
  return {
    key: keyOf(repo.owner.login, repo.name),
    owner: repo.owner.login,
    name: repo.name,
    description: repo.description || '',
    htmlUrl: repo.html_url,
    private: Boolean(repo.private),
    fork: Boolean(repo.fork),
    archived: Boolean(repo.archived),
    defaultBranch: repo.default_branch || 'main',
    pushedAt: repo.pushed_at || null,
    pagesUrl: pagesUrl(repo),
  };
}

// アカウントのリポジトリ一覧。
// 戻り値: { repos, withPrivate }（withPrivate: 非公開も含めて読めたか）
async function listRepos(login) {
  const token = await tokenFor(login);
  if (token) {
    try {
      const { data: me } = await getJson(`${API}/user`, token);
      if (me?.login?.toLowerCase() === login.toLowerCase()) {
        const repos = await getAllPages(`${API}/user/repos?affiliation=owner&per_page=100&sort=pushed`, token);
        return { repos: repos.map(simplify), withPrivate: true, token };
      }
    } catch (err) {
      if (err.status !== 401) throw err;
      // トークンが無効なら公開リポジトリだけ読む
    }
  }
  const repos = await getAllPages(`${API}/users/${encodeURIComponent(login)}/repos?type=owner&per_page=100&sort=pushed`, null);
  return { repos: repos.map(simplify), withPrivate: false, token: null };
}

// リポジトリの kanri.json（あれば）。無い・読めない・書式が壊れているときは null。
async function readManifest(repo, token) {
  try {
    const path = [repo.owner, repo.name, repo.defaultBranch, 'kanri.json'].map(encodeURIComponent).join('/');
    const res = await request(`${RAW}/${path}`, repo.private ? token : null, { raw: true });
    if (!res.ok) return null;
    const data = JSON.parse(await res.text());
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

module.exports = { keyOf, tokenFor, listRepos, readManifest, pagesUrl };
