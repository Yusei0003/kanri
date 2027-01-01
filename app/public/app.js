'use strict';

const STATUS_LABELS = {
  idea: '構想',
  developing: '開発中',
  testing: '試験運用',
  production: '運用中',
  archived: '凍結',
};

// 変更履歴に出す項目名
const FIELD_LABELS = {
  name: 'アプリ名',
  description: '説明・用途',
  category: '分類',
  repoPath: 'フォルダ',
  startCommand: '起動コマンド',
  port: 'ポート',
  url: '開くURL',
  github: 'GitHub URL',
  status: 'ステータス',
  tags: 'タグ',
  business: '対象業務',
  users: '利用者',
  personalInfo: '個人情報',
  dataLocation: 'データの保存先',
  autoDetected: '自動検出（未確認）',
};
const PERSONAL_INFO_LABELS = { unknown: '未確認', yes: '扱う', no: '扱わない' };
const SOURCE_LABELS = {
  ui: '画面から',
  'auto-scan': '自動検出',
  scan: 'スキャン登録',
  'kanri.json': 'kanri.json から',
  clone: 'GitHub から取り込み',
  create: '新しく作成',
  system: 'kanri',
};
const NO_GITHUB = '__none';
// リポジトリの持ち主。この Mac に無い（GitHub にだけある）アプリは GitHub の URL から読む。
const ownerOf = (app) => app.git?.owner || /github\.com[/:]([A-Za-z0-9-]+)\//i.exec(app.github || '')?.[1] || '';
// GitHub にだけあって、この Mac にまだ取り込んでいないアプリ
const isGithubOnly = (app) => !app.repoPath && Boolean(app.github);
const UNCATEGORIZED = '未分類';

// 並び順・分類表示・閉じたグループはブラウザに覚えておく（無くても動く）
const prefs = (() => {
  try {
    return JSON.parse(localStorage.getItem('kanri.prefs') || '{}');
  } catch {
    return {};
  }
})();
function savePrefs() {
  try {
    localStorage.setItem('kanri.prefs', JSON.stringify({
      sort: state.sort,
      groupByCategory: state.groupByCategory,
      collapsed: [...state.collapsed],
      issuesOpen: state.issuesOpen,
      hideRemote: state.hideRemote,
    }));
  } catch { /* 保存できなくても困らない */ }
}

const state = {
  apps: [],
  search: '',
  statusFilter: null,
  hideArchived: true,
  sort: prefs.sort || 'name',
  groupByCategory: prefs.groupByCategory ?? true,
  collapsed: new Set(prefs.collapsed || []),
  issuesOpen: prefs.issuesOpen ?? true,
  hideRemote: prefs.hideRemote ?? false, // この Mac に無い（GitHub にだけある）アプリを隠す
  showInfoIssues: false,
  detailId: null,
  detailTab: 'todos',
  accountFilter: '',
  accounts: [], // 設定の GitHub アカウント
  scanRoots: [],
  platform: '',
  editingId: null,
  editingOriginal: null,
  savingId: null,
  scanFound: [],
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, children = []) => {
  const { dataset, ...rest } = props;
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(rest)) {
    // aria-* は属性として付けないと効かない
    if (key.startsWith('aria-')) node.setAttribute(key, value);
    else node[key] = value;
  }
  Object.assign(node.dataset, dataset || {});
  for (const child of [].concat(children)) {
    if (child != null) node.append(child);
  }
  return node;
};

// ---------- 通信 ----------
async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `通信に失敗しました (${res.status})`), { status: res.status });
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('is-error', isError);
  node.hidden = false;
  // 設定などの画面（ダイアログ）を開いていても、その裏に隠れずに一番手前に出す
  if (node.showPopover) {
    if (node.matches(':popover-open')) node.hidePopover();
    node.showPopover();
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (node.hidePopover && node.matches(':popover-open')) node.hidePopover();
    node.hidden = true;
  }, 3600);
}

const guard = (fn) => async (...args) => {
  try { await fn(...args); } catch (err) { toast(err.message, true); }
};

// ---------- 表示ヘルパ ----------
function relativeTime(iso) {
  if (!iso) return '';
  const diffMin = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!Number.isFinite(diffMin)) return '';
  if (diffMin < 1) return 'たった今';
  if (diffMin < 60) return `${diffMin}分前`;
  const hours = Math.round(diffMin / 60);
  if (hours < 24) return `${hours}時間前`;
  const days = Math.round(hours / 24);
  if (days < 31) return `${days}日前`;
  const months = Math.round(days / 30);
  return months < 12 ? `${months}ヶ月前` : `${Math.round(months / 12)}年前`;
}

function matchesFilter(app) {
  if (state.hideArchived && app.status === 'archived' && state.statusFilter !== 'archived') return false;
  if (state.hideRemote && isGithubOnly(app)) return false;
  if (state.statusFilter && app.status !== state.statusFilter) return false;
  if (state.accountFilter && (ownerOf(app) || NO_GITHUB) !== state.accountFilter) return false;
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  return [app.name, app.description, app.category, app.business, app.users, app.repoPath, ...(app.tags || [])]
    .join(' ').toLowerCase().includes(q);
}

// 直したほうがいいもの（info＝確認だけ、は数えない）
const actionableIssues = (app) => (app.issues || []).filter((i) => i.level !== 'info');

const time = (iso) => (iso ? new Date(iso).getTime() || 0 : 0);
const SORTERS = {
  name: (a, b) => a.name.localeCompare(b.name, 'ja'),
  'recent-used': (a, b) => time(b.lastStartedAt) - time(a.lastStartedAt),
  'recent-updated': (a, b) => time(b.updatedAt) - time(a.updatedAt),
  commit: (a, b) => time(b.git?.lastCommit?.date) - time(a.git?.lastCommit?.date),
};
function sortApps(apps) {
  const primary = SORTERS[state.sort] || SORTERS.name;
  return [...apps].sort((a, b) => primary(a, b) || SORTERS.name(a, b));
}

const categories = () => [...new Set(state.apps.map((a) => a.category).filter(Boolean))]
  .sort((a, b) => a.localeCompare(b, 'ja'));

