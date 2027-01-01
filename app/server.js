'use strict';
// kanri - Claude Code で作ったアプリを管理するローカルダッシュボード
// 依存パッケージなし。127.0.0.1 のみで待ち受ける。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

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
const { scan, guessStartCommand, guessUrl, guessName, guessDescription } = require('./lib/scan');

const PORT = Number(process.env.PORT) || 7788;
const HOST = '127.0.0.1'; // 外部からは接続できない
const PUBLIC_DIR = path.join(__dirname, 'public');

// いま動いている版と、フォルダにある版。「更新したのに開き直していない」ことに気づけるようにする。
async function codeVersion() {
  const root = path.join(__dirname, '..');
  if (fs.existsSync(path.join(root, '.git'))) {
    const log = await gitops.run(['log', '-1', '--format=%h（%cs）'], { cwd: root, timeout: 5000 });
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
  for (const key of ['repoPath', 'root']) {
    if (typeof body[key] === 'string') body[key] = expandPath(body[key]);
  }
  if (Array.isArray(body.scanRoots)) body.scanRoots = body.scanRoots.map(expandPath);
  if (Array.isArray(body.items)) {
    for (const item of body.items) {
      if (item && typeof item.repoPath === 'string') item.repoPath = expandPath(item.repoPath);
    }
  }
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
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  } catch {
    return false;
  }
}

const appUrl = (app) => app.url || (app.port ? `http://localhost:${app.port}` : '');

// ---------- kanri.json（アプリのフォルダ側の設定）との同期 ----------
const manifestStates = new Map(); // appId -> { state, error, writeError }

const folderExists = (app) => Boolean(app.repoPath) && fs.existsSync(app.repoPath);

// 台帳の内容を kanri.json に書き出す。フォルダが無い・書けないときは要対応に出す。
function persistManifest(app) {
  if (!app || !folderExists(app)) return;
  const current = manifestStates.get(app.id) || {};
  if (current.state === 'broken') return; // 壊れたファイルは勝手に上書きしない（直してもらう）
  try {
    if (manifest.write(app.repoPath, app)) git.invalidate(app.repoPath);
    manifestStates.set(app.id, { state: 'ok' });
  } catch (err) {
    manifestStates.set(app.id, { ...current, writeError: err.message });
  }
}

// kanri.json が台帳と違っていたら（GitHub から取り込んだ、手で直した等）kanri.json を正として取り込む。
// 無ければ台帳から作る。どちらの場合も最後は台帳と kanri.json が一致した状態になる。
function syncManifest(app) {
  if (!folderExists(app)) return app;
  const read = manifest.read(app.repoPath);
  if (read.state === 'broken') {
    manifestStates.set(app.id, { state: 'broken', error: read.error });
    return app;
  }
  manifestStates.set(app.id, { state: read.state });
  let current = app;
  if (read.state === 'ok' && !manifest.sameAs(read.data, app, store.normalizeApp)) {
    current = store.updateApp(app.id, manifest.fromManifest(read.data, app.repoPath), { source: 'kanri.json' });
  }
  persistManifest(current);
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

// GitHub との同期で「この Mac に無い」状態で登録されていたアプリ（またはフォルダが見つからなくなったアプリ）に、
// 見つかったフォルダをつなぐ。同じアプリが2行にならないようにするため。つないだら更新後のアプリ、なければ null。
// overwrite: 画面から登録したときは入力内容を優先、自動検出などでは空の項目だけ埋める。
function linkToExisting(input, { source, overwrite = false }) {
  if (!input.github || !input.repoPath) return null;
  const existing = store.findByGithub(input.github);
  if (!existing || folderExists(existing)) return null;
  const patch = { repoPath: input.repoPath };
  for (const [key, value] of Object.entries(input)) {
    if (key === 'repoPath' || value == null || value === '') continue;
    const current = existing[key];
    const empty = current == null || current === '' || (Array.isArray(current) && current.length === 0);
    if (overwrite || empty) patch[key] = value;
  }
  // 自動でつないだだけでは「確認済み」を取り消さない
  if (!overwrite) delete patch.autoDetected;
  manifestStates.delete(existing.id);
  const updated = store.updateApp(existing.id, patch, { source });
  git.invalidate(updated.repoPath);
  return syncManifest(updated); // フォルダの kanri.json があればそちらを正とする
}

// 「開くURL」欄に index.html のようなファイル名や localhost:3000 だけを書いても開けるように直す
function normalizeUrlInput(body, repoPath) {
  const url = typeof body.url === 'string' ? body.url.trim() : null;
  if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return body;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)) return { ...body, url: `http://${url}` };
  if (repoPath) return { ...body, url: manifest.fromPortableUrl(url, repoPath) };
  return body;
}

