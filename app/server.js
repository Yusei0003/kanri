'use strict';
// kanri - Claude Code で作ったアプリを管理するローカルダッシュボード
// 依存パッケージなし。127.0.0.1 のみで待ち受ける。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');

const store = require('./lib/store');
const runner = require('./lib/runner');
const git = require('./lib/git');
const manifest = require('./lib/manifest');
const issues = require('./lib/issues');
const history = require('./lib/history');
const { exportCsv } = require('./lib/csv');
const gitops = require('./lib/gitops');
const templates = require('./lib/templates');
const github = require('./lib/github');
const credentials = require('./lib/credentials');
const jobs = require('./lib/jobs');
const launcher = require('./lib/launcher');
const about = require('./lib/about');
const { scan, guessStartCommand, guessUrl, guessName } = require('./lib/scan');

const PORT = Number(process.env.PORT) || 7788;
const HOST = '127.0.0.1'; // 外部からは接続できない
const PUBLIC_DIR = path.join(__dirname, 'public');

// いま動いている版と、フォルダにある版。「更新したのに開き直していない」ことに気づけるようにする。
const KANRI_ROOT = path.join(__dirname, '..');
async function codeVersion() {
  if (fs.existsSync(path.join(KANRI_ROOT, '.git'))) {
    const log = await gitops.run(['log', '-1', '--format=%h（%cs）'], { cwd: KANRI_ROOT, timeout: 5000 });
    if (log.ok && log.stdout.trim()) return log.stdout.trim();
  }
  return 'ZIP 版';
}
const runningVersion = codeVersion();

const STATUS_LABELS = {
  idea: '構想',
  developing: '開発中',
  testing: '試験運用',
  production: '運用中',
  archived: '凍結',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const json = (res, code, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
};

// 入力欄に「~/Documents/GitHub」や、前後に引用符・空白が付いたパスを入れても通るようにする。
function expandPath(value) {
  if (typeof value !== 'string') return value;
  let p = value.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (path.isAbsolute(p) && p.length > 1) p = p.replace(/[\\/]+$/, '');
  return p;
}

function normalizePaths(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  for (const key of ['repoPath', 'root', 'path', 'downloadDir']) {
    if (typeof body[key] === 'string') body[key] = expandPath(body[key]);
  }
  if (Array.isArray(body.scanRoots)) body.scanRoots = body.scanRoots.map(expandPath);
  return body;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error('リクエストが大きすぎます'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      let body;
      try { body = JSON.parse(raw); } catch { return reject(new Error('JSON を解釈できません')); }
      resolve(normalizePaths(body));
    });
    req.on('error', reject);
  });
}

// ブラウザで開いている別のサイトから API を叩かれるのを防ぐ。
// kanri は起動コマンドをそのまま実行できてしまうため、ここは素通しにしない。
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`]);

function rejectReason(req) {
  // Host が localhost 以外 = DNS リバインディング経由の可能性。
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) {
    return 'ホスト名が許可されていません';
  }
  if (req.method === 'GET' || req.method === 'HEAD') return null;

  // Origin があれば一致必須。無い場合（curl など）はそのまま通す。
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin.toLowerCase())) {
    return 'Origin が許可されていません';
  }
  // JSON 以外の content-type はプリフライトを伴わない「単純リクエスト」で送れてしまう。
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/json') {
    return 'content-type は application/json のみ受け付けます';
  }
  return null;
}

function openExternally(target) {
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', target]]
    : process.platform === 'darwin'
      ? ['open', [target]]
      : ['xdg-open', [target]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (err) => console.error(`[kanri] 開けませんでした: ${err.message}`));
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const appUrl = (app) => app.url || (app.port ? `http://localhost:${app.port}` : '');

// Mac のフォルダ選択の画面を出す。選ばなければ ''。
function chooseFolder(prompt) {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', 'activate', '-e', `POSIX path of (choose folder with prompt "${prompt}")`],
      { timeout: 10 * 60_000 }, (err, stdout) => resolve(err ? '' : expandPath(String(stdout))));
  });
}

// ---------- kanri.json（アプリのフォルダ側の設定）との同期 ----------
const manifestStates = new Map(); // appId -> { state, error, writeError }

const folderExists = (app) => Boolean(app.repoPath) && fs.existsSync(app.repoPath);

// 台帳の内容を kanri.json に書き出す。
// 新しくファイルを作るのは、画面で内容を決めたとき（create）だけ。ダウンロードしただけのフォルダは変更しない。
function persistManifest(app, { create = false } = {}) {
  if (!app || !folderExists(app)) return;
  const current = manifestStates.get(app.id) || {};
  if (current.state === 'broken') return; // 壊れたファイルは勝手に上書きしない（直してもらう）
  if (!create && !fs.existsSync(path.join(app.repoPath, manifest.FILE_NAME))) return;
  try {
    if (manifest.write(app.repoPath, app)) git.invalidate(app.repoPath);
    manifestStates.set(app.id, { state: 'ok' });
  } catch (err) {
    manifestStates.set(app.id, { ...current, writeError: err.message });
  }
}

// kanri.json が台帳と違っていたら（GitHub から取り込んだ、手で直した等）kanri.json を正として取り込む。
// 読むだけで、ファイルは書き換えない（書き換えると、どのアプリにも「保存していない変更」ができてしまうため）。
function syncManifest(app) {
  if (!folderExists(app)) return app;
  const read = manifest.read(app.repoPath);
  if (read.state === 'broken') {
    manifestStates.set(app.id, { state: 'broken', error: read.error });
    return app;
  }
  manifestStates.set(app.id, { state: read.state });
  if (read.state !== 'ok') return app;
  let current = app;
  if (!manifest.sameAs(read.data, app, store.normalizeApp)) {
    current = store.updateApp(app.id, manifest.fromManifest(read.data, app.repoPath), { source: 'kanri.json' });
  }
  return current;
}