// ---------- 描画 ----------
function renderStats() {
  const counts = {
    total: state.apps.length,
    running: state.apps.filter((a) => a.runtime?.running).length,
    production: state.apps.filter((a) => a.status === 'production').length,
    developing: state.apps.filter((a) => a.status === 'developing').length,
    issues: state.apps.filter((a) => actionableIssues(a).length).length,
    todos: state.apps.reduce((n, a) => n + (a.todos || []).filter((t) => !t.done).length, 0),
  };
  const items = [
    ['登録アプリ', counts.total],
    ['起動中', counts.running],
    ['運用中', counts.production],
    ['開発中', counts.developing],
    ['要対応', counts.issues, counts.issues ? 'stat-alert' : ''],
    ['未完了TODO', counts.todos],
  ];
  $('#stats').replaceChildren(...items.map(([label, value, extra]) =>
    el('div', { className: `stat ${extra || ''}` }, [
      el('div', { className: 'stat-value', textContent: String(value) }),
      el('div', { className: 'stat-label', textContent: label }),
    ])));
}

// 要対応のボタン（どこを開けば直せるか）
function issueActionButton(app, issue) {
  const labels = {
    edit: '編集', logs: 'ログを見る', reveal: 'フォルダを開く', save: '保存する',
    'fix-identity': 'アカウントに合わせる', 'fix-remote': 'アカウントを設定',
  };
  if (!issue.action || !labels[issue.action]) return null;
  return el('button', {
    className: 'btn btn-sm',
    textContent: labels[issue.action],
    onclick: guard(async () => {
      if (issue.action === 'edit') openEdit(app);
      if (issue.action === 'logs') { state.detailTab = 'logs'; openDetail(app.id); }
      if (issue.action === 'reveal') await api(`/apps/${app.id}/reveal`, { method: 'POST' });
      if (issue.action === 'save') await openSave(app);
      if (issue.action === 'fix-identity' || issue.action === 'fix-remote') {
        await api(`/apps/${app.id}/${issue.action}`, { method: 'POST' });
        toast(issue.action === 'fix-identity'
          ? `${app.name} のコミットする人を @${app.git?.owner} の設定に合わせました`
          : `${app.name} は @${app.git?.owner} でログインして送るようにしました`);
        await refresh();
      }
    }),
  });
}

// 「確認のみ（info）」は数が多くなりがちなので、ふだんは直すべきもの（error/warn）だけ出す
function renderIssues() {
  const box = $('#issues');
  const withAny = sortApps(state.apps.filter((a) => (a.issues || []).length));
  const actionable = withAny.filter((a) => actionableIssues(a).length);
  const infoCount = withAny.reduce((n, a) => n + a.issues.filter((i) => i.level === 'info').length, 0);
  box.hidden = withAny.length === 0;
  if (!withAny.length) return;

  $('#issues-count').textContent = actionable.length ? `${actionable.length}件のアプリ` : '直すべきものはありません';
  const visibleApps = state.showInfoIssues ? [...actionable, ...withAny.filter((a) => !actionableIssues(a).length)] : actionable;
  const items = visibleApps.map((app) => el('li', { className: 'issue-app' }, [
    el('button', { className: 'issue-app-name', textContent: app.name, onclick: () => openDetail(app.id) }),
    el('ul', {}, app.issues
      .filter((issue) => state.showInfoIssues || issue.level !== 'info')
      .map((issue) => el('li', { className: `issue issue-${issue.level}` }, [
        el('span', { className: 'issue-mark', textContent: { error: '●', warn: '▲', info: 'ⓘ' }[issue.level] }),
        el('span', { className: 'issue-text', textContent: issue.message }),
        issueActionButton(app, issue),
      ]))),
  ]));
  if (infoCount) {
    items.push(el('li', { className: 'issue-more' }, [el('button', {
      className: 'btn btn-sm',
      textContent: state.showInfoIssues ? '確認のみの項目を隠す' : `確認のみの項目も表示（${infoCount}件）`,
      onclick: () => { state.showInfoIssues = !state.showInfoIssues; renderIssues(); },
    })]));
  }
  $('#issues-list').replaceChildren(...items);
}

function renderStatusFilters() {
  const node = $('#status-filters');
  const chips = [el('button', {
    className: `chip${state.statusFilter === null ? ' is-active' : ''}`,
    textContent: 'すべて',
    onclick: () => { state.statusFilter = null; render(); },
  })];
  for (const [key, label] of Object.entries(STATUS_LABELS)) {
    const count = state.apps.filter((a) => a.status === key).length;
    chips.push(el('button', {
      className: `chip${state.statusFilter === key ? ' is-active' : ''}`,
      textContent: `${label} ${count}`,
      onclick: () => { state.statusFilter = state.statusFilter === key ? null : key; render(); },
    }));
  }
  node.replaceChildren(...chips);
}

