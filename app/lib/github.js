'use strict';
// GitHub からリポジトリの一覧と kanri.json を読む（書き込みは一切しない）。
//
// 非公開リポジトリも読めるよう、git がふだん使っている認証情報（Mac ならキーチェーン）を
// `git credential fill` で借りる。新しくトークンを登録してもらう必要はない。
// 認証情報が無い・別のアカウントのものだったときは、公開リポジトリだけを読む。
// 通信先は api.github.com と raw.githubusercontent.com だけ。
const { tokenFor } = require('./credentials');
const about = require('./about');

// テストでは偽の GitHub に向けられるようにしておく
const API = (process.env.KANRI_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const RAW = (process.env.KANRI_GITHUB_RAW || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 10; // 1ページ100件。1000件を超えるアカウントは想定しない

const keyOf = (owner, repo) => `${owner}/${repo}`.toLowerCase();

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
  return { data: await res.json(), link: res.headers.get('link') || '', scopes: res.headers.get('x-oauth-scopes') };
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

// アカウントの情報。メールは、GitHub が用意している公開用のもの（本当のアドレスを出さない）を組み立てる。
async function getUser(login) {
  const { data } = await getJson(`${API}/users/${encodeURIComponent(login)}`, null);
  return toUser(data);
}

const toUser = (u) => ({ login: u.login, name: u.name || u.login, email: `${u.id}+${u.login}@users.noreply.github.com` });

// トークンが使えるか確かめて、誰のものかを返す
async function checkToken(token) {
  const { data, scopes } = await getJson(`${API}/user`, token);
  // 昔からある形式のトークンは、付いている権限を答えてくる。repo が無いと非公開のものが読めない。
  if (scopes != null && !scopes.split(/[,\s]+/).includes('repo')) {
    throw new Error('このトークンには「repo」の権限がありません。作り直すときに「repo」にチェックを入れてください');
  }
  return toUser(data);
}

// アカウントのリポジトリ一覧。
// 戻り値: { repos, withPrivate, expired }（withPrivate: 非公開も含めて読めたか、expired: 覚えていたログインが無効だったか）
async function listRepos(login) {
  const token = await tokenFor(login);
  let expired = false;
  if (token) {
    try {
      const { data: me } = await getJson(`${API}/user`, token);
      if (me?.login?.toLowerCase() === login.toLowerCase()) {
        const repos = await getAllPages(`${API}/user/repos?affiliation=owner&per_page=100&sort=pushed`, token);
        return { repos: repos.map(simplify), withPrivate: true, expired: false, token };
      }
    } catch (err) {
      if (err.status !== 401) throw err;
      expired = true; // 公開リポジトリだけ読む
    }
  }
  const repos = await getAllPages(`${API}/users/${encodeURIComponent(login)}/repos?type=owner&per_page=100&sort=pushed`, null);
  return { repos: repos.map(simplify), withPrivate: false, expired, token: null };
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

// 名前と説明の手がかり（README と、画面の <title>）。通信に失敗したら throw、ファイルが無いだけなら空。
async function readAbout(repo, token) {
  const at = (name) => [repo.owner, repo.name, repo.defaultBranch, name].map(encodeURIComponent).join('/');
  const head = async (name) => {
    if (!name) return '';
    const res = await request(`${RAW}/${at(name)}`, repo.private ? token : null, { raw: true });
    if (res.status === 404) return '';
    if (!res.ok) throw new Error(explainStatus(res));
    return about.decode(await readStart(res, about.MAX_BYTES));
  };
  let files = { readme: 'README.md', html: 'index.html' };
  if (token) {
    // ログインしていれば、ファイルの一覧から正しい名前が分かる（していないと回数の上限が小さいので、よくある名前で試す）
    const url = `${API}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/?ref=${encodeURIComponent(repo.defaultBranch)}`;
    try {
      const { data } = await getJson(url, token);
      files = about.choose((Array.isArray(data) ? data : []).filter((f) => f.type === 'file').map((f) => f.name));
    } catch (err) {
      if (err.status !== 404) throw err; // 404 は空のリポジトリ
      files = { readme: '', html: '' };
    }
  }
  const readme = about.parseReadme(await head(files.readme));
  const html = about.parseHtml(await head(files.html));
  return { title: about.pickTitle([readme.title, html.title], [repo.name]), summary: about.pickSummary([readme.summary, html.summary]) };
}

// 大きいファイルでも先頭だけ受け取って切る
async function readStart(res, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= limit) break; // 抜けると残りの受信は取りやめになる
  }
  return Buffer.concat(chunks).subarray(0, limit);
}

module.exports = { keyOf, getUser, checkToken, listRepos, readManifest, readAbout, pagesUrl };