// 新しく登録するとき、フォルダに kanri.json があればその内容を優先する
// （別の Mac で作った設定や、台帳を作り直したときの復元になる）。
function withManifest(input) {
  if (!input.repoPath || !fs.existsSync(input.repoPath)) return input;
  const read = manifest.read(input.repoPath);
  if (read.state !== 'ok') return input;
  const fromFile = manifest.fromManifest(read.data, input.repoPath);
  const merged = { ...input };
  for (const [key, value] of Object.entries(fromFile)) {
    const given = input[key];
    const empty = given == null || given === '' || (Array.isArray(given) && given.length === 0);
    if (empty || input.preferManifest) merged[key] = value;
  }
  delete merged.preferManifest;
  return merged;
}

// 「開くURL」欄に index.html のようなファイル名や localhost:3000 だけを書いても開けるように直す
function normalizeUrlInput(body, repoPath) {
  const url = typeof body.url === 'string' ? body.url.trim() : null;
  if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return body;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)) return { ...body, url: `http://${url}` };
  if (repoPath) return { ...body, url: manifest.fromPortableUrl(url, repoPath) };
  return body;
}

// いま動いている kanri 自身か（一覧にも出るので、二重にダウンロード・起動しないように見分ける）
const selfReal = fs.realpathSync(KANRI_ROOT);
function isSelf(app) {
  if (!folderExists(app)) return false;
  try { return fs.realpathSync(app.repoPath) === selfReal; } catch { return false; }
}

// 画面に出す名前と説明。自分で決めたものを優先し、無ければ GitHub の説明欄や README などから補う。
function displayOf(app) {
  const local = folderExists(app) ? about.local(app.repoPath) : { titles: [], summaries: [], packageName: '' };
  const repo = gitops.parseGithubUrl(app.github)?.repo;
  const plainNames = [repo, app.repoPath && path.basename(app.repoPath), local.packageName].filter(Boolean);
  const nameIsPlain = !app.fixed.includes('name') && plainNames.some((n) => about.squash(n) === about.squash(app.name));
  const written = app.description && (app.fixed.includes('description') || app.description !== app.about.github) ? about.plain(app.description) : '';
  return {
    name: (nameIsPlain && about.pickTitle([...local.titles, app.about.title], plainNames)) || app.name,
    description: written || about.pickSummary([about.plain(app.about.github), ...local.summaries, app.about.summary]),
  };
}

async function decorate(app) {
  const gitInfo = await git.info(app.repoPath);
  const runtime = runner.state(app.id);
  const manifestState = manifestStates.get(app.id) || {};
  return {
    ...app,
    ...displayOf(app),
    aboutPending: !app.about.readFor && !folderExists(app), // まだ読み取っていない
    runtime,
    git: gitInfo,
    effectiveUrl: appUrl(app),
    onThisMac: folderExists(app),
    isSelf: isSelf(app),
    job: jobs.get(app.id),
    manifest: manifestState.state || 'unknown',
    issues: issues.detect(app, { git: gitInfo, runtime, manifest: manifestState }),
  };
}

// GitHub とやりとりするときのアカウント。登録していない持ち主のものは ''（git のふだんの設定に任せる）。
async function loginOf(app) {
  return store.accountFor((await git.info(app.repoPath)).owner)?.login || '';
}

// ダウンロードしたフォルダの置き場所。設定していなければ、見張っているフォルダか「書類/GitHub」にする。
function downloadDir() {
  const { downloadDir: chosen, scanRoots } = store.getSettings();
  return chosen || (scanRoots || [])[0] || path.join(os.homedir(), 'Documents', 'GitHub');
}

// 新しく作る・ダウンロードするときの置き場所を決める。勝手な場所には書かない。
function resolveRoot(root) {
  const usual = downloadDir();
  const target = root || usual;
  const allowed = [usual, ...(store.getSettings().scanRoots || [])];
  if (!allowed.some((r) => path.resolve(r) === path.resolve(target))) return { error: '置き場所は「設定」のダウンロード先から選んでください' };
  try {
    fs.mkdirSync(target, { recursive: true });
  } catch (err) {
    return { error: `ダウンロード先のフォルダを作れませんでした: ${target}（${err.code || err.message}）。「設定」で別の場所を選んでください` };
  }
  if (!store.getSettings().downloadDir) store.updateSettings({ downloadDir: usual });
  return { root: target };
}

// すでにあるフォルダには絶対に重ねない。同じ名前があれば「repo-持ち主」「repo-2」…にする。
function freeFolder(root, { owner, repo }) {
  const names = [repo, `${repo}-${owner}`, ...Array.from({ length: 50 }, (_, i) => `${repo}-${i + 2}`)];
  const name = names.find((n) => gitops.safeFolderName(n) && !fs.existsSync(path.join(root, n)));
  if (!name) throw new Error('フォルダ名を決められませんでした');
  return path.join(root, name);
}

const ownerOfApp = (app) => gitops.parseGithubUrl(app.github)?.owner || '';
const loginError = (message, login) => Object.assign(new Error(message), { needLogin: login });

const cloning = new Set(); // いまダウンロードしている途中のフォルダ

// GitHub から clone して、置いた場所を返す。同じリポジトリのフォルダがもうあれば、それを使う。
async function cloneRepo(parsed, { root, folder, onProgress } = {}) {
  const usual = path.join(root, parsed.repo);
  if (!folder && git.isRepo(usual)) {
    const info = await git.info(usual, { force: true });
    if (store.githubKey(info.githubUrl) === `${parsed.owner}/${parsed.repo}`.toLowerCase()) return { dest: usual, reused: true };
  }
  const dest = folder ? path.join(root, folder) : freeFolder(root, parsed);
  if (fs.existsSync(dest)) throw new Error(`同じ名前のフォルダがすでにあります: ${dest}`);
  const account = store.accountFor(parsed.owner);
  cloning.add(path.resolve(dest));
  const result = await gitops.clone(gitops.cloneUrlFor(parsed, account?.login), dest, { onProgress })
    .finally(() => cloning.delete(path.resolve(dest)));
  if (!result.ok) {
    const reason = gitops.explainFailure(result.stderr, { login: account?.login || parsed.owner }) || result.stderr;
    throw gitops.needsLogin(result.stderr)
      ? loginError('ダウンロードするには GitHub へのログインが必要です', account?.login || parsed.owner)
      : new Error(`ダウンロードできませんでした。\n${reason}`);
  }
  if (account) await gitops.setIdentity(dest, account);
  return { dest, reused: false };
}