function renderRow(app) {
  const running = Boolean(app.runtime?.running);
  const git = app.git || {};
  const todos = app.todos || [];
  const doneCount = todos.filter((t) => t.done).length;

  const githubOnly = isGithubOnly(app);
  const meta = [];
  if (githubOnly) {
    const owner = ownerOf(app);
    if (owner) meta.push(el('span', { className: 'owner', textContent: `@${owner}`, title: 'GitHub のアカウント（リポジトリの持ち主）' }));
    if (app.visibility === 'private') meta.push(el('span', { textContent: '🔒 非公開' }));
    if (app.githubPushedAt) meta.push(el('span', { textContent: `GitHub 更新 ${relativeTime(app.githubPushedAt)}` }));
  } else if (git.isRepo) {
    if (git.owner) meta.push(el('span', { className: 'owner', textContent: `@${git.owner}`, title: 'GitHub のアカウント（リポジトリの持ち主）' }));
    meta.push(el('span', {}, [el('code', { className: 'mono', textContent: git.branch || '?' })]));
    if (git.lastCommit) meta.push(el('span', { textContent: `最終コミット ${relativeTime(git.lastCommit.date)}` }));
    if (git.dirtyCount > 0) meta.push(el('span', { textContent: `未コミット ${git.dirtyCount}件` }));
  } else if (app.repoPath) {
    meta.push(el('span', { textContent: git.exists === false ? '⚠ フォルダが見つかりません' : 'gitリポジトリではありません' }));
  }
  if (app.effectiveUrl) {
    // file:// はパス全体が長くなりがちなので、ファイル名だけ短く表示する
    const isFile = app.effectiveUrl.startsWith('file://');
    const label = isFile ? `📄 ${decodeURIComponent(app.effectiveUrl.split('/').pop())}` : app.effectiveUrl;
    meta.push(el('span', { textContent: label, title: isFile ? app.effectiveUrl : '' }));
  }
  if (!state.groupByCategory && app.category) {
    meta.push(el('span', { className: 'tag tag-category', textContent: app.category }));
  }
  if (app.tags?.length) {
    meta.push(el('span', { className: 'tags' },
      app.tags.map((t) => el('span', { className: 'tag', textContent: t }))));
  }

  const actionable = actionableIssues(app);
  const worst = actionable.some((i) => i.level === 'error') ? 'error' : 'warn';

  const actions = [];
  // HTML を開くだけのアプリには「起動」が要らない。押せない起動ボタンを出すと迷うので、「開く」を主役にする。
  const openOnly = !app.startCommand && !running && Boolean(app.effectiveUrl);
  if (githubOnly) {
    actions.push(el('button', {
      className: 'btn btn-sm btn-primary',
      textContent: '⬇ 取り込む',
      title: 'この Mac にコピー（clone）して、起動・編集・保存できるようにします',
      onclick: guard(() => openClone(app.github)),
    }));
  } else if (!openOnly) {
    actions.push(el('button', {
      className: running ? 'btn btn-sm' : 'btn btn-sm btn-primary',
      textContent: running ? '■ 停止' : '▶ 起動',
      disabled: !running && !app.startCommand,
      title: app.startCommand || '起動コマンドが未設定です（編集から設定できます）',
      onclick: guard(async () => {
        await api(`/apps/${app.id}/${running ? 'stop' : 'start'}`, { method: 'POST' });
        toast(running ? `${app.name} を停止しました` : `${app.name} を起動しました`);
        await refresh();
      }),
    }));
  }
  if (app.effectiveUrl) {
    actions.push(el('button', {
      className: openOnly && !githubOnly ? 'btn btn-sm btn-primary' : 'btn btn-sm',
      textContent: openOnly ? '↗ 開く' : '開く',
      title: openOnly ? 'サーバーの起動は不要です。ブラウザで直接開きます' : app.effectiveUrl,
      onclick: guard(async () => { await api(`/apps/${app.id}/open`, { method: 'POST' }); }),
    }));
  }
  // kanri.json だけの未コミットでは出さない（初回は全アプリが該当してうるさいため。要対応の「確認のみ」から保存できる）
  const onlyManifest = git.dirtyCount === 1 && git.dirtyFiles?.[0] === 'kanri.json';
  if (git.isRepo && ((git.dirtyCount > 0 && !onlyManifest) || git.unpushed > 0)) {
    actions.push(el('button', {
      className: 'btn btn-sm btn-save',
      textContent: '⬆ 保存',
      title: git.dirtyCount > 0 ? `未保存の変更 ${git.dirtyCount}件をコミットして GitHub に送ります` : `GitHub に送っていないコミット ${git.unpushed}件を送ります`,
      onclick: guard(() => openSave(app)),
    }));
  }
  if (app.repoPath) {
    actions.push(el('button', {
      className: 'btn btn-sm', textContent: 'フォルダ',
      onclick: guard(async () => { await api(`/apps/${app.id}/reveal`, { method: 'POST' }); }),
    }));
    actions.push(el('button', {
      className: 'btn btn-sm', textContent: 'Claude Code',
      title: state.platform === 'darwin'
        ? 'ターミナルを開いて、このフォルダで claude を起動します'
        : `cd "${app.repoPath}" && claude をコピーします`,
      onclick: guard(() => openClaude(app)),
    }));
  }
  if (app.github || git.githubUrl) {
    actions.push(el('a', {
      className: 'btn btn-sm', textContent: 'GitHub', target: '_blank', rel: 'noreferrer',
      href: app.github || git.githubUrl,
    }));
  }
  actions.push(el('button', {
    className: 'btn btn-sm',
    textContent: `詳細${todos.length ? ` (${doneCount}/${todos.length})` : ''}`,
    onclick: () => openDetail(app.id),
  }));
  actions.push(el('button', { className: 'btn btn-sm', textContent: '編集', onclick: () => openEdit(app) }));

  const pin = el('button', {
    className: `pin${app.pinned ? ' is-pinned' : ''}`,
    textContent: app.pinned ? '★' : '☆',
    title: app.pinned ? 'お気に入りから外す' : 'お気に入りにする（一覧の一番上に出ます）',
    'aria-label': app.pinned ? 'お気に入りから外す' : 'お気に入りにする',
    onclick: guard(async () => { await saveApp(app.id, { pinned: !app.pinned }); }),
  });

  return el('article', { className: `app-row${running ? ' is-running' : ''}`, dataset: { id: app.id } }, [
    pin,
    el('div', { className: 'row-main' }, [
      el('div', { className: 'row-top' }, [
        running ? el('span', { className: 'dot', title: `PID ${app.runtime.pid}` }) : null,
        el('span', { className: 'row-name', textContent: app.name }),
        el('span', { className: `badge badge-${app.status}`, textContent: STATUS_LABELS[app.status] || app.status }),
        githubOnly
          ? el('span', { className: 'badge badge-remote', textContent: 'この Mac に無い', title: 'GitHub にだけあります。「取り込む」でこの Mac にコピーできます' })
          : null,
        app.autoDetected
          ? el('span', {
            className: 'badge badge-auto',
            textContent: '自動検出',
            title: githubOnly ? 'GitHub のリポジトリ一覧から kanri が自動で登録しました' : '監視フォルダから kanri が自動で見つけて登録しました',
          })
          : null,
        actionable.length
          ? el('span', {
            className: `badge badge-issue badge-issue-${worst}`,
            textContent: `要対応 ${actionable.length}`,
            title: actionable.map((i) => i.message).join('\n'),
          })
          : null,
      ]),
      app.description ? el('p', { className: 'row-desc', title: app.description, textContent: app.description }) : null,
      meta.length ? el('div', { className: 'row-meta' }, meta) : null,
    ]),
    el('div', { className: 'row-actions' }, actions),
  ]);
}

// お気に入り → 分類ごと（未分類は最後）の順にまとめる
function groupApps(apps) {
  const groups = [];
  const pinned = apps.filter((a) => a.pinned);
  if (pinned.length) groups.push({ key: '__pinned', title: '★ お気に入り', apps: pinned });
  const rest = apps.filter((a) => !a.pinned);
  if (!state.groupByCategory) {
    if (rest.length) groups.push({ key: '__all', title: pinned.length ? 'そのほか' : null, apps: rest });
    return groups;
  }
  const byCategory = new Map();
  for (const app of rest) {
    const key = app.category || UNCATEGORIZED;
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key).push(app);
  }
  const names = [...byCategory.keys()].filter((k) => k !== UNCATEGORIZED).sort((a, b) => a.localeCompare(b, 'ja'));
  if (byCategory.has(UNCATEGORIZED)) names.push(UNCATEGORIZED);
  for (const name of names) groups.push({ key: name, title: name, apps: byCategory.get(name) });
  return groups;
}

