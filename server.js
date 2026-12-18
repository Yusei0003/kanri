'use strict';
// kanri - Claude Code で作ったアプリを管理するローカルダッシュボード
// 依存パッケージなし。127.0.0.1 のみで待ち受ける。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const store = require('./lib/store');
const runner = require('./lib/runner');
const git = require('./lib/git');
const manifest = require('./lib/manifest');
const issues = require('./lib/issues');
const history = require('./lib/history');
const { exportCsv } = require('./lib/csv');
const { scan, guessStartCommand, guessUrl, guessName, guessDescription } = require('./lib/scan');

const PORT = Number(process.env.PORT) || 7788;
const HOST = '127.0.0.1'; // 外部からは接続できない
const PUBLIC_DIR = path.join(__dirname, 'public');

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
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON を解釈できません')); }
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
  return {
    ...app,
    runtime,
    git: gitInfo,
    effectiveUrl: appUrl(app),
    manifest: manifestState.state || 'unknown',
    issues: issues.detect(app, { git: gitInfo, runtime, manifest: manifestState }),
  };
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
    return json(res, 200, { ok: true, app: 'kanri', pid: process.pid, port: PORT });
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
      const app = store.addApp(withManifest(normalizeUrlInput(body, body.repoPath)), { source: 'ui' });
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
  }

  if (resource === 'scan' && method === 'POST') {
    const { root } = await readBody(req);
    if (!root) return json(res, 400, { error: 'フォルダを指定してください' });
    if (!fs.existsSync(root)) return json(res, 400, { error: `フォルダが見つかりません: ${root}` });
    const known = new Set(store.listApps().map((a) => path.resolve(a.repoPath)));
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

  if (resource === 'import' && method === 'POST') {
    const { items } = await readBody(req);
    const known = new Set(store.listApps().map((a) => path.resolve(a.repoPath)));
    const added = [];
    for (const item of items || []) {
      if (!item?.repoPath || known.has(path.resolve(item.repoPath))) continue;
      const info = await git.info(item.repoPath, { force: true });
      const app = store.addApp(withManifest({
        ...item, github: info.githubUrl || '', status: 'developing', preferManifest: true,
      }), { source: 'scan' });
      persistManifest(app);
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
      return json(res, 200, { settings });
    }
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

  const known = new Set(store.listApps().map((a) => path.resolve(a.repoPath)));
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
      const app = store.addApp(withManifest({
        name: found.name,
        description: found.description || '',
        repoPath: found.repoPath,
        startCommand: found.startCommand,
        url: found.url || '',
        status: 'idea',
        autoDetected: !restored,
        github: info.githubUrl || '',
        preferManifest: true,
      }), { source: restored ? 'kanri.json' : 'auto-scan' });
      persistManifest(app);
      addedCount++;
    }
  }
  if (addedCount > 0) console.log(`[kanri] 監視フォルダから ${addedCount} 件を自動検出して登録しました`);
}

autoScanOnce().catch((err) => console.error('[kanri] 自動スキャンに失敗しました:', err.message));
setInterval(() => {
  autoScanOnce().catch((err) => console.error('[kanri] 自動スキャンに失敗しました:', err.message));
}, AUTO_SCAN_INTERVAL_MS).unref();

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