// 一覧の行に、ダウンロードしたフォルダをつなぐ。起動方法が分かっていなければ中身から推測する。
function attachFolder(app, dest) {
  manifestStates.delete(app.id);
  const isWebUrl = /^https?:\/\//i.test(app.url) && !launcher.isLocal(app.url);
  const local = guessUrl(dest);
  const patch = { repoPath: dest, startCommand: app.startCommand || guessStartCommand(dest), autoDetected: false };
  // ダウンロードしたら、公開ページではなく手元のものを開く
  if (local) patch.url = local;
  else if (isWebUrl || app.url.startsWith('file://')) patch.url = '';
  const updated = syncManifest(store.updateApp(app.id, patch, { source: 'clone' }));
  git.invalidate(dest);
  // ダウンロードする前に画面で決めた名前・説明・分類は、フォルダの kanri.json より優先する
  const mine = Object.fromEntries(app.fixed.filter((f) => app[f] !== updated[f]).map((f) => [f, app[f]]));
  if (!Object.keys(mine).length) return updated;
  const merged = store.updateApp(app.id, mine, { source: 'ui' });
  persistManifest(merged);
  return merged;
}

async function downloadApp(app, job) {
  const parsed = gitops.parseGithubUrl(app.github);
  if (!parsed) throw new Error('GitHub の場所が分かりません');
  const { root, error } = resolveRoot();
  if (error) throw new Error(error);
  const { dest, reused } = await cloneRepo(parsed, {
    root, onProgress: (percent) => { job.message = `ダウンロード中… ${percent}%`; },
  });
  attachFolder(app, dest);
  return reused
    ? `「${displayOf(store.getApp(app.id)).name}」はすでにダウンロード済みでした（${shortPath(dest)}）`
    : `「${displayOf(store.getApp(app.id)).name}」をダウンロードしました（${shortPath(dest)}）`;
}

// 画面に出すときは ~/Documents/… のように短くする
const shortPath = (p) => (p.startsWith(os.homedir() + path.sep) ? `~${p.slice(os.homedir().length)}` : p);

// 「開く」。中身が後から増えることがあるので、開き方が決まっていなければそのつど推測する。
async function openApp(app, job) {
  if (!folderExists(app)) {
    if (!app.pagesUrl && !/^https?:/i.test(app.url)) throw new Error('この Mac にフォルダがありません。先にダウンロードしてください');
    openExternally(app.pagesUrl || app.url);
    return '';
  }
  let current = app;
  const fileMissing = current.url.startsWith('file://') && !issues.fileUrlExists(current.url);
  if (fileMissing || (!current.startCommand && !appUrl(current))) {
    const patch = { url: guessUrl(current.repoPath), startCommand: current.startCommand || guessStartCommand(current.repoPath) };
    current = store.updateApp(app.id, patch, { source: 'system' });
  }
  if (!current.startCommand && !appUrl(current)) {
    openExternally(current.repoPath);
    return '画面として開けるものが見つからなかったので、フォルダを開きました';
  }
  return launcher.launch(current, job, {
    configuredUrl: appUrl(current),
    open: openExternally,
    onStarted: () => store.updateApp(app.id, { lastStartedAt: new Date().toISOString() }, { source: 'system' }),
  });
}

