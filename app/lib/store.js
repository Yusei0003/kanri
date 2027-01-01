'use strict';
// アプリ台帳の永続化。data/apps.json を読み書きし、変更履歴と自動バックアップも残す。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const history = require('./history');

// テストでは KANRI_DATA_DIR で本物の台帳と分ける
const DATA_DIR = process.env.KANRI_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const FILE = path.join(DATA_DIR, 'apps.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_INTERVAL_MS = 30 * 60 * 1000; // 30分に1回まで
const BACKUP_KEEP = 100;

const STATUSES = ['idea', 'developing', 'testing', 'production', 'archived'];
const PERSONAL_INFO = ['unknown', 'yes', 'no'];

const DEFAULT_DATA = {
  apps: [],
  // ignoredPaths: 台帳から削除したアプリ。監視フォルダの自動検出で復活させないため。
  // accounts: GitHub アカウントごとの「コミットする人」。複数アカウントの使い分け用。
  // ignoredRepos: 台帳から削除したアプリの GitHub リポジトリ（owner/repo）。GitHub との同期で復活させないため。
  // githubAutoSync: 登録した GitHub アカウントのリポジトリを、自動で台帳に載せるか。
  // downloadDir: ダウンロードしたフォルダの置き場所。空なら server.js が決める。
  settings: { downloadDir: '', scanRoots: [], ignoredPaths: [], ignoredRepos: [], accounts: [], openBrowserOnStart: true, githubAutoSync: true },
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const parsed = JSON.parse(raw);
    cache = {
      apps: Array.isArray(parsed.apps) ? parsed.apps.map((a) => normalizeApp(a, a, { touch: false })) : [],
      settings: { ...DEFAULT_DATA.settings, ...(parsed.settings || {}) },
    };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // 壊れた台帳を黙って上書きしないよう、退避してから初期化する。
      const backup = `${FILE}.broken-${Date.now()}`;
      try {
        fs.renameSync(FILE, backup);
        console.error(`[kanri] apps.json を読めなかったため ${backup} に退避しました: ${err.message}`);
      } catch { /* 退避できなくても起動は続ける */ }
    }
    cache = structuredClone(DEFAULT_DATA);
  }
  return cache;
}

function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter((f) => /^apps-.*\.json$/.test(f)).sort();
  } catch {
    return [];
  }
}

// 上書きする直前の台帳を backups/ に取っておく。30分に1回まで、新しい100世代を残す。
function backupBeforeWrite() {
  if (!fs.existsSync(FILE)) return;
  const backups = listBackups();
  const latest = backups.at(-1);
  if (latest) {
    const at = fs.statSync(path.join(BACKUP_DIR, latest)).mtimeMs;
    if (Date.now() - at < BACKUP_INTERVAL_MS) return;
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(FILE, path.join(BACKUP_DIR, `apps-${stamp}.json`));
  for (const old of [...backups, `apps-${stamp}.json`].slice(0, -BACKUP_KEEP)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch { /* 消せなくても困らない */ }
  }
}

function save() {
  const data = load();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    backupBeforeWrite();
  } catch (err) {
    console.error('[kanri] バックアップを作れませんでした:', err.message);
  }
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, FILE); // 書き込み途中で落ちても台帳が壊れないように
  return data;
}

const newId = () => crypto.randomUUID();
const str = (value, fallback) => String(value ?? fallback ?? '');