function renderGroup(group) {
  const collapsed = group.title && state.collapsed.has(group.key);
  const issueCount = group.apps.filter((a) => actionableIssues(a).length).length;
  const header = group.title
    ? el('button', {
      className: 'group-head',
      'aria-expanded': String(!collapsed),
      onclick: () => {
        if (state.collapsed.has(group.key)) state.collapsed.delete(group.key);
        else state.collapsed.add(group.key);
        savePrefs();
        render();
      },
    }, [
      el('span', { className: 'group-caret', textContent: collapsed ? '▸' : '▾' }),
      el('span', { className: 'group-title', textContent: group.title }),
      el('span', { className: 'group-count', textContent: `${group.apps.length}件` }),
      issueCount ? el('span', { className: 'group-issues', textContent: `要対応 ${issueCount}` }) : null,
    ])
    : null;
  return el('section', { className: 'group', dataset: { group: group.key } }, [
    header,
    collapsed ? null : el('div', { className: 'group-rows' }, group.apps.map(renderRow)),
  ]);
}

// GitHub アカウントが2つ以上（または GitHub 無しが混在）のときだけ絞り込みを出す
function renderAccountFilter() {
  const owners = [...new Set(state.apps.map((a) => ownerOf(a) || NO_GITHUB))]
    .sort((a, b) => (a === NO_GITHUB) - (b === NO_GITHUB) || a.localeCompare(b));
  const label = $('#account-filter-label');
  label.hidden = owners.length < 2;
  if (state.accountFilter && !owners.includes(state.accountFilter)) state.accountFilter = '';
  const select = $('#account-filter');
  const count = (o) => state.apps.filter((a) => (ownerOf(a) || NO_GITHUB) === o).length;
  select.replaceChildren(
    el('option', { value: '', textContent: 'すべて' }),
    ...owners.map((o) => el('option', { value: o, textContent: `${o === NO_GITHUB ? 'GitHub なし' : `@${o}`}（${count(o)}）` })),
  );
  select.value = state.accountFilter;
}

function render() {
  renderStats();
  renderIssues();
  renderStatusFilters();
  renderAccountFilter();
  const visible = sortApps(state.apps.filter(matchesFilter));
  $('#app-list').replaceChildren(...groupApps(visible).map(renderGroup));
  $('#empty').hidden = state.apps.length > 0;
  if ($('#empty').hidden && visible.length === 0) {
    $('#app-list').replaceChildren(el('p', { className: 'empty', textContent: '条件に合うアプリがありません。' }));
  }
  $('#category-options').replaceChildren(...categories().map((c) => el('option', { value: c })));
  renderDetail();
}

// ---------- 詳細パネル ----------
function openDetail(id) {
  state.detailId = id;
  renderDetail();
}

function renderDetail() {
  const panel = $('#detail');
  const app = state.apps.find((a) => a.id === state.detailId);
  panel.hidden = !app;
  document.body.classList.toggle('has-detail', Boolean(app));
  if (!app) return;
  $('#detail-name').textContent = app.name;

  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('is-active', tab.dataset.tab === state.detailTab);
  }
  for (const p of document.querySelectorAll('.tab-panel')) {
    p.hidden = p.dataset.panel !== state.detailTab;
  }

  // TODO
  const todos = app.todos || [];
  $('#todo-list').replaceChildren(...todos.map((todo) => el('li', { className: todo.done ? 'is-done' : '' }, [
    el('input', {
      type: 'checkbox', checked: todo.done,
      onchange: guard(async (e) => {
        const next = todos.map((t) => (t.id === todo.id ? { ...t, done: e.target.checked } : t));
        await saveApp(app.id, { todos: next });
      }),
    }),
    el('span', { textContent: todo.text }),
    el('button', {
      className: 'btn btn-sm', textContent: '✕', title: '削除',
      onclick: guard(async () => { await saveApp(app.id, { todos: todos.filter((t) => t.id !== todo.id) }); }),
    }),
  ])));

  // メモ（入力中は上書きしない）
  const notes = $('#notes-input');
  if (document.activeElement !== notes) notes.value = app.notes || '';

  if (state.detailTab === 'logs') renderLogs(app);
  if (state.detailTab === 'history') renderHistory(app).catch((err) => toast(err.message, true));
}

function formatValue(field, value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '（空）';
  if (field === 'status') return STATUS_LABELS[value] || value;
  if (field === 'personalInfo') return PERSONAL_INFO_LABELS[value] || value;
  if (field === 'autoDetected') return value ? 'はい' : 'いいえ';
  if (Array.isArray(value)) return value.join('、');
  if (typeof value === 'string' && value.startsWith('file://')) {
    try { return decodeURI(value); } catch { return value; }
  }
  return String(value);
}

let historyRenderedFor = null; // 自動更新のたびに一覧を作り直してちらつかないように
async function renderHistory(app, { force = false } = {}) {
  const key = `${app.id}:${app.updatedAt}`;
  if (!force && historyRenderedFor === key) return;
  historyRenderedFor = key;
  const { history } = await api(`/apps/${app.id}/history`);
  const list = $('#history-list');
  if (!history.length) {
    list.replaceChildren(el('li', { className: 'hint', textContent: 'まだ変更履歴はありません。' }));
    return;
  }
  const actionLabels = { add: '台帳に登録', remove: '台帳から削除' };
  list.replaceChildren(...history.map((entry) => el('li', {}, [
    el('div', { className: 'history-head' }, [
      el('span', { textContent: new Date(entry.at).toLocaleString('ja-JP') }),
      el('span', { className: 'tag', textContent: SOURCE_LABELS[entry.source] || entry.source || '' }),
      actionLabels[entry.action] ? el('span', { textContent: actionLabels[entry.action] }) : null,
    ]),
    ...Object.entries(entry.changes || {}).map(([field, [before, after]]) => el('div', { className: 'history-change' }, [
      el('span', { className: 'history-field', textContent: FIELD_LABELS[field] || field }),
      el('span', { className: 'history-values' }, [
        el('del', { textContent: formatValue(field, before) }),
        ' → ',
        el('ins', { textContent: formatValue(field, after) }),
      ]),
      field in FIELD_LABELS
        ? el('button', {
          className: 'btn btn-sm',
          textContent: '元に戻す',
          title: `${FIELD_LABELS[field]} を変更前の値に戻します`,
          onclick: guard(async () => {
            if (!window.confirm(`「${FIELD_LABELS[field]}」を次の値に戻します。\n${formatValue(field, before)}`)) return;
            await saveApp(app.id, { [field]: before ?? '' });
            toast(`${FIELD_LABELS[field]} を元に戻しました`);
          }),
        })
        : null,
    ])),
  ])));
}