// Mac ではターミナルを開いて、そのフォルダで claude を起動する
function openClaudeInTerminal(dir) {
  if (process.platform !== 'darwin') return false;
  const shellQuoted = `'${dir.replace(/'/g, `'\\''`)}'`;
  const command = `cd ${shellQuoted} && claude`;
  const appleScriptString = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  try {
    spawn('osascript', ['-e', `tell application "Terminal"\n activate\n do script "${appleScriptString}"\nend tell`], {
      detached: true, stdio: 'ignore',
    }).unref();
    return true;
  } catch {
    return false;
  }
}

const listDecorated = () => Promise.all(store.listApps().map((a) => syncManifest(a)).map(decorate));

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  // public/ の外は絶対に返さない
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
}

async function handleApi(req, res, url) {
  const segments = url.pathname.split('/').filter(Boolean); // ['api', 'apps', id?, action?]
  const [, resource, id, action] = segments;
  const method = req.method;

  // ランチャーが「もう起動しているか」を見分けるための応答。
  if (resource === 'health' && method === 'GET') {
    return json(res, 200, { ok: true, app: 'kanri', pid: process.pid, port: PORT, platform: process.platform });
  }

  if (resource === 'version' && method === 'GET') {
    return json(res, 200, await versionInfo());
  }

  // 画面に必要なものを1回で返す
  if (resource === 'state' && method === 'GET') {
    return json(res, 200, {
      apps: await listDecorated(),
      accounts: (store.getSettings().accounts || []).map(({ login, name, email }) => ({ login, name, email })),
      settings: { scanRoots: store.getSettings().scanRoots || [], downloadDir: downloadDir(), downloadDirShort: shortPath(downloadDir()) },
      github: publicGithubState(),
      version: await versionInfo(),
      platform: process.platform,
    });
  }

  // GitHub のアカウント名だけで始める。名前とメールは GitHub の公開情報から決める。
  if (resource === 'connect' && method === 'POST') {
    const { login: raw } = await readBody(req);
    const login = String(raw || '').trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/^@/, '').split('/')[0];
    if (!/^[A-Za-z0-9-]+$/.test(login)) return json(res, 400, { error: 'アカウント名は英数字とハイフンだけです（github.com/ のすぐ後ろの部分）' });
    let user;
    try {
      user = await github.getUser(login);
    } catch (err) {
      return json(res, 400, { error: err.status === 404 ? `GitHub に「${login}」というアカウントは見つかりませんでした。つづりを確かめてください` : err.message });
    }
    addAccount(user);
    githubSyncOnce({ force: true }).catch(() => {});
    return json(res, 200, { ok: true, login: user.login });
  }

  // トークンでログインする（非公開のものを見る・ダウンロードする・保存するため）。トークンはキーチェーンにだけ入れる。
  if (resource === 'login' && method === 'POST') {
    const body = await readBody(req);
    const token = String(body.token || '').trim();
    if (!/^[A-Za-z0-9_]{20,}$/.test(token)) return json(res, 400, { error: 'トークンの形が違うようです。「ghp_」や「github_pat_」で始まる文字を、全部コピーして貼り付けてください' });
    let user;
    try {
      user = await github.checkToken(token);
    } catch (err) {
      return json(res, 400, { error: err.status === 401 ? 'このトークンは使えませんでした。コピーし忘れた部分がないか、期限が切れていないか確かめてください' : err.message });
    }
    if (body.login && body.login.toLowerCase() !== user.login.toLowerCase()) {
      return json(res, 400, { error: `このトークンは @${user.login} のものです。ブラウザの GitHub を @${body.login} に切り替えてから、トークンを作り直してください` });
    }
    if (!await credentials.saveToken(user.login, token)) {
      return json(res, 500, { error: 'ログイン情報をこの Mac に保存できませんでした（キーチェーンが使えない状態です）' });
    }
    addAccount(user, { savedToken: true });
    for (const app of store.listApps()) if (jobs.get(app.id)?.needLogin) jobs.clear(app.id);
    githubSyncOnce({ force: true }).catch(() => {});
    return json(res, 200, { ok: true, login: user.login });
  }

  // アカウントを外す。kanri で入れたログイン情報も消す（前からこの Mac にあったものには触らない）。
  if (resource === 'accounts' && id && method === 'DELETE') {
    const accounts = store.getSettings().accounts || [];
    const account = store.accountFor(id);
    if (!account) return json(res, 404, { error: 'アカウントが見つかりません' });
    if (account.savedToken) await credentials.forgetToken(account.login);
    store.updateSettings({ accounts: accounts.filter((a) => a !== account) });
    delete githubState.accounts[account.login];
    return json(res, 200, { ok: true });
  }

  if (resource === 'open-download-dir' && method === 'POST') {
    const { root, error } = resolveRoot();
    return error ? json(res, 400, { error }) : json(res, 200, { ok: openExternally(root) });
  }

  if (resource === 'choose-folder' && method === 'POST') {
    if (process.platform !== 'darwin') return json(res, 400, { error: 'この PC ではフォルダの選択画面を出せません。場所を入力してください' });
    return json(res, 200, { path: await chooseFolder('フォルダを選んでください') });
  }

  // この Mac にあるフォルダを一覧に足す。中に複数のアプリがあれば全部足し、以後も見張る。
  if (resource === 'add-folder' && method === 'POST') {
    const { path: dir } = await readBody(req);
    if (!dir || !path.isAbsolute(dir)) return json(res, 400, { error: 'フォルダの場所を入れてください（例: ~/Documents/GitHub）' });
    if (!fs.existsSync(dir)) return json(res, 400, { error: `フォルダが見つかりません: ${dir}` });
    if (path.resolve(dir) === os.homedir()) return json(res, 400, { error: 'ホームフォルダ全体は広すぎるので、その中のフォルダを選んでください' });
    const known = new Set(store.listApps().filter((a) => a.repoPath).map((a) => path.resolve(a.repoPath)));
    const found = scan(dir);
    // 一度外したものも、自分で選び直したのなら載せる
    store.updateSettings({
      scanRoots: git.isRepo(dir) ? store.getSettings().scanRoots : [...store.getSettings().scanRoots, dir],
      ignoredPaths: (store.getSettings().ignoredPaths || []).filter((p) => !found.some((f) => path.resolve(f.repoPath) === path.resolve(p))),
    });
    for (const item of found) await registerFolder(item, known);
    return json(res, 200, { found: found.length, paths: found.map((f) => f.repoPath) });
  }

  // kanri 自身を最新にする
  if (resource === 'self-update' && method === 'POST') {
    if (!fs.existsSync(path.join(KANRI_ROOT, '.git'))) return json(res, 400, { error: 'この kanri は ZIP でダウンロードしたもののため、自動では更新できません' });
    const before = await codeVersion();
    const result = await gitops.updateFromMain(KANRI_ROOT);
    selfUpdate = { available: result.ok ? 0 : selfUpdate.available, checkedAt: new Date().toISOString() };
    if (!result.ok) return json(res, 400, { error: `kanri を更新できませんでした。\n${result.error}` });
    const after = await codeVersion();
    return json(res, 200, { updated: before !== after, ...(await versionInfo()) });
  }

  if (resource === 'restart' && method === 'POST') {
    json(res, 200, { ok: true });
    setTimeout(() => shutdown({ restart: true }), 100);
    return;
  }

  if (resource === 'shutdown' && method === 'POST') {
    json(res, 200, { ok: true });
    console.log('[kanri] 画面から終了が指示されました');
    setTimeout(() => shutdown(), 100);
    return;
  }

  // Mac アプリが、終了前に「起動中のアプリがあるか」を確かめるのに使う
  if (resource === 'apps' && !id && method === 'GET') {
    return json(res, 200, { apps: await listDecorated() });
  }

  // 台帳を Excel で開ける CSV として出力する（上司への報告・棚卸し用）
  if (resource === 'export.csv' && method === 'GET') {
    const csv = exportCsv(await listDecorated(), { statusLabels: STATUS_LABELS });
    const stamp = new Date().toISOString().slice(0, 10);
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="kanri-apps-${stamp}.csv"; filename*=UTF-8''${encodeURIComponent(`アプリ台帳-${stamp}.csv`)}`,
    });
    res.end(csv);
    return;
  }

  if (resource === 'apps' && id && !action) {
    const app = store.getApp(id);
    if (!app) return json(res, 404, { error: 'アプリが見つかりません' });
    if (method === 'GET') return json(res, 200, { app: await decorate(app) });
    if (method === 'PATCH' || method === 'PUT') {
      const body = await readBody(req);
      // 名前・説明を空にしたら、自動のものに戻す
      const decided = ['name', 'description', 'category'].filter((f) => f in body);
      if (decided.length) body.fixed = [...app.fixed.filter((f) => !(f in body)), ...decided.filter((f) => String(body[f] || '').trim())];
      if ('name' in body && !String(body.name || '').trim()) body.name = gitops.parseGithubUrl(app.github)?.repo || path.basename(app.repoPath) || app.name;
      const updated = store.updateApp(id, normalizeUrlInput(body, body.repoPath ?? app.repoPath), { source: 'ui' });
      git.invalidate(updated.repoPath);
      // フォルダを付け替えた場合は新しいフォルダ側の状態から判定し直す
      if (updated.repoPath !== app.repoPath) manifestStates.delete(id);
      // メモや TODO・固定・分類・しまう、だけの変更では、アプリのフォルダにファイルを作らない
      persistManifest(updated, { create: manifest.FIELDS.some((f) => !['status', 'category'].includes(f) && f in body) });
      return json(res, 200, { app: await decorate(updated) });
    }
    if (method === 'DELETE') {
      if (runner.isRunning(id)) runner.stop(id);
      store.removeApp(id, { source: 'ui' });
      manifestStates.delete(id);
      return json(res, 200, { ok: true });
    }
  }

  if (resource === 'apps' && id && action) {
    const app = store.getApp(id);
    if (!app) return json(res, 404, { error: 'アプリが見つかりません' });

    // 時間のかかるものは裏で進め、様子は一覧（job）で知らせる
    if (['download', 'pull', 'launch'].includes(action) && method === 'POST') {
      if (jobs.isRunning(id)) return json(res, 409, { error: 'いま別の処理をしています。少し待ってください' });
      if (action === 'launch' && isSelf(app)) return json(res, 400, { error: 'いま使っているこのアプリです' });
      if (action === 'download') {
        if (folderExists(app)) return json(res, 400, { error: 'すでにダウンロード済みです' });
        jobs.run(id, 'download', 'ダウンロード中…', (job) => downloadApp(app, job));
      } else if (action === 'pull') {
        if (!git.isRepo(app.repoPath)) return json(res, 400, { error: 'この Mac にフォルダがありません' });
        jobs.run(id, 'pull', '最新にしています…', async () => {
          const login = await loginOf(app);
          const result = await gitops.pull(app.repoPath, { login });
          git.invalidate(app.repoPath);
          if (!result.ok) throw result.needLogin ? loginError('最新にするには GitHub へのログインが必要です', login || ownerOfApp(app)) : new Error(result.error);
          return `「${displayOf(app).name}」を最新にしました`;
        });
      } else {
        jobs.run(id, 'launch', '開いています…', (job) => openApp(app, job));
      }
      return json(res, 202, { ok: true, job: jobs.get(id) });
    }
    // 失敗の表示を閉じる
    if (action === 'dismiss' && method === 'POST') {
      if (!jobs.isRunning(id)) jobs.clear(id);
      return json(res, 200, { ok: true });
    }
    // GitHub にある別のブランチ（作業中の版）に切り替える
    if (action === 'switch' && method === 'POST') {
      const { newerBranch } = await git.info(app.repoPath, { force: true });
      if (!newerBranch) return json(res, 400, { error: '切り替えられる新しい版はありません' });
      const result = await gitops.switchBranch(app.repoPath, newerBranch.name);
      git.invalidate(app.repoPath);
      return result.ok ? json(res, 200, { ok: true, branch: newerBranch.name }) : json(res, 400, { error: result.error });
    }

    if (action === 'stop' && method === 'POST') {
      const result = runner.stop(id);
      if (!result.ok) return json(res, 400, { error: result.error });
      return json(res, 200, { ok: true });
    }
    if (action === 'logs' && method === 'GET') {
      return json(res, 200, { logs: runner.logs(id), runtime: runner.state(id) });
    }
    if (action === 'reveal' && method === 'POST') {
      if (!app.repoPath || !fs.existsSync(app.repoPath)) return json(res, 400, { error: 'フォルダが見つかりません' });
      return json(res, 200, { ok: openExternally(app.repoPath) });
    }
    if (action === 'history' && method === 'GET') {
      return json(res, 200, { history: history.list({ appId: id, limit: 100 }) });
    }

    // 「保存」ダイアログ用：変更されたファイルと、誰としてコミットされるか
    if (action === 'changes' && method === 'GET') {
      if (!git.isRepo(app.repoPath)) return json(res, 400, { error: 'git で管理されていないフォルダです' });
      const st = await gitops.status(app.repoPath);
      const info = await git.info(app.repoPath, { force: true });
      const account = store.accountFor(info.owner);
      return json(res, 200, {
        files: st.files,
        branch: st.branch,
        remote: info.remote,
        owner: info.owner,
        unpushed: info.unpushed,
        identity: account?.name && account?.email ? { name: account.name, email: account.email, from: 'account' } : { ...st.identity, from: 'git' },
      });
    }

    // 変更をコミットして GitHub に送る
    if (action === 'save' && method === 'POST') {
      if (!git.isRepo(app.repoPath)) return json(res, 400, { error: 'git で管理されていないフォルダです' });
      const { message, push = true } = await readBody(req);
      const info = await git.info(app.repoPath);
      const account = store.accountFor(info.owner);
      const result = await gitops.save(app.repoPath, {
        message: String(message || '').trim() || `kanri から保存（${new Date().toLocaleString('ja-JP')}）`,
        push: Boolean(push),
        identity: account,
        login: account?.login,
      });
      git.invalidate(app.repoPath);
      const log = result.steps.map((st) => `$ git ${st.step}\n${st.stdout}${st.stderr}`.trim()).join('\n\n');
      if (!result.ok) return json(res, 400, { error: result.error, log, needLogin: result.needLogin ? account?.login || info?.owner || '' : undefined });
      return json(res, 200, { ok: true, pushed: result.pushed, note: result.note || '', log, app: await decorate(app) });
    }

    if (action === 'claude' && method === 'POST') {
      if (!folderExists(app)) return json(res, 400, { error: 'フォルダが見つかりません' });
      const opened = openClaudeInTerminal(app.repoPath);
      return json(res, opened ? 200 : 400, opened ? { ok: true } : { error: 'この PC ではターミナルを自動で開けません', command: `cd "${app.repoPath}" && claude` });
    }
  }

  // URL を指定してダウンロードする（ほかの人のリポジトリなど、一覧に無いもの）
  if (resource === 'clone' && method === 'POST') {
    const body = await readBody(req);
    const parsed = gitops.parseGithubUrl(body.url);
    if (!parsed) return json(res, 400, { error: 'GitHub の URL を入れてください（例: https://github.com/アカウント/リポジトリ）' });
    const { root, error } = resolveRoot(body.root);
    if (error) return json(res, 400, { error });
    const folder = body.folder ? gitops.safeFolderName(body.folder) : '';
    if (body.folder && !folder) return json(res, 400, { error: 'フォルダ名に使えない文字が入っています' });
    const url = `https://github.com/${parsed.owner}/${parsed.repo}`;
    const existing = store.findByGithub(url);
    if (existing && folderExists(existing)) return json(res, 400, { error: `すでにダウンロード済みです: ${shortPath(existing.repoPath)}` });
    let dest;
    try {
      ({ dest } = await cloneRepo(parsed, { root, folder }));
    } catch (err) {
      return json(res, 400, { error: err.message, needLogin: err.needLogin });
    }
    const app = existing || store.addApp({ name: guessName(dest), github: url, status: 'developing' }, { source: 'clone' });
    return json(res, existing ? 200 : 201, { app: await decorate(attachFolder(app, dest)), linked: Boolean(existing) });
  }

  // 新しいアプリのフォルダを作り、git の管理と Claude Code 向けのひな形まで済ませる
  if (resource === 'create' && method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) return json(res, 400, { error: 'アプリ名を入れてください' });
    const { root, error } = resolveRoot(body.root);
    if (error) return json(res, 400, { error });
    const folder = gitops.safeFolderName(body.folder || name);
    if (!folder) return json(res, 400, { error: 'フォルダ名に使えない文字（/ \\ : * ? " < > | や先頭の . -）が入っています' });
    const dest = path.join(root, folder);
    if (fs.existsSync(dest)) return json(res, 400, { error: `同じ名前のフォルダがすでにあります: ${dest}` });

    await gitops.init(dest);
    const files = templates.files({ name, description: String(body.description || '').trim(), kind: body.kind });
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dest, file), content, 'utf8');
    const account = store.accountFor(body.account);
    if (account) await gitops.setIdentity(dest, account);

    const app = store.addApp({
      name,
      description: String(body.description || '').trim(),
      category: String(body.category || '').trim(),
      repoPath: dest,
      startCommand: guessStartCommand(dest),
      url: guessUrl(dest),
      status: 'idea',
      fixed: ['name', 'description'],
    }, { source: 'create' });
    persistManifest(app, { create: true });
    if (body.openClaude) openClaudeInTerminal(dest);
    return json(res, 201, { app: await decorate(app) });
  }

  if (resource === 'settings') {
    if (method === 'GET') return json(res, 200, { settings: store.getSettings() });
    if (method === 'PUT' || method === 'PATCH') {
      const body = await readBody(req);
      if (body.downloadDir) {
        if (!path.isAbsolute(body.downloadDir)) return json(res, 400, { error: 'フォルダの場所を「~/Documents/GitHub」のように入れてください' });
        try { fs.mkdirSync(body.downloadDir, { recursive: true }); } catch (err) {
          return json(res, 400, { error: `そのフォルダは使えませんでした（${err.code || err.message}）` });
        }
      }
      const settings = store.updateSettings(body);
      // 監視フォルダを追加した直後は、次の定期スキャン（最大5分後）を待たせない。
      if (body.scanRoots) await autoScanOnce();
      // アカウントを追加した・自動登録を入れたときは、すぐ GitHub を見にいく（画面は待たせない）
      if (body.accounts || body.githubAutoSync === true) {
        githubSyncOnce().catch((err) => console.error('[kanri] GitHub との同期に失敗しました:', err.message));
      }
      return json(res, 200, { settings });
    }
  }

  if (resource === 'github' && !id && method === 'GET') {
    return json(res, 200, publicGithubState());
  }
  if (resource === 'github' && id === 'sync' && method === 'POST') {
    git.invalidateAll(); // この Mac での変更も見直す
    await githubSyncOnce({ force: true });
    return json(res, 200, publicGithubState());
  }

  return json(res, 404, { error: `未対応のエンドポイントです: ${method} ${url.pathname}` });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  try {
    const reason = rejectReason(req);
    if (reason) {
      json(res, 403, { error: reason });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  const address = `http://localhost:${PORT}`;
  console.log(`kanri を起動しました → ${address}`);
  if (process.env.KANRI_NO_OPEN !== '1') openExternally(address);
});