async function decorate(app) {
  const gitInfo = await git.info(app.repoPath);
  const runtime = runner.state(app.id);
  const manifestState = manifestStates.get(app.id) || {};
  const account = store.accountFor(gitInfo.owner);
  return {
    ...app,
    runtime,
    git: gitInfo,
    effectiveUrl: appUrl(app),
    manifest: manifestState.state || 'unknown',
    issues: issues.detect(app, {
      git: gitInfo, runtime, manifest: manifestState, account,
      accountCount: (store.getSettings().accounts || []).length,
    }),
  };
}

// アプリのリポジトリの持ち主に対応するアカウント設定（無ければ null）
async function accountOfApp(app) {
  return store.accountFor((await git.info(app.repoPath)).owner);
}

// 新しく作る・取り込むときの置き場所は、監視フォルダのどれかに限る（どこにでも書けないように）
function resolveRoot(root) {
  const roots = store.getSettings().scanRoots || [];
  const target = root || roots[0];
  if (!target) return { error: '先に「設定」で監視フォルダを登録してください（作ったアプリの置き場所になります）' };
  if (!roots.some((r) => path.resolve(r) === path.resolve(target))) return { error: '置き場所は監視フォルダから選んでください' };
  if (!fs.existsSync(target)) return { error: `監視フォルダが見つかりません: ${target}` };
  return { root: target };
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
    const [running, onDisk] = await Promise.all([runningVersion, codeVersion()]);
    return json(res, 200, { running, onDisk, restartNeeded: running !== onDisk });
  }

  if (resource === 'shutdown' && method === 'POST') {
    json(res, 200, { ok: true });
    console.log('[kanri] 画面から終了が指示されました');
    setTimeout(shutdown, 100);
    return;
  }

  if (resource === 'apps' && !id) {
    if (method === 'GET') {
      return json(res, 200, { apps: await listDecorated() });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const input = withManifest(normalizeUrlInput(body, body.repoPath));
      const linked = linkToExisting(input, { source: 'ui', overwrite: true });
      if (linked) return json(res, 200, { app: await decorate(linked), linked: true });
      const app = store.addApp(input, { source: 'ui' });
      persistManifest(app);
      return json(res, 201, { app: await decorate(app) });
    }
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
      const updated = store.updateApp(id, normalizeUrlInput(body, body.repoPath ?? app.repoPath), { source: 'ui' });
      git.invalidate(updated.repoPath);
      // フォルダを付け替えた場合は新しいフォルダ側の状態から判定し直す
      if (updated.repoPath !== app.repoPath) manifestStates.delete(id);
      persistManifest(updated);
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

    if (action === 'start' && method === 'POST') {
      const result = runner.start(app);
      if (!result.ok) return json(res, 400, { error: result.error });
      store.updateApp(id, { lastStartedAt: new Date().toISOString() }, { source: 'system' });
      return json(res, 200, { ok: true, runtime: runner.state(id) });
    }
    if (action === 'stop' && method === 'POST') {
      const result = runner.stop(id);
      if (!result.ok) return json(res, 400, { error: result.error });
      return json(res, 200, { ok: true });
    }
    if (action === 'logs' && method === 'GET') {
      return json(res, 200, { logs: runner.logs(id), runtime: runner.state(id) });
    }
    if (action === 'open' && method === 'POST') {
      const target = appUrl(app);
      if (!target) return json(res, 400, { error: 'URL もポートも未設定です' });
      return json(res, 200, { ok: openExternally(target), url: target });
    }
    if (action === 'reveal' && method === 'POST') {
      if (!app.repoPath || !fs.existsSync(app.repoPath)) return json(res, 400, { error: 'フォルダが見つかりません' });
      return json(res, 200, { ok: openExternally(app.repoPath) });
    }
    if (action === 'refresh' && method === 'POST') {
      git.invalidate(app.repoPath);
      return json(res, 200, { app: await decorate(app) });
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
      const account = await accountOfApp(app);
      const result = await gitops.save(app.repoPath, {
        message: String(message || '').trim() || `kanri から保存（${new Date().toLocaleString('ja-JP')}）`,
        push: Boolean(push),
        identity: account,
      });
      git.invalidate(app.repoPath);
      const log = result.steps.map((st) => `$ git ${st.step}\n${st.stdout}${st.stderr}`.trim()).join('\n\n');
      if (!result.ok) return json(res, 400, { error: result.error, log });
      return json(res, 200, { ok: true, pushed: result.pushed, note: result.note || '', log, app: await decorate(app) });
    }

    // このリポジトリでコミットする人を、アカウント設定に合わせる
    if (action === 'fix-identity' && method === 'POST') {
      const account = await accountOfApp(app);
      if (!account?.email) return json(res, 400, { error: 'このリポジトリの持ち主のアカウントが設定にありません' });
      await gitops.setIdentity(app.repoPath, account);
      git.invalidate(app.repoPath);
      return json(res, 200, { ok: true, app: await decorate(app) });
    }

    // GitHub の URL にログイン名を入れ、どのアカウントで送るかを決める
    if (action === 'fix-remote' && method === 'POST') {
      const info = await git.info(app.repoPath, { force: true });
      const account = store.accountFor(info.owner);
      const parsed = gitops.parseGithubUrl(info.remote);
      if (!account || !parsed) return json(res, 400, { error: 'GitHub の URL かアカウント設定が見つかりません' });
      const result = await gitops.run(['remote', 'set-url', 'origin', gitops.cloneUrlFor(parsed, account.login)], { cwd: app.repoPath });
      if (!result.ok) return json(res, 400, { error: result.stderr || '変更できませんでした' });
      git.invalidate(app.repoPath);
      return json(res, 200, { ok: true, app: await decorate(app) });
    }

    if (action === 'claude' && method === 'POST') {
      if (!folderExists(app)) return json(res, 400, { error: 'フォルダが見つかりません' });
      const opened = openClaudeInTerminal(app.repoPath);
      return json(res, opened ? 200 : 400, opened ? { ok: true } : { error: 'この PC ではターミナルを自動で開けません', command: `cd "${app.repoPath}" && claude` });
    }
  }

  if (resource === 'scan' && method === 'POST') {
    const { root } = await readBody(req);
    if (!root) return json(res, 400, { error: 'フォルダを指定してください' });
    if (!fs.existsSync(root)) return json(res, 400, { error: `フォルダが見つかりません: ${root}` });
    const known = new Set(store.listApps().filter((a) => a.repoPath).map((a) => path.resolve(a.repoPath)));
    const found = scan(root).map((f) => ({ ...f, registered: known.has(path.resolve(f.repoPath)) }));
    return json(res, 200, { found });
  }

  // 登録フォームでフォルダのパスから名前・起動コマンドなどを推測する（手入力を減らすため）。
  if (resource === 'probe' && method === 'POST') {
    const { repoPath } = await readBody(req);
    if (!repoPath) return json(res, 400, { error: 'フォルダを指定してください' });
    if (!fs.existsSync(repoPath)) return json(res, 400, { error: `フォルダが見つかりません: ${repoPath}` });
    const info = await git.info(repoPath, { force: true });
    // kanri.json があれば推測よりそちらを優先する
    return json(res, 200, withManifest({
      repoPath,
      preferManifest: true,
      name: guessName(repoPath),
      description: guessDescription(repoPath),
      startCommand: guessStartCommand(repoPath),
      url: guessUrl(repoPath),
      github: info.githubUrl || '',
    }));
  }

  // GitHub から取り込む（clone して台帳に登録）。別アカウントのリポジトリにも対応する。
  if (resource === 'clone' && method === 'POST') {
    const body = await readBody(req);
    const parsed = gitops.parseGithubUrl(body.url);
    if (!parsed) return json(res, 400, { error: 'GitHub の URL を入れてください（例: https://github.com/アカウント/リポジトリ）' });
    const { root, error } = resolveRoot(body.root);
    if (error) return json(res, 400, { error });
    const folder = gitops.safeFolderName(body.folder || parsed.repo);
    if (!folder) return json(res, 400, { error: 'フォルダ名に使えない文字が入っています' });
    const dest = path.join(root, folder);
    if (fs.existsSync(dest)) return json(res, 400, { error: `同じ名前のフォルダがすでにあります: ${dest}` });

    const account = store.accountFor(parsed.owner);
    const result = await gitops.clone(gitops.cloneUrlFor(parsed, account?.login), dest);
    if (!result.ok) {
      return json(res, 400, {
        error: `取り込めませんでした。\n${gitops.explainFailure(result.stderr, { login: account?.login || parsed.owner }) || result.stderr.trim()}`,
        log: result.stderr,
      });
    }
    if (account) await gitops.setIdentity(dest, account);

    const info = await git.info(dest, { force: true });
    const input = withManifest({
      name: guessName(dest),
      description: guessDescription(dest),
      repoPath: dest,
      startCommand: guessStartCommand(dest),
      url: guessUrl(dest),
      github: info.githubUrl || '',
      status: 'developing',
      preferManifest: true,
    });
    // GitHub との同期で登録済みのアプリなら、その行にフォルダをつなぐ
    const linked = linkToExisting({ ...input, url: guessUrl(dest) || input.url }, { source: 'clone' });
    if (linked) return json(res, 200, { app: await decorate(linked), linked: true });
    const app = store.addApp(input, { source: 'clone' });
    persistManifest(app);
    return json(res, 201, { app: await decorate(app) });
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
    }, { source: 'create' });
    persistManifest(app);
    if (body.openClaude) openClaudeInTerminal(dest);
    return json(res, 201, { app: await decorate(app) });
  }

  if (resource === 'import' && method === 'POST') {
    const { items } = await readBody(req);
    const known = new Set(store.listApps().filter((a) => a.repoPath).map((a) => path.resolve(a.repoPath)));
    const added = [];
    for (const item of items || []) {
      if (!item?.repoPath || known.has(path.resolve(item.repoPath))) continue;
      const info = await git.info(item.repoPath, { force: true });
      const input = withManifest({
        ...item, github: info.githubUrl || '', status: 'developing', preferManifest: true,
      });
      let app = linkToExisting(input, { source: 'scan' });
      if (!app) {
        app = store.addApp(input, { source: 'scan' });
        persistManifest(app);
      }
      added.push(app);
      known.add(path.resolve(item.repoPath));
    }
    return json(res, 200, { added: await Promise.all(added.map(decorate)) });
  }

  if (resource === 'settings') {
    if (method === 'GET') return json(res, 200, { settings: store.getSettings() });
    if (method === 'PUT' || method === 'PATCH') {
      const body = await readBody(req);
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

async function autoScanOnce() {
  const { scanRoots } = store.getSettings();
  if (!scanRoots?.length) return;

  const known = new Set(store.listApps().filter((a) => a.repoPath).map((a) => path.resolve(a.repoPath)));
  let addedCount = 0;
  for (const root of scanRoots) {
    if (!fs.existsSync(root)) continue;
    for (const found of scan(root)) {
      const resolved = path.resolve(found.repoPath);
      if (known.has(resolved) || store.isIgnored(resolved)) continue; // 削除したものは復活させない
      known.add(resolved); // 同じスキャン内で二重登録しない

      const info = await git.info(found.repoPath, { force: true });
      // kanri.json があるのは以前 kanri で管理していたアプリ。その設定のまま「確認済み」で戻す。
      const restored = manifest.read(found.repoPath).state === 'ok';
      const input = withManifest({
        name: found.name,
        description: found.description || '',
        repoPath: found.repoPath,
        startCommand: found.startCommand,
        url: found.url || '',
        status: 'idea',
        autoDetected: !restored,
        github: info.githubUrl || '',
        preferManifest: true,
      });
      // GitHub との同期で先に登録されていたら、その行にフォルダをつなぐ
      if (linkToExisting(input, { source: 'auto-scan' })) continue;
      const app = store.addApp(input, { source: restored ? 'kanri.json' : 'auto-scan' });
      persistManifest(app);
      addedCount++;
    }
  }
  if (addedCount > 0) console.log(`[kanri] 監視フォルダから ${addedCount} 件を自動検出して登録しました`);
}

// ---------- GitHub との同期 ----------
// 設定に登録した GitHub アカウントのリポジトリを読み、台帳に無いものを登録する（この Mac に無くても）。
// GitHub には書き込まない。フォークは自分のアプリではないことが多いので載せない。
const GITHUB_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const githubState = { running: null, lastRunAt: null, accounts: {} }; // login -> 結果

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
  const url = repo.pagesUrl || (/^https?:\/\//i.test(fileUrl) && !isLocalUrl(fileUrl) ? fileUrl : '');
  return {
    ...fromFile,
    name: fromFile.name || repo.name,
    description: fromFile.description || repo.description,
    url,
    repoPath: '',
    github: repo.htmlUrl,
    visibility: repo.private ? 'private' : 'public',
    githubPushedAt: repo.pushedAt,
    status: repo.archived ? 'archived' : fromFile.status || 'idea',
    autoDetected: !data,
  };
}

async function syncAccount(login, known) {
  const { repos, withPrivate, token } = await github.listRepos(login);
  const own = repos.filter((r) => !r.fork);
  let added = 0;
  for (const repo of own) {
    const existing = known.get(repo.key);
    if (existing) {
      // 公開範囲・最終更新など、GitHub 側で変わる情報だけ合わせる（入力した内容は変えない）
      const patch = {};
      const visibility = repo.private ? 'private' : 'public';
      if (existing.visibility !== visibility) patch.visibility = visibility;
      if (existing.githubPushedAt !== repo.pushedAt) patch.githubPushedAt = repo.pushedAt;
      if (!existing.github) patch.github = repo.htmlUrl;
      if (!existing.description && repo.description) patch.description = repo.description;
      if (!existing.repoPath && !existing.url && repo.pagesUrl) patch.url = repo.pagesUrl;
      if (Object.keys(patch).length) store.updateApp(existing.id, patch, { source: 'github' });
      continue;
    }
    if (store.isRepoIgnored(repo.key)) continue; // 台帳から削除したものは復活させない
    const app = store.addApp(newAppFromGithub(repo, await github.readManifest(repo, token)), { source: 'github' });
    known.set(repo.key, app);
    added++;
  }
  return { count: own.length, withPrivate, added };
}

function githubSyncOnce({ force = false } = {}) {
  if (githubState.running) return githubState.running;
  const { accounts, githubAutoSync } = store.getSettings();
  if (!accounts?.length || (!force && githubAutoSync === false)) return Promise.resolve(githubState);
  githubState.running = (async () => {
    const known = await appsByGithubKey();
    let total = 0;
    for (const { login } of accounts) {
      try {
        const result = await syncAccount(login, known);
        githubState.accounts[login] = { at: new Date().toISOString(), ...result, error: null };
        total += result.added;
      } catch (err) {
        githubState.accounts[login] = { at: new Date().toISOString(), error: err.message };
        console.error(`[kanri] GitHub（@${login}）を読めませんでした:`, err.message);
      }
    }
    githubState.lastRunAt = new Date().toISOString();
    if (total > 0) console.log(`[kanri] GitHub から ${total} 件を登録しました`);
    return githubState;
  })().finally(() => { githubState.running = null; });
  return githubState.running;
}

const publicGithubState = () => ({
  running: Boolean(githubState.running),
  lastRunAt: githubState.lastRunAt,
  accounts: githubState.accounts,
});

// 先にこの Mac のフォルダを登録してから GitHub を見る（同じアプリが「この Mac に無い」で入らないように）
async function backgroundRefresh() {
  await autoScanOnce().catch((err) => console.error('[kanri] 自動スキャンに失敗しました:', err.message));
  if (!githubState.lastRunAt || Date.now() - Date.parse(githubState.lastRunAt) >= GITHUB_SYNC_INTERVAL_MS - 1000) {
    await githubSyncOnce().catch((err) => console.error('[kanri] GitHub との同期に失敗しました:', err.message));
  }
}

backgroundRefresh();
setInterval(backgroundRefresh, AUTO_SCAN_INTERVAL_MS).unref();

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[kanri] 起動中のアプリを停止して終了します');
  server.close();
  runner.stopAll();
  const { stopped, remaining } = await runner.waitForAllStopped();
  if (!stopped) console.error(`[kanri] ${remaining}件のプロセスを停止できませんでした`);
  process.exit(stopped ? 0 : 1);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, shutdown);
}