async function renderLogs(app) {
  const { logs, runtime } = await api(`/apps/${app.id}/logs`);
  const view = $('#log-view');
  const atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 30;
  view.replaceChildren(...logs.map((l) =>
    el('div', { className: l.stream, textContent: `${l.line}` })));
  if (!logs.length) view.textContent = 'まだログはありません。';
  $('#log-status').textContent = runtime.running
    ? `起動中 (PID ${runtime.pid} / ${relativeTime(runtime.startedAt)}から)`
    : runtime.startedAt ? `停止済み (終了コード ${runtime.exitCode})` : '未起動';
  if (atBottom) view.scrollTop = view.scrollHeight;
}

async function saveApp(id, patch) {
  const { app } = await api(`/apps/${id}`, { method: 'PATCH', body: patch });
  state.apps = state.apps.map((a) => (a.id === id ? app : a));
  render();
}

// ---------- 登録・編集ダイアログ ----------
const FORM_FIELDS = [
  'name', 'description', 'category', 'repoPath', 'startCommand', 'port', 'status', 'url', 'github', 'tags',
  'business', 'users', 'personalInfo', 'dataLocation',
];

function formValuesOf(app) {
  return {
    name: app?.name || '',
    description: app?.description || '',
    category: app?.category || '',
    repoPath: app?.repoPath || '',
    startCommand: app?.startCommand || '',
    port: app?.port == null ? '' : String(app.port),
    status: app?.status || 'developing',
    url: app?.url || '',
    github: app?.github || '',
    tags: (app?.tags || []).join(', '),
    business: app?.business || '',
    users: app?.users || '',
    personalInfo: app?.personalInfo || 'unknown',
    dataLocation: app?.dataLocation || '',
  };
}

function readForm() {
  const form = $('#edit-form');
  return Object.fromEntries(FORM_FIELDS.map((f) => [f, (f === 'tags' ? $('#f-tags') : form.elements[f]).value]));
}

function openEdit(app = null) {
  state.editingId = app?.id || null;
  $('#edit-title').textContent = app ? 'アプリを編集' : 'アプリを登録';
  const form = $('#edit-form');
  const values = formValuesOf(app);
  for (const field of FORM_FIELDS) {
    (field === 'tags' ? $('#f-tags') : form.elements[field]).value = values[field];
  }
  // 開いた時点の値を覚えておき、保存時は「変えた項目だけ」送る。
  // ダイアログを開いている間に別の経路で変わった項目を、古い値で上書きしないため。
  state.editingOriginal = values;
  // 台帳情報が入っていれば最初から開いておく
  $('#ledger-fields').open = Boolean(values.business || values.users || values.dataLocation || values.personalInfo !== 'unknown');
  $('#btn-delete').hidden = !app;
  $('#edit-dialog').showModal();
}

// ---------- 設定（監視フォルダ・GitHub アカウント） ----------
async function patchSettings(body) {
  const { settings } = await api('/settings', { method: 'PATCH', body });
  applySettings(settings);
}

function applySettings(settings) {
  state.scanRoots = settings.scanRoots || [];
  state.accounts = settings.accounts || [];
  $('#github-auto-sync').checked = settings.githubAutoSync !== false;
  renderSettingsRoots(state.scanRoots);
  renderSettingsAccounts(state.accounts);
  renderGithubStatus();
}

// 各アカウントの GitHub 確認結果
function renderGithubStatus() {
  const gh = state.github || { accounts: {} };
  $('#github-sync-area').hidden = state.accounts.length === 0;
  $('#btn-github-sync').disabled = Boolean(gh.running);
  $('#btn-github-sync').textContent = gh.running ? '確認しています…' : '今すぐ GitHub を確認';
  $('#github-sync-status').replaceChildren(...state.accounts.map((account) => {
    const r = gh.accounts?.[account.login];
    let text;
    let hint = '';
    if (!r) text = gh.running ? '確認しています…' : 'まだ確認していません';
    else if (r.error) text = `⚠ ${r.error}`;
    else {
      text = `${r.withPrivate ? '非公開も含めて' : '公開リポジトリ'} ${r.count}件${r.added ? `（新しく ${r.added}件を登録）` : ''}・確認 ${relativeTime(r.at)}`;
      if (!r.withPrivate) {
        hint = `非公開のものは載っていません（この Mac が @${account.login} のログイン情報を覚えていないため）。載せるには、ターミナルで一度だけ git clone https://${account.login}@github.com/${account.login}/非公開のリポジトリ名.git を実行し、Password に Personal access token を貼り付けてください。`;
      }
    }
    return el('li', {}, [
      el('span', {}, [el('b', { className: 'mono', textContent: `@${account.login}` }), ` ${text}`,
        hint ? el('small', { className: 'hint block', textContent: hint }) : null]),
    ]);
  }));
}

async function loadGithubStatus() {
  state.github = await api('/github');
  renderGithubStatus();
}

// 設定画面のいちばん下に版を出す。更新したあと開き直していなければ知らせる。
async function loadVersion() {
  let text;
  let stale = false;
  try {
    const v = await api('/version');
    stale = v.restartNeeded;
    text = stale
      ? `⚠ 新しい版（${v.onDisk}）が入っていますが、まだ古い版（${v.running}）で動いています。kanri を終了（⌘Q）して開き直してください。`
      : `kanri の版: ${v.running}`;
  } catch (err) {
    // 画面だけ新しく、動いている本体が古いとき（更新後に開き直していない）は、この問い合わせ自体が無い
    stale = err.status === 404;
    text = stale ? '⚠ 古い版のまま動いています。kanri を終了（⌘Q）して開き直してください。' : '';
  }
  const node = $('#app-version');
  node.textContent = text;
  node.classList.toggle('is-stale', stale);
}

function renderSettingsRoots(roots) {
  $('#settings-roots').replaceChildren(...roots.map((root) => el('li', {}, [
    el('span', { className: 'mono', textContent: root }),
    el('button', {
      className: 'btn btn-sm', textContent: '削除',
      onclick: guard(() => patchSettings({ scanRoots: roots.filter((r) => r !== root) })),
    }),
  ])));
}

function renderSettingsAccounts(accounts) {
  $('#settings-accounts').replaceChildren(...accounts.map((account) => el('li', {}, [
    el('span', {}, [
      el('b', { className: 'mono', textContent: `@${account.login}` }),
      ` → ${account.name} <${account.email}>`,
    ]),
    el('button', {
      className: 'btn btn-sm', textContent: '削除',
      onclick: guard(() => patchSettings({ accounts: accounts.filter((a) => a.login !== account.login) })),
    }),
  ])));
}