// 設定した監視フォルダを定期的に見にいき、新しい git リポジトリを
// 「構想」ステータスで自動登録する。毎回手動で登録する手間をなくすための仕組み。
const AUTO_SCAN_INTERVAL_MS = 5 * 60 * 1000;

// 見つけたフォルダを一覧に足す。新しい行が増えたら true。
async function registerFolder(found, known) {
  const resolved = path.resolve(found.repoPath);
  if (known.has(resolved) || store.isIgnored(resolved)) return false; // 外したものは復活させない
  if (cloning.has(resolved)) return false; // ダウンロードの途中。終わったときに自分で行につながる
  known.add(resolved); // 同じスキャン内で二重登録しない

  const info = await git.info(found.repoPath, { force: true });
  // kanri.json があるのは以前 kanri で管理していたアプリ。その設定のまま「確認済み」で戻す。
  const restored = manifest.read(found.repoPath).state === 'ok';
  const input = withManifest({
    name: found.name,
    repoPath: found.repoPath,
    startCommand: found.startCommand,
    url: found.url || '',
    status: 'idea',
    autoDetected: !restored,
    github: info.githubUrl || '',
    preferManifest: true,
  });
  // GitHub との同期で先に登録されていたら、その行にフォルダをつなぐ
  const existing = input.github && store.findByGithub(input.github);
  if (existing && !folderExists(existing)) {
    attachFolder(existing, found.repoPath);
    return false;
  }
  store.addApp(input, { source: restored ? 'kanri.json' : 'auto-scan' });
  return true;
}