function normalizeApp(input, base = {}, { touch = true } = {}) {
  const now = new Date().toISOString();
  const status = STATUSES.includes(input.status) ? input.status : base.status || 'developing';
  const personalInfo = PERSONAL_INFO.includes(input.personalInfo) ? input.personalInfo : base.personalInfo || 'unknown';
  return {
    id: base.id || newId(),
    name: str(input.name, base.name).trim() || '(名称未設定)',
    description: str(input.description, base.description),
    category: str(input.category, base.category).trim(),
    repoPath: str(input.repoPath, base.repoPath).trim(),
    startCommand: str(input.startCommand, base.startCommand).trim(),
    // '' は「消す」、未指定は「そのまま」
    port: input.port === '' ? null : input.port == null ? base.port ?? null : Number(input.port) || null,
    url: str(input.url, base.url).trim(),
    github: str(input.github, base.github).trim(),
    // GitHub から読んだ情報（同期のたびに更新する）
    visibility: ['public', 'private'].includes(input.visibility) ? input.visibility : base.visibility || '',
    githubPushedAt: input.githubPushedAt ?? base.githubPushedAt ?? null,
    // GitHub の説明欄と README などから読み取った名前・説明（lib/about.js）。readFor: いつの内容を読んだか
    about: normalizeAbout(input.about ?? base.about),
    // 画面で自分で決めた項目。自動の名前や kanri.json より優先する
    fixed: [...new Set((Array.isArray(input.fixed) ? input.fixed : base.fixed || []).filter((f) => FIXABLE.includes(f)))],
    pagesUrl: str(input.pagesUrl, base.pagesUrl).trim(), // GitHub で公開しているページ
    status,
    tags: normalizeTags(input.tags ?? base.tags),
    // 台帳情報：上司への報告や情報セキュリティの棚卸しで聞かれる項目
    business: str(input.business, base.business).trim(), // 対象業務
    users: str(input.users, base.users).trim(), // 利用者
    personalInfo, // 個人情報を扱うか
    dataLocation: str(input.dataLocation, base.dataLocation).trim(), // データの保存先
    notes: str(input.notes, base.notes),
    todos: Array.isArray(input.todos) ? input.todos : base.todos || [],
    pinned: Boolean(input.pinned ?? base.pinned ?? false),
    // kanri が監視フォルダから自動で見つけて登録し、まだ内容を確認していないもの。
    autoDetected: Boolean(input.autoDetected ?? base.autoDetected ?? false),
    createdAt: base.createdAt || input.createdAt || now,
    updatedAt: touch ? now : base.updatedAt || now,
    lastStartedAt: input.lastStartedAt ?? base.lastStartedAt ?? null,
  };
}

const FIXABLE = ['name', 'description', 'category'];

function normalizeAbout(about) {
  const a = about && typeof about === 'object' ? about : {};
  return { github: str(a.github), title: str(a.title), summary: str(a.summary), readFor: str(a.readFor) };
}

function normalizeTags(tags) {
  const list = Array.isArray(tags)
    ? tags
    : String(tags || '').split(/[,、\s]+/);
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))];
}

const samePath = (a, b) => Boolean(a && b) && path.resolve(a) === path.resolve(b);