// 置き場所（監視フォルダ）とアカウントの選択肢を作る
function fillRootSelect(select) {
  select.replaceChildren(...state.scanRoots.map((r) => el('option', { value: r, textContent: r })));
}
function fillAccountSelect(select) {
  select.replaceChildren(
    el('option', { value: '', textContent: state.accounts.length ? '指定しない（ふだんの設定）' : '（設定で登録できます）' }),
    ...state.accounts.map((a) => el('option', { value: a.login, textContent: `@${a.login}` })),
  );
}

async function loadSettings() {
  const { settings } = await api('/settings');
  applySettings(settings);
}

function requireRoots() {
  if (state.scanRoots.length) return true;
  toast('先に「設定」で監視フォルダ（アプリの置き場所）を登録してください', true);
  $('#btn-settings').click();
  return false;
}

// knownIds: この確認を始める前に一覧にあったアプリ（何件増えたかを数えるため）
async function runGithubSync(knownIds = new Set(state.apps.map((a) => a.id))) {
  state.github = { ...(state.github || { accounts: {} }), running: true };
  renderGithubStatus();
  $('#github-sync-area').scrollIntoView({ block: 'nearest' });
  try {
    state.github = await api('/github/sync', { method: 'POST' });
  } finally {
    if (state.github?.running) state.github.running = false;
    renderGithubStatus();
  }
  await refresh();
  // 何も増えなくても、確認が終わったことは必ず知らせる
  const results = state.accounts.map((a) => state.github.accounts?.[a.login]).filter(Boolean);
  const failed = results.find((r) => r.error);
  const added = state.apps.filter((a) => isGithubOnly(a) && !knownIds.has(a.id)).length;
  if (failed) toast(failed.error, true);
  else toast(added > 0 ? `GitHub を確認し、${added}件を一覧に載せました` : 'GitHub を確認しました。新しく載せるものはありませんでした');
}

// ---------- 新しく作る ----------
async function openCreate() {
  await loadSettings();
  if (!requireRoots()) return;
  const form = $('#create-form');
  form.reset();
  fillRootSelect($('#c-root'));
  fillAccountSelect($('#c-account'));
  $('#c-open-claude-label').hidden = state.platform !== 'darwin';
  $('#create-dialog').showModal();
  $('#c-name').focus();
}

// ---------- GitHub から取り込む ----------
async function openClone(url = '') {
  await loadSettings();
  if (!requireRoots()) return;
  $('#clone-form').reset();
  fillRootSelect($('#g-root'));
  $('#clone-result').hidden = true;
  $('#g-account-hint').textContent = '';
  $('#btn-run-clone').disabled = false;
  $('#g-url').value = typeof url === 'string' ? url : '';
  updateCloneHint();
  $('#clone-dialog').showModal();
  if (url) $('#btn-run-clone').focus();
  else $('#g-url').focus();
}

function updateCloneHint() {
  const m = $('#g-url').value.trim().match(/github\.com[:/]([A-Za-z0-9-]+)\/|^([A-Za-z0-9-]+)\/[^/]+$/);
  const owner = m && (m[1] || m[2]);
  const account = owner && state.accounts.find((a) => a.login.toLowerCase() === owner.toLowerCase());
  $('#g-account-hint').textContent = !owner ? ''
    : account ? `@${account.login} のアカウントで取り込み、コミットする人を「${account.name} <${account.email}>」にします。`
      : `@${owner} は設定の GitHub アカウントにありません。公開リポジトリならそのまま取り込めます。`;
}

// ---------- 保存（コミット＋GitHub へ送る） ----------
async function openSave(app) {
  const info = await api(`/apps/${app.id}/changes`);
  state.savingId = app.id;
  $('#save-title').textContent = `${app.name} を保存`;
  const files = info.files;
  $('#save-summary').textContent = files.length
    ? `次の ${files.length}件の変更を記録${info.remote ? 'して、GitHub に送ります' : 'します（GitHub が未登録なので、この Mac の中だけ）'}。`
    : info.unpushed ? `記録済みで GitHub に送っていないコミットが ${info.unpushed}件あります。` : '変更はありません。';
  const stateLabel = (st) => ({ '??': '新規', M: '変更', A: '追加', D: '削除', R: '名前変更' }[st] || st);
  $('#save-files').replaceChildren(...files.slice(0, 50).map((f) => el('li', {}, [
    el('span', { className: 'file-state', textContent: stateLabel(f.state) }), f.file,
  ])));
  if (files.length > 50) $('#save-files').append(el('li', { textContent: `…ほか ${files.length - 50}件` }));
  $('#s-message').value = '';
  $('#s-message').closest('.field').hidden = !files.length;
  const id = info.identity;
  $('#save-identity').textContent = files.length
    ? (id.name || id.email
      ? `コミットする人: ${id.name} <${id.email}>${id.from === 'account' ? `（@${info.owner} の設定）` : ''}`
      : 'コミットする人が未設定です。「設定 → GitHub アカウント」で登録してください。')
    : '';
  $('#s-push').checked = Boolean(info.remote);
  $('#s-push-label').hidden = !info.remote;
  $('#save-result').hidden = true;
  $('#btn-run-save').disabled = !files.length && !info.unpushed;
  $('#save-dialog').showModal();
  if (files.length) $('#s-message').focus();
}

// ---------- Claude Code で開く ----------
async function openClaude(app) {
  try {
    await api(`/apps/${app.id}/claude`, { method: 'POST' });
    toast('ターミナルで Claude Code を開きました');
  } catch {
    const command = `cd "${app.repoPath}" && claude`;
    try {
      await navigator.clipboard.writeText(command);
      toast('ターミナルに貼り付けて実行してください（コマンドをコピーしました）');
    } catch {
      window.prompt('ターミナルで実行してください', command);
    }
  }
}