async function autoScanOnce() {
  const { scanRoots } = store.getSettings();
  if (!scanRoots?.length) return;

  const known = new Set(store.listApps().filter((a) => a.repoPath).map((a) => path.resolve(a.repoPath)));
  let addedCount = 0;
  for (const root of scanRoots) {
    if (!fs.existsSync(root)) continue;
    for (const found of scan(root)) {
      if (await registerFolder(found, known)) addedCount++;
    }
  }
  if (addedCount > 0) console.log(`[kanri] 監視フォルダから ${addedCount} 件を自動検出して登録しました`);
}

// ---------- GitHub との同期 ----------
// 設定に登録した GitHub アカウントのリポジトリを読み、台帳に無いものを登録する（この Mac に無くても）。
// GitHub には書き込まない。フォークは自分のアプリではないことが多いので載せない。
const GITHUB_SYNC_INTERVAL_MS = 30 * 60 * 1000;
// lastRunAt: 最後に試した時刻（次に見にいく間隔に使う）。lastOkAt: 全アカウントを読めた最後の時刻（画面に出す）
const githubState = { running: null, lastRunAt: null, lastOkAt: null, accounts: {} }; // accounts: login -> 結果

const isLocalUrl = (url) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(url);

// 台帳のアプリを「owner/repo」で引けるようにする。github 欄が空でも、フォルダの git の設定から分かる。
async function appsByGithubKey() {
  const map = new Map();
  for (const app of store.listApps()) {
    let key = store.githubKey(app.github);
    if (!key && app.repoPath) key = store.githubKey((await git.info(app.repoPath)).githubUrl);
    if (key && !map.has(key)) map.set(key, app);
  }
  return map;
}

