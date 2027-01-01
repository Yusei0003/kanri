'use strict';
// 「開く」1回で、必要なら起動し、ページが見られるようになってからブラウザで開く。
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const runner = require('./runner');

const READY_TIMEOUT_MS = 90_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const NO_URL_WAIT_MS = 8000; // ページの場所が分からないまま動き続けているとき、起動できたとみなすまで

const withLog = (message) => Object.assign(new Error(message), { showLog: true }); // 画面に「理由を見る」を出す
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?[^\s'"<>)]*/i;
const isLocal = (url) => new RegExp(`^${LOCAL_URL.source}`, 'i').test(url);

// 起動ログに出た「http://localhost:5173/」のような場所を拾う（色付けの制御文字は除く）
function urlFromLogs(appId) {
  for (const { stream, line } of runner.logs(appId)) {
    if (stream === 'system') continue;
    const m = line.replace(/\x1b\[[0-9;]*m/g, '').match(LOCAL_URL);
    if (m) return m[0].replace(/\/\/(0\.0\.0\.0|\[::1?\])/, '//localhost').replace(/[.,]$/, '');
  }
  return '';
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(800, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function responds(url) {
  const { port, protocol } = new URL(url);
  const p = Number(port) || (protocol === 'https:' ? 443 : 80);
  return (await canConnect('127.0.0.1', p)) || canConnect('::1', p);
}

// ダウンロードしたばかりの Node.js のアプリは、部品（node_modules）が無いと動かない
function installCommand(app) {
  if (!/^(npm|npx|node|yarn|pnpm)\b/.test(app.startCommand)) return '';
  if (fs.existsSync(path.join(app.repoPath, 'node_modules'))) return '';
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(app.repoPath, 'package.json'), 'utf8')); } catch { return ''; }
  if (!Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length) return '';
  const tool = app.startCommand.match(/^(yarn|pnpm)\b/)?.[1] || 'npm';
  return `${tool} install`;
}

// app.url はそのまま開けるもの、port は localhost の場所になる
async function launch(app, job, { configuredUrl, open, onStarted }) {
  const localUrl = configuredUrl && isLocal(configuredUrl) ? configuredUrl : '';
  if (!app.startCommand) {
    if (!configuredUrl) throw new Error('開き方が分かりません。「フォルダ」から中身を確かめてください');
    open(configuredUrl);
    return '';
  }

  const install = installCommand(app);
  if (!runner.isRunning(app.id)) {
    if (localUrl && await responds(localUrl)) {
      throw new Error(`${new URL(localUrl).host} は、すでに別のアプリが使っています。そちらを停止してから、もう一度「開く」を押してください`);
    }
    if (install) job.message = '準備しています…（初回は数分かかることがあります）';
    // 最近の Mac には python が無く python3 だけがある
    const command = /^python\s/.test(app.startCommand) && !runner.hasCommand('python')
      ? app.startCommand.replace(/^python/, 'python3') : app.startCommand;
    const started = runner.start(app, { command: install ? `${install} && ${command}` : command });
    if (!started.ok) throw new Error(started.error);
    onStarted?.();
  }

  const startedAt = Date.now();
  const limit = install ? INSTALL_TIMEOUT_MS : READY_TIMEOUT_MS;
  while (Date.now() - startedAt < limit) {
    const state = runner.state(app.id);
    if (!state.running) {
      if (state.stopRequested) return '';
      throw withLog('起動できませんでした');
    }
    // 設定した場所で応答が無くても、ログに別の場所が出ていればそちらを開く
    for (const url of [...new Set([localUrl, urlFromLogs(app.id)])].filter(Boolean)) {
      if (await responds(url)) { open(url); return ''; }
    }
    if (!install && !localUrl && !urlFromLogs(app.id) && Date.now() - startedAt > NO_URL_WAIT_MS) {
      if (configuredUrl) { open(configuredUrl); return ''; }
      return '起動しました（開くページは見つかりませんでした）';
    }
    await sleep(400);
  }
  throw withLog('起動しましたが、ページが表示できるようになりませんでした');
}

module.exports = { launch, urlFromLogs, installCommand, isLocal };