// ---------- スキャン ----------
function renderScanResults() {
  const node = $('#scan-results');
  if (!state.scanFound.length) {
    node.replaceChildren(el('p', { className: 'hint', textContent: 'リポジトリは見つかりませんでした。' }));
    $('#btn-import').disabled = true;
    return;
  }
  node.replaceChildren(...state.scanFound.map((item, i) => el('label', {
    className: `scan-item${item.registered ? ' is-registered' : ''}`,
  }, [
    el('input', {
      type: 'checkbox', checked: !item.registered, disabled: item.registered,
      onchange: (e) => { state.scanFound[i].selected = e.target.checked; },
    }),
    el('div', {}, [
      el('div', {}, [item.name, item.registered ? ' （登録済み）' : '']),
      el('small', { className: 'mono', textContent: item.repoPath }),
      item.description ? el('div', {}, [el('small', { textContent: item.description })]) : null,
      item.startCommand ? el('div', {}, [el('small', { className: 'mono', textContent: `起動: ${item.startCommand}` })]) : null,
      !item.startCommand && item.url ? el('div', {}, [el('small', { textContent: 'サーバー起動不要（開くだけで動きます）' })]) : null,
    ]),
  ])));
  $('#btn-import').disabled = false;
}

// ---------- 起動・イベント ----------
let knownAppIds = null; // 自動検出で新しく増えたアプリを見分けるための前回スナップショット

async function refresh() {
  const { apps } = await api('/apps');
  if (knownAppIds) {
    const added = apps.filter((a) => a.autoDetected && !knownAppIds.has(a.id));
    const names = (list) => list.slice(0, 3).map((a) => a.name).join('、') + (list.length > 3 ? ` ほか${list.length - 3}件` : '');
    const remote = added.filter(isGithubOnly);
    const local = added.filter((a) => !isGithubOnly(a));
    if (local.length) toast(`📂 監視フォルダから自動検出: ${names(local)}`);
    else if (remote.length) toast(`GitHub から一覧に載せました: ${names(remote)}`);
  }
  knownAppIds = new Set(apps.map((a) => a.id));
  state.apps = apps;
  render();
}