function newAppFromGithub(repo, data) {
  const fromFile = data ? manifest.fromManifest(data, '') : {};
  // フォルダの中のファイル（index.html など）や localhost は、この Mac に取り込むまで開けない
  const fileUrl = typeof data?.url === 'string' ? data.url : '';
  const url = /^https?:\/\//i.test(fileUrl) && !isLocalUrl(fileUrl) ? fileUrl : '';
  return {
    ...fromFile,
    name: fromFile.name || repo.name,
    description: fromFile.description || '',
    about: { github: repo.description },
    url,
    repoPath: '',
    github: repo.htmlUrl,
    pagesUrl: repo.pagesUrl || '',
    visibility: repo.private ? 'private' : 'public',
    githubPushedAt: repo.pushedAt,
    status: repo.archived ? 'archived' : fromFile.status || 'idea',
    autoDetected: !data,
  };
}

async function syncAccount(login, known) {
  const { repos, withPrivate, expired, token } = await github.listRepos(login);
  const own = repos.filter((r) => !r.fork);
  const fresh = [];
  for (const repo of own) {
    const existing = known.get(repo.key);
    if (existing) {
      // 公開範囲・最終更新など、GitHub 側で変わる情報だけ合わせる（入力した内容は変えない）
      const patch = {};
      const visibility = repo.private ? 'private' : 'public';
      if (existing.visibility !== visibility) patch.visibility = visibility;
      if (existing.githubPushedAt !== repo.pushedAt) patch.githubPushedAt = repo.pushedAt;
      if (!existing.github) patch.github = repo.htmlUrl;
      // 前の版が説明として写していたものは消して、GitHub 側の変更に追従させる
      if (!existing.repoPath && existing.description && existing.description === (existing.about.github || repo.description) && !existing.fixed.includes('description')) patch.description = '';
      if (existing.about.github !== repo.description) patch.about = { ...existing.about, github: repo.description };
      if ((existing.pagesUrl || '') !== (repo.pagesUrl || '')) patch.pagesUrl = repo.pagesUrl || '';
      if (Object.keys(patch).length) store.updateApp(existing.id, patch, { source: 'github' });
      continue;
    }
    if (store.isRepoIgnored(repo.key)) continue; // 一覧から外したものは復活させない
    fresh.push(repo);
  }
  // kanri.json の有無を見るのは1件ずつの通信になるので、いくつか並べて進める
  const manifests = new Map();
  await inParallel(fresh, 6, async (repo) => { manifests.set(repo.key, await github.readManifest(repo, token)); });
  for (const repo of fresh) {
    known.set(repo.key, store.addApp(newAppFromGithub(repo, manifests.get(repo.key)), { source: 'github' }));
  }
  await readAbouts(own, known, token);
  // kanri 自身は、いま動いているフォルダにつないでおく
  const selfKey = store.githubKey((await git.info(KANRI_ROOT)).githubUrl);
  const self = selfKey && store.listApps().find((a) => store.githubKey(a.github) === selfKey);
  if (self && !folderExists(self)) store.updateApp(self.id, { repoPath: KANRI_ROOT }, { source: 'system' });
  // GitHub から消えた（名前が変わった）もので、この Mac にも無く、書き込みもしていない行は片づける
  const alive = new Set(repos.map((r) => r.key));
  for (const app of store.listApps().filter((a) => !a.repoPath && a.github)) {
    const key = store.githubKey(app.github);
    if (!key.startsWith(`${login.toLowerCase()}/`) || alive.has(key) || app.notes || app.todos.length) continue;
    if (withPrivate || app.visibility === 'public') store.removeApp(app.id, { source: 'github', ignore: false });
  }
  return { count: own.length, withPrivate, expired, added: fresh.length };
}