// GitHub の URL から「owner/repo」（小文字）を取り出す。GitHub でなければ ''。
function githubKey(url) {
  const m = String(url || '').trim().match(/github\.com[/:]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : '';
}

module.exports = {
  STATUSES,
  PERSONAL_INFO,
  DATA_DIR,
  load,
  save,
  newId,
  normalizeApp,
  githubKey,
  listBackups,
  listApps: () => load().apps,
  getApp: (id) => load().apps.find((a) => a.id === id) || null,
  getSettings: () => load().settings,

  // source: 'ui'（画面から） / 'auto-scan'（自動検出） / 'kanri.json'（フォルダ側の設定から） など
  addApp(input, { source = 'ui' } = {}) {
    const app = normalizeApp(input);
    const data = load();
    data.apps.push(app);
    // 明示的に登録し直したものは「削除したので自動検出しない」リストから外す
    data.settings.ignoredPaths = (data.settings.ignoredPaths || []).filter((p) => !samePath(p, app.repoPath));
    const key = githubKey(app.github);
    if (key) data.settings.ignoredRepos = (data.settings.ignoredRepos || []).filter((k) => k !== key);
    save();
    history.append({ appId: app.id, appName: app.name, source, action: 'add' });
    return app;
  },

  updateApp(id, patch, { source = 'ui' } = {}) {
    const data = load();
    const idx = data.apps.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const before = data.apps[idx];
    const after = normalizeApp({ ...before, ...patch }, before);
    const changes = history.diff(before, after);
    const changed = Object.keys(changes).length > 0;
    // 起動日時の記録だけでは updatedAt を進めない（「最近更新した順」が乱れないように）
    const touched = changed || patch.notes !== undefined || patch.todos !== undefined;
    data.apps[idx] = touched ? after : { ...after, updatedAt: before.updatedAt };
    save();
    if (changed) history.append({ appId: id, appName: after.name, source, action: 'update', changes });
    return data.apps[idx];
  },

  // ignore: false にすると、次に見つかったときにまた載せる（GitHub から消えたものを片づけるとき用）
  removeApp(id, { source = 'ui', ignore = true } = {}) {
    const data = load();
    const app = data.apps.find((a) => a.id === id);
    if (!app) return false;
    data.apps = data.apps.filter((a) => a.id !== id);
    if (ignore && app.repoPath && !(data.settings.ignoredPaths || []).some((p) => samePath(p, app.repoPath))) {
      data.settings.ignoredPaths = [...(data.settings.ignoredPaths || []), app.repoPath];
    }
    const key = githubKey(app.github);
    if (ignore && key && !(data.settings.ignoredRepos || []).includes(key)) {
      data.settings.ignoredRepos = [...(data.settings.ignoredRepos || []), key];
    }
    save();
    // 削除したアプリも、履歴の snapshot から手で戻せるように丸ごと残す
    history.append({ appId: id, appName: app.name, source, action: 'remove', snapshot: app });
    return true;
  },

  // リポジトリの持ち主に対応する GitHub アカウント設定
  accountFor(owner) {
    if (!owner) return null;
    return (load().settings.accounts || []).find((a) => a.login.toLowerCase() === owner.toLowerCase()) || null;
  },

  isIgnored: (repoPath) => (load().settings.ignoredPaths || []).some((p) => samePath(p, repoPath)),
  isRepoIgnored: (key) => Boolean(key) && (load().settings.ignoredRepos || []).includes(key),

  // GitHub の同じリポジトリを指している登録（無ければ null）
  findByGithub(url) {
    const key = githubKey(url);
    if (!key) return null;
    return load().apps.find((a) => githubKey(a.github) === key) || null;
  },

  updateSettings(patch) {
    const data = load();
    data.settings = { ...data.settings, ...patch };
    if ('githubAutoSync' in patch) data.settings.githubAutoSync = Boolean(patch.githubAutoSync);
    if (patch.ignoredRepos) data.settings.ignoredRepos = [...new Set(patch.ignoredRepos.map((k) => String(k).toLowerCase()))];
    if (patch.scanRoots) {
      data.settings.scanRoots = [...new Set(patch.scanRoots.map((p) => String(p).trim()).filter(Boolean))];
    }
    if ('downloadDir' in patch) {
      data.settings.downloadDir = String(patch.downloadDir || '').trim();
      // 置き場所も見張っておく（Finder で入れたフォルダも一覧に出るように）
      if (data.settings.downloadDir) data.settings.scanRoots = [...new Set([...data.settings.scanRoots, data.settings.downloadDir])];
    }
    if (patch.accounts) {
      const seen = new Set();
      const before = data.settings.accounts || [];
      data.settings.accounts = patch.accounts
        .map((a) => ({ login: String(a.login || '').trim().replace(/^@/, ''), name: String(a.name || '').trim(), email: String(a.email || '').trim(), savedToken: Boolean(a.savedToken ?? before.find((b) => b.login.toLowerCase() === String(a.login || '').trim().toLowerCase())?.savedToken) }))
        .filter((a) => /^[A-Za-z0-9-]+$/.test(a.login) && !seen.has(a.login.toLowerCase()) && seen.add(a.login.toLowerCase()));
    }
    save();
    return data.settings;
  },
};