function wireEvents() {
  const statusSelect = $('#f-status');
  statusSelect.replaceChildren(...Object.entries(STATUS_LABELS)
    .map(([value, label]) => el('option', { value, textContent: label })));

  $('#search').addEventListener('input', (e) => { state.search = e.target.value; render(); });
  $('#hide-archived').addEventListener('change', (e) => { state.hideArchived = e.target.checked; render(); });
  $('#account-filter').addEventListener('change', (e) => { state.accountFilter = e.target.value; render(); });
  $('#sort').value = state.sort;
  $('#sort').addEventListener('change', (e) => { state.sort = e.target.value; savePrefs(); render(); });
  $('#group-by-category').checked = state.groupByCategory;
  $('#hide-remote').checked = state.hideRemote;
  $('#hide-remote').addEventListener('change', (e) => { state.hideRemote = e.target.checked; savePrefs(); render(); });
  $('#group-by-category').addEventListener('change', (e) => { state.groupByCategory = e.target.checked; savePrefs(); render(); });
  $('#issues').open = state.issuesOpen;
  $('#issues').addEventListener('toggle', (e) => { state.issuesOpen = e.target.open; savePrefs(); });
  $('#btn-new').addEventListener('click', () => openEdit(null));
  $('#btn-quit').addEventListener('click', guard(async () => {
    const running = state.apps.filter((a) => a.runtime?.running).map((a) => a.name);
    const warning = running.length ? `\n起動中のアプリも停止します: ${running.join('、')}` : '';
    if (!window.confirm(`kanri を終了します。よろしいですか？${warning}`)) return;
    await api('/shutdown', { method: 'POST' });
    stopPolling();
    // Mac アプリ版（kanri.app）ならウインドウごと閉じる
    if (window.webkit?.messageHandlers?.kanri) {
      window.webkit.messageHandlers.kanri.postMessage('quit');
      return;
    }
    document.body.innerHTML = '<p class="empty">kanri を終了しました。このタブは閉じてかまいません。</p>';
  }));
  $('#btn-cancel').addEventListener('click', () => $('#edit-dialog').close());

  $('#edit-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const values = readForm();
    if (state.editingId) {
      const app = state.apps.find((a) => a.id === state.editingId);
      const body = {};
      for (const field of FORM_FIELDS) {
        if (values[field].trim() !== state.editingOriginal[field].trim()) body[field] = values[field];
      }
      // 自動検出されたアプリは、保存した時点で「内容を確認した」とみなす
      if (app?.autoDetected) body.autoDetected = false;
      if (!Object.keys(body).length) {
        $('#edit-dialog').close();
        toast('変更はありませんでした');
        return;
      }
      await api(`/apps/${state.editingId}`, { method: 'PATCH', body });
    } else {
      await api('/apps', { method: 'POST', body: values });
    }
    $('#edit-dialog').close();
    toast('保存しました');
    await refresh();
  }));

  $('#btn-delete').addEventListener('click', guard(async () => {
    const app = state.apps.find((a) => a.id === state.editingId);
    if (!app || !window.confirm(`「${app.name}」を台帳から削除します。よろしいですか？\n（フォルダやコードは削除されません。監視フォルダの中にあっても、自動では登録し直しません）`)) return;
    await api(`/apps/${app.id}`, { method: 'DELETE' });
    $('#edit-dialog').close();
    if (state.detailId === app.id) state.detailId = null;
    toast('削除しました');
    await refresh();
  }));

  $('#btn-settings').addEventListener('click', guard(async () => {
    await loadSettings();
    loadGithubStatus().catch(() => {});
    loadVersion();
    if (!$('#settings-dialog').open) $('#settings-dialog').showModal();
    $('#settings-new-root').focus();
  }));
  $('#account-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const account = {
      login: $('#account-login').value.trim().replace(/^@/, ''),
      name: $('#account-name').value.trim(),
      email: $('#account-email').value.trim(),
    };
    if (!/^[A-Za-z0-9-]+$/.test(account.login)) return toast('アカウント名は英数字とハイフンだけです', true);
    // 登録した時点で裏の確認も始まるので、増えた件数は登録前と比べる
    const knownIds = new Set(state.apps.map((a) => a.id));
    await patchSettings({ accounts: [...state.accounts.filter((a) => a.login.toLowerCase() !== account.login.toLowerCase()), account] });
    e.target.reset();
    toast(`@${account.login} を登録しました。GitHub のリポジトリを確認します`);
    await runGithubSync(knownIds);
  }));
  $('#btn-github-sync').addEventListener('click', guard(() => runGithubSync()));
  $('#github-auto-sync').addEventListener('change', guard(async (e) => {
    await patchSettings({ githubAutoSync: e.target.checked });
  }));

  // 取り込むメニュー：選んだら閉じる。外側をクリックしても閉じる。
  for (const item of document.querySelectorAll('#add-menu .menu-item')) {
    item.addEventListener('click', () => { $('#add-menu').open = false; });
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#add-menu')) $('#add-menu').open = false;
  });
  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }

  $('#btn-create').addEventListener('click', guard(openCreate));
  $('#c-name').addEventListener('input', (e) => { $('#c-folder').placeholder = e.target.value.trim(); });
  $('#create-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const form = e.target;
    const { app } = await api('/create', {
      method: 'POST',
      body: {
        name: form.elements.name.value, description: form.elements.description.value,
        category: form.elements.category.value, folder: form.elements.folder.value,
        root: form.elements.root.value, account: form.elements.account.value,
        kind: form.elements.kind.value,
        openClaude: state.platform === 'darwin' && $('#c-open-claude').checked,
      },
    });
    $('#create-dialog').close();
    toast(`「${app.name}」を作りました: ${app.repoPath}`);
    await refresh();
  }));

  $('#btn-clone').addEventListener('click', guard(openClone));
  $('#g-url').addEventListener('input', updateCloneHint);
  $('#clone-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const form = e.target;
    const button = $('#btn-run-clone');
    const result = $('#clone-result');
    button.disabled = true;
    result.hidden = false;
    result.textContent = '取り込んでいます…（大きいリポジトリは少し時間がかかります）';
    try {
      const { app } = await api('/clone', {
        method: 'POST',
        body: { url: form.elements.url.value, root: form.elements.root.value, folder: form.elements.folder.value },
      });
      $('#clone-dialog').close();
      toast(`「${app.name}」を取り込みました`);
      await refresh();
    } catch (err) {
      result.textContent = err.message;
      button.disabled = false;
    }
  }));

  $('#save-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const app = state.apps.find((a) => a.id === state.savingId);
    if (!app) return;
    const button = $('#btn-run-save');
    const result = $('#save-result');
    button.disabled = true;
    result.hidden = false;
    result.textContent = $('#s-push').checked ? '保存して GitHub に送っています…' : '保存しています…';
    try {
      const res = await api(`/apps/${app.id}/save`, {
        method: 'POST', body: { message: $('#s-message').value, push: $('#s-push').checked },
      });
      $('#save-dialog').close();
      toast(res.pushed ? `${app.name} を保存して GitHub に送りました` : res.note || `${app.name} を保存しました`);
      await refresh();
    } catch (err) {
      result.textContent = err.message;
      button.disabled = false;
      await refresh();
    }
  }));
  $('#btn-settings-close').addEventListener('click', () => $('#settings-dialog').close());
  $('#btn-add-root').addEventListener('click', guard(async () => {
    const input = $('#settings-new-root');
    const root = input.value.trim();
    if (!root) return;
    const { settings: current } = await api('/settings');
    const { settings } = await api('/settings', { method: 'PATCH', body: { scanRoots: [...current.scanRoots, root] } });
    input.value = '';
    renderSettingsRoots(settings.scanRoots);
  }));
  $('#settings-new-root').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#btn-add-root').click(); }
  });

  $('#btn-probe').addEventListener('click', guard(async () => {
    const form = $('#edit-form');
    const repoPath = form.repoPath.value.trim();
    if (!repoPath) return toast('先にフォルダのパスを入力してください', true);
    const info = await api('/probe', { method: 'POST', body: { repoPath } });
    // すでに入力済みの項目は上書きしない（フォルダに kanri.json があればその内容が来る）
    for (const field of ['name', 'description', 'category', 'startCommand', 'url', 'github', 'business', 'users', 'dataLocation']) {
      if (!form.elements[field].value.trim() && info[field]) form.elements[field].value = info[field];
    }
    if (!form.port.value && info.port) form.port.value = info.port;
    if (form.personalInfo.value === 'unknown' && info.personalInfo) form.personalInfo.value = info.personalInfo;
    if (!$('#f-tags').value.trim() && info.tags?.length) $('#f-tags').value = info.tags.join(', ');
    toast('フォルダの内容から自動入力しました');
  }));

  $('#btn-scan').addEventListener('click', () => {
    state.scanFound = [];
    $('#scan-results').replaceChildren();
    $('#btn-import').disabled = true;
    $('#scan-dialog').showModal();
    $('#scan-root').focus();
  });
  $('#btn-scan-close').addEventListener('click', () => $('#scan-dialog').close());
  $('#btn-run-scan').addEventListener('click', guard(async () => {
    const root = $('#scan-root').value.trim();
    if (!root) return;
    const { found } = await api('/scan', { method: 'POST', body: { root } });
    state.scanFound = found.map((f) => ({ ...f, selected: !f.registered }));
    renderScanResults();
  }));
  $('#scan-root').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#btn-run-scan').click(); }
  });
  $('#btn-import').addEventListener('click', guard(async () => {
    const items = state.scanFound.filter((f) => f.selected && !f.registered);
    if (!items.length) return toast('登録するものが選ばれていません', true);
    const { added } = await api('/import', { method: 'POST', body: { items } });
    $('#scan-dialog').close();
    toast(`${added.length}件を登録しました`);
    await refresh();
  }));

  $('#detail-close').addEventListener('click', () => { state.detailId = null; renderDetail(); });
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => { state.detailTab = tab.dataset.tab; renderDetail(); });
  }

  $('#todo-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const input = $('#todo-input');
    const text = input.value.trim();
    const app = state.apps.find((a) => a.id === state.detailId);
    if (!text || !app) return;
    const todos = [...(app.todos || []), { id: crypto.randomUUID(), text, done: false }];
    input.value = '';
    await saveApp(app.id, { todos });
  }));

  let notesTimer;
  $('#notes-input').addEventListener('input', (e) => {
    const value = e.target.value;
    const id = state.detailId;
    $('#notes-status').textContent = '保存中…';
    clearTimeout(notesTimer);
    notesTimer = setTimeout(guard(async () => {
      await saveApp(id, { notes: value });
      $('#notes-status').textContent = `保存しました（${new Date().toLocaleTimeString('ja-JP')}）`;
    }), 700);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.detailId && !document.querySelector('dialog[open]')) {
      state.detailId = null;
      renderDetail();
    }
  });
}

// 起動状態とログをゆるく追いかける
let pollTimer = setInterval(() => {
  if (document.hidden) return;
  if (state.detailId && state.detailTab === 'logs' && $('#log-follow').checked) {
    const app = state.apps.find((a) => a.id === state.detailId);
    if (app) renderLogs(app).catch(() => {});
  }
  refresh().catch(() => {});
}, 5000);

function stopPolling() {
  clearInterval(pollTimer);
}

wireEvents();
api('/health').then((h) => { state.platform = h.platform || ''; render(); }).catch(() => {});
loadSettings().catch(() => {});
refresh().catch((err) => toast(err.message, true));