// この Mac に無いものの名前と説明を、README などから読む。前に読んだときから更新されていなければ飛ばす。
async function readAbouts(repos, known, token) {
  const targets = repos.map((repo) => ({ repo, app: store.getApp(known.get(repo.key)?.id), readFor: `1:${repo.pushedAt}:${token ? 'login' : 'public'}` }))
    .filter(({ app, readFor }) => app && !folderExists(app) && app.about.readFor !== readFor);
  await inParallel(targets, 6, async ({ repo, app, readFor }) => {
    try {
      const found = await github.readAbout(repo, token);
      const now = store.getApp(app.id); // 読んでいる間に外された・書き換えられたときのため
      // 更新された直後は、少し前の内容が返ってくることがある（GitHub 側で5分ほど残る）。次の確認でもう一度読む。
      const settled = Date.now() - Date.parse(repo.pushedAt) > 6 * 60 * 1000;
      if (now) store.updateApp(app.id, { about: { ...now.about, ...found, readFor: settled ? readFor : '' } }, { source: 'github' });
    } catch (err) {
      console.error(`[kanri] ${repo.name} の説明を読めませんでした: ${err.message}`); // 次の確認でもう一度試す
    }
  });
}

async function inParallel(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

// この Mac にあるものについて、GitHub に新しい内容が無いか見ておく（ファイルは変えない）。
// 前に見たときから GitHub 側が動いていないものは飛ばす。
const fetchedAt = new Map(); // appId -> そのときの githubPushedAt
async function checkForUpdates() {
  const targets = store.listApps().filter((a) => a.githubPushedAt && fetchedAt.get(a.id) !== a.githubPushedAt
    && git.isRepo(a.repoPath) && !jobs.isRunning(a.id));
  await inParallel(targets, 4, async (app) => {
    const result = await gitops.fetch(app.repoPath, { login: await loginOf(app) });
    if (result.ok) fetchedAt.set(app.id, app.githubPushedAt);
    git.invalidate(app.repoPath);
  });
}

function addAccount(user, { savedToken = false } = {}) {
  const accounts = store.getSettings().accounts || [];
  const old = store.accountFor(user.login);
  store.updateSettings({
    accounts: [...accounts.filter((a) => a !== old), {
      login: user.login, name: old?.name || user.name, email: old?.email || user.email, savedToken: savedToken || old?.savedToken,
    }],
  });
}

// ---------- kanri 自身の更新 ----------
let selfUpdate = { available: 0, checkedAt: null };
async function checkSelfUpdate() {
  if (process.env.KANRI_NO_UPDATE_CHECK === '1' || !fs.existsSync(path.join(KANRI_ROOT, '.git'))) return;
  const fetched = await gitops.fetch(KANRI_ROOT);
  if (!fetched.ok) return;
  const source = await gitops.updateSource(KANRI_ROOT);
  const count = await gitops.run(['rev-list', '--count', `HEAD..${source}`], { cwd: KANRI_ROOT });
  const available = count.ok ? Number(count.stdout) || 0 : 0;
  // 中身が同じなら、更新の受け取り先だけを main に移しておく（ファイルは変わらない）
  if (!available && source === 'origin/main') await gitops.updateFromMain(KANRI_ROOT);
  selfUpdate = { available, checkedAt: new Date().toISOString() };
}

async function versionInfo() {
  const [running, onDisk] = await Promise.all([runningVersion, codeVersion()]);
  return { running, onDisk, restartNeeded: running !== onDisk, updateAvailable: selfUpdate.available > 0 };
}

// まだアカウントを入れていないとき、この kanri 自体を置いているアカウントを候補として出す
let suggestedLogin = '';
git.info(KANRI_ROOT).then((info) => { suggestedLogin = info.owner || ''; }).catch(() => {});

function githubSyncOnce({ force = false } = {}) {
  // アカウントを足した直後など、いまの確認に含まれないものがあるときは、終わってからもう一度見る
  if (githubState.running) return force ? githubState.running.then(() => githubSyncOnce({ force })) : githubState.running;
  const { accounts, githubAutoSync } = store.getSettings();
  if (!accounts?.length || (!force && githubAutoSync === false)) return Promise.resolve(githubState);
  githubState.running = (async () => {
    const known = await appsByGithubKey();
    let total = 0;
    let failed = false;
    for (const { login } of accounts) {
      try {
        const result = await syncAccount(login, known);
        githubState.accounts[login] = { at: new Date().toISOString(), ...result, error: null };
        total += result.added;
      } catch (err) {
        failed = true;
        githubState.accounts[login] = { at: new Date().toISOString(), error: err.message };
        console.error(`[kanri] GitHub（@${login}）を読めませんでした:`, err.message);
      }
    }
    await checkForUpdates();
    githubState.lastRunAt = new Date().toISOString();
    if (!failed) githubState.lastOkAt = githubState.lastRunAt;
    if (total > 0) console.log(`[kanri] GitHub から ${total} 件を登録しました`);
    return githubState;
  })().finally(() => { githubState.running = null; });
  return githubState.running;
}

const publicGithubState = () => ({
  running: Boolean(githubState.running),
  lastRunAt: githubState.lastRunAt,
  lastOkAt: githubState.lastOkAt,
  accounts: githubState.accounts,
  suggestedLogin,
});

// 先にこの Mac のフォルダを登録してから GitHub を見る（同じアプリが「この Mac に無い」で入らないように）
async function backgroundRefresh() {
  await autoScanOnce().catch((err) => console.error('[kanri] 自動スキャンに失敗しました:', err.message));
  if (!githubState.lastRunAt || Date.now() - Date.parse(githubState.lastRunAt) >= GITHUB_SYNC_INTERVAL_MS - 1000) {
    await Promise.all([
      githubSyncOnce().catch((err) => console.error('[kanri] GitHub との同期に失敗しました:', err.message)),
      checkSelfUpdate().catch(() => {}),
    ]);
  }
}

backgroundRefresh();
setInterval(backgroundRefresh, AUTO_SCAN_INTERVAL_MS).unref();

let shuttingDown = false;
async function shutdown({ restart = false } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[kanri] 起動中のアプリを停止して終了します');
  server.close();
  runner.stopAll();
  const { stopped, remaining } = await runner.waitForAllStopped();
  if (!stopped) console.error(`[kanri] ${remaining}件のプロセスを停止できませんでした`);
  if (restart) {
    // 同じ場所・同じ設定で新しい版を立ち上げ直す（画面は開いたまま、つながり直すのを待っている）
    server.closeAllConnections();
    spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, KANRI_NO_OPEN: '1' },
    }).unref();
  }
  process.exit(stopped ? 0 : 1);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown());
}
