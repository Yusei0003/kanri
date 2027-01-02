'use strict';

const STATUS_LABELS = { idea: '構想', developing: '開発中', testing: '試験運用', production: '運用中', archived: 'しまったもの' };
// 変更履歴に出す項目名
const FIELD_LABELS = {
  name: '名前', description: '説明', category: '分類', repoPath: 'フォルダ', startCommand: '起動コマンド', port: 'ポート番号',
  url: '開くページ', github: 'GitHub の URL', status: '状態', tags: 'タグ', business: '対象業務', users: '利用者',
  personalInfo: '個人情報', dataLocation: 'データの保存先',
};
const PERSONAL_INFO_LABELS = { unknown: '未確認', yes: '扱う', no: '扱わない' };

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, children = []) => {
  const { dataset, ...rest } = props;
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(rest)) {
    if (value == null) continue;
    // aria-* や role は属性として付けないと効かない
    if (key.startsWith('aria-') || key === 'role') node.setAttribute(key, value);
    else node[key] = value;
  }
  Object.assign(node.dataset, dataset || {});
  node.append(...[].concat(children).filter((c) => c != null && c !== false));
  return node;
};

// 並び順などはこの Mac のブラウザに覚えておく（無くても動く）
const prefs = (() => {
  try { return JSON.parse(localStorage.getItem('kanri.prefs2') || '{}'); } catch { return {}; }
})();
function savePref(key, value) {
  prefs[key] = value;
  try { localStorage.setItem('kanri.prefs2', JSON.stringify(prefs)); } catch { /* 保存できなくても困らない */ }
}

const state = {
  loaded: false,
  apps: [], accounts: [], settings: { scanRoots: [], downloadDir: '' }, github: { accounts: {} }, version: {}, platform: '',
  search: '', filter: 'all', account: '', sort: prefs.sort || 'updated', group: prefs.group ?? true, collapsed: new Set(prefs.collapsed || []), showArchived: false,
  inline: null, // 一覧の上で書き直している行 { id, node }
  classify: null, // まとめて分類の途中 { names, choice }
  detailId: null, detailTab: 'notes', editing: null, savingId: null, loginFor: '', hiddenBanners: new Set(),
};

// ---------- 通信 ----------
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('kanri の本体につながりません。kanri を終了して、開き直してください');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `うまくいきませんでした（${res.status}）`), { status: res.status, needLogin: data.needLogin });
  return data;
}
const post = (path, body = {}) => api(path, { method: 'POST', body });

let toastTimer;
function toast(message, isError = false) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('is-error', isError);
  node.hidden = false;
  // 設定などの画面を開いていても、その裏に隠れずに一番手前に出す
  if (node.showPopover) {
    if (node.matches(':popover-open')) node.hidePopover();
    node.showPopover();
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (node.hidePopover && node.matches(':popover-open')) node.hidePopover();
    node.hidden = true;
  }, isError ? 7000 : 4000);
}
const guard = (fn) => async (...args) => {
  try { await fn(...args); } catch (err) { toast(err.message, true); }
};

// フォームの送信：その間はボタンを押せなくし、失敗の理由はフォームの中に出す
function onSubmit(formSel, errorSel, busyLabel, fn) {
  const form = $(formSel);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = form.querySelector('[type="submit"]');
    const label = button.textContent;
    const error = $(errorSel);
    error.hidden = true;
    button.disabled = true;
    button.textContent = busyLabel;
    try {
      await fn(form);
    } catch (err) {
      if (err.needLogin) { form.closest('dialog')?.close(); openLogin(err.needLogin); }
      else { error.textContent = err.message; error.hidden = false; }
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });
}

// ---------- 表示のもと ----------
function relativeTime(iso) {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!iso || !Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'たった今';
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  const days = Math.round(hours / 24);
  if (days < 31) return `${days}日前`;
  const months = Math.round(days / 30.4);
  return months < 12 ? `${months}か月前` : `${Math.floor(days / 365) || 1}年前`;
}
const dateText = (iso) => (iso ? new Date(iso).toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' }) : '');
const dateTimeText = (iso) => new Date(iso).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
const ms = (iso) => (iso ? new Date(iso).getTime() || 0 : 0);

const repoKey = (app) => /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(app.github || app.git?.githubUrl || '')?.[1] || '';
const ownerOf = (app) => repoKey(app).split('/')[0];
// 最終更新：GitHub と、この Mac の記録の新しい方
const updatedAt = (app) => [app.githubPushedAt, app.git?.lastCommit?.date].sort((a, b) => ms(b) - ms(a))[0] || null;
// kanri の設定ファイルだけの変更は「変更あり」と数えない
const hasChanges = ({ git = {} }) => git.unpushed > 0
  || (git.dirtyCount > 0 && !(git.dirtyCount === 1 && git.dirtyFiles?.[0] === 'kanri.json'));
// アカウントを外したら、この Mac に無いものは一覧からも消す（入れ直せば戻る）
const isListed = (app) => app.repoPath || state.accounts.some((a) => a.login.toLowerCase() === ownerOf(app).toLowerCase());

const FILTERS = {
  all: ['すべて', () => true],
  mac: ['この Mac にある', (app) => app.onThisMac],
  remote: ['まだ無い', (app) => !app.onThisMac],
};

function matches(app) {
  if (!FILTERS[state.filter][1](app)) return false;
  if (state.account && ownerOf(app).toLowerCase() !== state.account.toLowerCase()) return false;
  const q = state.search.trim().toLowerCase();
  return !q || [app.name, app.description, app.category, repoKey(app), ...(app.tags || [])].join(' ').toLowerCase().includes(q);
}

const byName = (a, b) => a.name.localeCompare(b.name, 'ja');
function sorted(apps) {
  const order = state.sort === 'name' ? byName : (a, b) => ms(updatedAt(b)) - ms(updatedAt(a)) || byName(a, b);
  return [...apps].sort((a, b) => b.pinned - a.pinned || order(a, b));
}

// この Mac での状態 [文, 見た目]
function stateOf(app) {
  const git = app.git || {};
  if (app.isSelf) return ['いま使っているこのアプリ', ''];
  if (!app.repoPath) return ['まだありません', ''];
  if (!app.onThisMac) return ['フォルダが見つかりません', 'is-warn'];
  if (app.runtime?.running) return ['起動中', 'is-ok'];
  if (git.behind > 0) return ['GitHub の方が新しい', 'is-news'];
  if (hasChanges(app)) return [git.remote ? '変更あり（GitHub に未保存）' : 'この Mac だけにある', 'is-warn'];
  if (!git.remote) return ['この Mac だけにある', ''];
  return ['ダウンロード済み', 'is-ok'];
}

// ---------- 一覧 ----------
function renderRow(app) {
  if (state.inline?.id === app.id) return state.inline.node;
  const git = app.git || {};
  const job = app.job;
  const busy = Boolean(job?.running);
  const [stateText, stateClass] = stateOf(app);
  const updated = updatedAt(app);

  const actions = [];
  const button = (label, onclick, { kind = '', title } = {}) => actions.push(el('button', {
    className: `btn ${kind}`, textContent: label, disabled: busy, title, onclick: guard(onclick),
  }));
  if (app.onThisMac) {
    if (app.runtime?.running) button('停止', () => act(app, 'stop'));
    else if (git.behind > 0) button('最新にする', () => startJob(app, 'pull'), { kind: 'btn-primary' });
    else if (hasChanges(app) && git.remote) button('保存', () => openSave(app), { title: 'この Mac で変えた内容を GitHub に送ります' });
    if (!app.isSelf) button('開く', () => startJob(app, 'launch'), { kind: 'btn-open' });
  } else if (app.github) {
    button('ダウンロード', () => startJob(app, 'download'), { kind: 'btn-primary btn-main' });
  } else {
    button('場所を直す', () => openEdit(app, { launch: true }), { kind: 'btn-main' });
  }
  actions.push(el('button', {
    className: 'btn btn-more', textContent: '⋯', 'aria-label': `${app.name} のほかの操作`, 'aria-haspopup': 'menu',
    onclick: (e) => openMenu(e.currentTarget, rowMenu(app)),
  }));

  // 失敗した理由や、気づいてほしいことは行の下に出す
  let note = null;
  if (job && !busy && job.error) {
    note = el('div', { className: 'app-note is-error' }, [
      el('p', { textContent: job.error }),
      job.needLogin && el('button', { className: 'btn', textContent: 'ログインする', onclick: () => openLogin(job.needLogin) }),
      job.showLog && el('button', { className: 'btn', textContent: '理由を見る', onclick: () => { state.detailTab = 'logs'; openDetail(app.id); } }),
      el('button', { className: 'btn', textContent: '閉じる', onclick: guard(async () => { await post(`/apps/${app.id}/dismiss`); await refresh(); }) }),
    ]);
  } else if (app.issues?.some((i) => i.code === 'manifest_broken')) {
    note = el('div', { className: 'app-note is-error' }, [el('p', { textContent: app.issues.find((i) => i.code === 'manifest_broken').message })]);
  } else if (git.newerBranch && !app.isSelf && !busy) {
    note = el('div', { className: 'app-note' }, [
      el('p', { className: 'hint', textContent: `GitHub に、より新しい作業中の版があります（${git.newerBranch.name}・${relativeTime(git.newerBranch.date)}）` }),
      el('button', { className: 'btn', textContent: 'この版に切り替える', onclick: guard(() => switchBranch(app)) }),
    ]);
  }

  const repo = repoKey(app);
  const shownRepo = state.accounts.length > 1 ? repo : repo.split('/')[1] || '';
  return el('article', { className: 'app-row', dataset: { id: app.id, repo } }, [
    el('div', {}, [
      el('div', { className: 'app-title' }, [
        app.pinned && el('span', { textContent: '★', title: '上に固定しています' }),
        el('button', { className: 'app-name', textContent: app.name, title: '詳細とメモを見る', onclick: () => openDetail(app.id) }),
        shownRepo && shownRepo !== app.name && el('span', { className: 'app-repo mono', textContent: shownRepo }),
        app.visibility === 'private' && el('span', { className: 'app-private', textContent: '非公開' }),
        !isGrouped() && app.category && el('span', { className: 'app-category', textContent: app.category }),
        el('button', { className: 'link app-rewrite', textContent: '書き直す', 'aria-label': `${app.name} の名前・説明・分類を書き直す`, onclick: () => openInline(app) }),
      ]),
      app.description
        ? el('p', { className: 'app-desc', textContent: app.description, title: app.description })
        : !(app.aboutPending && state.github.running) && el('p', { className: 'app-desc is-missing' }, [
          '説明がありません ', el('button', { className: 'link', textContent: '書く', 'aria-label': `${app.name} の説明を書く`, onclick: () => openInline(app, 'description') }),
        ]),
    ]),
    el('div', { className: 'app-updated', title: updated ? dateTimeText(updated) : '' }, updated
      ? [relativeTime(updated), el('small', { textContent: dateText(updated) })]
      : [el('span', { className: 'hint', textContent: '記録なし' })]),
    busy
      ? el('div', { className: 'app-state is-busy' }, [el('span', { className: 'spinner' }), job.message])
      : el('div', { className: `app-state ${stateClass}`, textContent: stateText }),
    el('div', { className: 'app-actions' }, actions),
    note,
  ]);
}

function rowMenu(app) {
  const item = (label, onclick) => ({ label, onclick: guard(onclick) });
  const github = app.github || app.git?.githubUrl;
  return [
    app.onThisMac && item('フォルダを開く', () => act(app, 'reveal')),
    github && { label: 'GitHub のページを見る', href: github },
    app.pagesUrl && { label: '公開ページを見る', href: app.pagesUrl },
    app.onThisMac && item('Claude Code で開く', () => openClaude(app)),
    app.git?.isRepo && hasChanges(app) && item(app.git.remote ? 'GitHub に保存…' : '変更を記録…', () => openSave(app)),
    '-',
    item('詳細とメモ', async () => openDetail(app.id)),
    item('名前・説明・分類を書き直す', async () => openInline(app)),
    item('くわしい設定…', async () => openEdit(app)),
    item(app.pinned ? '固定をやめる' : '上に固定する', () => patchApp(app.id, { pinned: !app.pinned })),
    app.status === 'archived'
      ? item('一覧に戻す', () => patchApp(app.id, { status: 'developing' }))
      : item('しまう（下にまとめる）', async () => {
        await patchApp(app.id, { status: 'archived' });
        toast(`「${app.name}」をしまいました。一覧のいちばん下から戻せます`);
      }),
  ].filter(Boolean);
}

// ---------- 一覧の上で書き直す ----------
const categories = () => [...new Set(state.apps.map((a) => a.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));

async function openInline(app, focus = 'name') {
  if (state.inline && !(await state.inline.save())) return; // 別の行に書きかけがあれば、先に保存する
  const field = (name, label, control) => el('label', { className: `inline-${name}` }, [el('span', { textContent: label }), control]);
  const name = el('input', { className: 'input', name: 'name', value: app.name, autocomplete: 'off' });
  const description = el('textarea', { className: 'input', name: 'description', value: app.description, rows: 2, placeholder: '何をするものか、ひとことで' });
  const category = el('input', { className: 'input', name: 'category', value: app.category, autocomplete: 'off', placeholder: '例: 給与' });
  const known = categories();
  const error = el('p', { className: 'form-error', hidden: true });
  const github = app.github || app.git?.githubUrl;
  const form = el('form', { className: 'inline-form' }, [
    field('name', '名前', name),
    field('category', '分類', category),
    known.length > 0 && el('div', { className: 'chips inline-chips' }, known.map((c) => el('button', {
      type: 'button', className: 'chip', textContent: c, onclick: () => { category.value = c; },
    }))),
    field('description', '説明', description),
    error,
    el('div', { className: 'inline-actions' }, [
      el('span', { className: 'hint' }, [
        `${repoKey(app).split('/')[1] || ''}　`,
        github && el('a', { className: 'link', href: github, target: '_blank', rel: 'noreferrer', textContent: 'GitHub で中身を見る' }),
      ]),
      el('span', { className: 'hint', textContent: '名前や説明を空にすると、自動のものに戻ります' }),
      el('span', { className: 'spacer' }),
      el('button', { type: 'button', className: 'btn', textContent: 'やめる', onclick: closeInline }),
      el('button', { className: 'btn btn-primary', textContent: '保存' }),
    ]),
  ]);
  const save = async () => {
    // 変えた項目だけ送る（自動で出ているものを、そのまま「自分で決めた」ことにしないため）
    const body = Object.fromEntries([name, description, category]
      .filter((input) => input.value.trim() !== String(app[input.name] || '').trim()).map((input) => [input.name, input.value.trim()]));
    try {
      if (Object.keys(body).length) await api(`/apps/${app.id}`, { method: 'PATCH', body });
      await refresh(); // 先に読み直す（閉じてからだと、一瞬だけ古い名前が見える）
      closeInline();
      return true;
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      return false;
    }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  form.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 日本語の変換中の Enter・Esc では何もしない（Safari は 229 で知らせる）
    if (e.key === 'Escape') { e.stopPropagation(); closeInline(); }
    // 説明の欄でも Enter で保存する
    if (e.key === 'Enter' && e.target === description && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
  });
  state.inline = { id: app.id, save, node: el('article', { className: 'app-row is-editing', dataset: { id: app.id, repo: repoKey(app) } }, [form]) };
  renderList();
  const target = focus === 'description' ? description : name;
  target.focus();
  target.select();
}

function closeInline() {
  const id = state.inline?.id;
  state.inline = null;
  renderList();
  $(`.app-row[data-id="${id}"] .app-rewrite`)?.focus({ preventScroll: true });
}

// ---------- 分類ごとにまとめる ----------
const UNSORTED = 'まだ分類していないもの';
const isGrouped = () => state.group && state.apps.some((a) => isListed(a) && a.status !== 'archived' && a.category);

function renderGroups(apps) {
  const groups = new Map();
  const add = (key, app) => groups.set(key, [...(groups.get(key) || []), app]);
  for (const app of apps) add(app.pinned ? '★ 固定' : app.category || UNSORTED, app);
  // 見出しの順番は動かさない（固定 → 五十音 → 未分類）。場所を覚えられるようにするため。
  const rank = (key) => (key === '★ 固定' ? 0 : key === UNSORTED ? 2 : 1);
  return [...groups].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b, 'ja')).flatMap(([key, members]) => {
    // 探しているときは、畳んだ中も見せる
    const open = !state.collapsed.has(key) || Boolean(state.search.trim());
    return [el('button', {
      className: 'group-head', 'aria-expanded': String(open), dataset: { group: key },
      onclick: () => {
        if (!state.collapsed.delete(key)) state.collapsed.add(key);
        savePref('collapsed', [...state.collapsed]);
        renderList();
      },
    }, [el('span', { className: 'group-mark', textContent: open ? '▾' : '▸' }), el('b', { textContent: key }), el('span', { className: 'hint', textContent: `${members.length}件` })]),
    ...(open ? members.map(renderRow) : [])];
  });
}

// ---------- まとめて分類する ----------
function openClassify() {
  const apps = state.apps.filter((a) => isListed(a) && a.status !== 'archived');
  state.classify = { apps: [...apps].sort((a, b) => Boolean(a.category) - Boolean(b.category) || byName(a, b)), names: categories(), choice: new Map(apps.map((a) => [a.id, a.category || ''])) };
  $('#classify-name').value = '';
  $('#classify-error').hidden = true;
  renderClassify();
  $('#classify-dialog').showModal();
  if (state.classify.names.length) $('#classify-list').querySelector('button')?.focus();
}

function renderClassify() {
  const { apps, names, choice } = state.classify;
  const scroll = $('#classify-list').scrollTop;
  $('#classify-list').replaceChildren(...apps.map((app) => el('li', { dataset: { id: app.id } }, [
    el('div', {}, [el('b', { textContent: app.name }), app.description && el('p', { className: 'hint', textContent: app.description })]),
    el('div', { className: 'chips' }, names.length
      ? names.map((name) => el('button', {
        type: 'button', className: 'chip', textContent: name, 'aria-pressed': String(choice.get(app.id) === name),
        // もう一度押すと外れる
        onclick: () => { choice.set(app.id, choice.get(app.id) === name ? '' : name); renderClassify(); },
      }))
      : [el('span', { className: 'hint', textContent: '上で分類を作ると、ここで選べます' })]),
  ])));
  $('#classify-list').scrollTop = scroll;
  const rest = [...choice.values()].filter((c) => !c).length;
  $('#classify-rest').textContent = rest ? `まだ分類していないもの ${rest}件` : 'すべて分類しました';
}

function renderList() {
  const listed = state.apps.filter(isListed);
  const active = listed.filter((a) => a.status !== 'archived');
  const visible = sorted(active.filter(matches));
  const archived = sorted(listed.filter((a) => a.status === 'archived' && matches(a)));

  $('#filters').replaceChildren(...Object.entries(FILTERS).map(([key, [label, test]]) => el('button', {
    className: 'segment', textContent: `${label} ${active.filter(test).length}`, 'aria-pressed': String(state.filter === key),
    onclick: () => { state.filter = key; render(); },
  })));

  const hasCategories = active.some((a) => a.category);
  $('#group-toggle').hidden = !hasCategories;
  $('#group').checked = state.group;

  // 書いている最中の行を作り直すと、日本語の変換が途切れてしまう。ほかの行だけを入れ替える。
  if (state.inline?.node.contains(document.activeElement)) {
    for (const node of $('#list').querySelectorAll('.app-row')) {
      const app = state.apps.find((a) => a.id === node.dataset.id);
      if (node !== state.inline.node && app) node.replaceWith(renderRow(app));
    }
    return;
  }

  const rows = visible.length
    ? [el('div', { className: 'list-head', 'aria-hidden': 'true' }, ['名前', '最終更新', 'この Mac', ''].map((t) => el('span', { textContent: t }))),
      ...(isGrouped() ? renderGroups(visible) : visible.map(renderRow))]
    : [el('p', {
      className: 'list-empty',
      textContent: active.length ? '条件に合うものがありません。'
        : state.github.running ? 'GitHub から読み込んでいます…'
          : 'まだ何もありません。GitHub にリポジトリがあれば「GitHub を確認」で出てきます。',
    })];
  if (archived.length) {
    rows.push(el('button', {
      className: 'archived-head', 'aria-expanded': String(state.showArchived),
      textContent: `${state.showArchived ? '▾' : '▸'} しまったもの ${archived.length}件`,
      onclick: () => { state.showArchived = !state.showArchived; render(); },
    }));
    if (state.showArchived) rows.push(...archived.map(renderRow));
  }
  $('#list').replaceChildren(...rows);

  const owners = [...new Set(active.map(ownerOf).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const select = $('#account-filter');
  select.hidden = owners.length < 2;
  if (!owners.includes(state.account)) state.account = '';
  select.replaceChildren(el('option', { value: '', textContent: '全アカウント' }), ...owners.map((o) => el('option', { value: o, textContent: `@${o}` })));
  select.value = state.account;

  $('#list-foot').replaceChildren(
    el('span', { textContent: `ダウンロード先: ${state.settings.downloadDirShort || ''}` }),
    el('button', { className: 'link', textContent: 'フォルダを開く', onclick: guard(() => post('/open-download-dir')) }),
  );
}

// 上の帯とお知らせ
function renderStatus() {
  const results = state.accounts.map((a) => [a.login, state.github.accounts?.[a.login]]);
  const { running, lastRunAt, lastOkAt } = state.github;
  const failed = results.some(([, r]) => r?.error);
  $('#sync-status').replaceChildren(...(running
    ? [el('span', { className: 'spinner' }), 'GitHub を確認しています…']
    : failed ? [lastOkAt ? `最後に GitHub を確認できたのは ${relativeTime(lastOkAt)}` : 'GitHub をまだ確認できていません']
      : lastRunAt ? [`GitHub を確認: ${relativeTime(lastRunAt)}`] : []));
  $('#btn-sync').disabled = Boolean(state.github.running);

  const banners = [];
  const banner = (key, kind, message, label, onclick, closable = true) => {
    if (state.hiddenBanners.has(key) || prefs[`hide:${key}`]) return;
    banners.push(el('div', { className: `banner ${kind}`, dataset: { key } }, [
      el('p', { textContent: message }),
      label && el('button', { className: 'btn', textContent: label, onclick: guard(onclick) }),
      closable && el('button', {
        className: 'btn btn-quiet', textContent: '閉じる',
        onclick: () => { state.hiddenBanners.add(key); if (key.startsWith('public:')) savePref(`hide:${key}`, true); render(); },
      }),
    ]));
  };
  if (state.version.restartNeeded) banner('restart', 'is-warn', 'kanri の新しい版が入っています。再起動すると切り替わります。', '再起動する', restart, false);
  else if (state.version.updateAvailable) banner('update', '', 'kanri の新しい版があります。', '更新する', updateSelf);
  for (const [login, r] of results) {
    if (!r) continue;
    if (r.error) banner(`error:${login}:${r.at}`, 'is-error', `@${login}: ${r.error}`, 'もう一度確認', syncNow);
    else if (r.expired) banner(`expired:${login}`, 'is-warn', `@${login} のログインの期限が切れました。公開しているものだけ最新です。`, 'ログインする', () => openLogin(login));
    else if (!r.withPrivate) banner(`public:${login}`, '', `@${login} は公開しているものだけ表示しています。非公開のものも出すにはログインしてください。`, 'ログインする', () => openLogin(login));
  }
  $('#banners').replaceChildren(...banners);
}

function render() {
  const started = state.accounts.length > 0 || state.apps.some((a) => a.repoPath);
  $('#welcome').hidden = started || !state.loaded;
  $('#main').hidden = !started;
  $('#topbar-actions').hidden = !started;
  if (!started && state.github.suggestedLogin && !$('#connect-login').value && document.activeElement !== $('#connect-login')) {
    $('#connect-login').value = state.github.suggestedLogin;
  }
  if (started) { renderStatus(); renderList(); }
  renderDetail();
  if ($('#settings-dialog').open) renderSettings();
}

// ---------- 読み直し ----------
const myJobs = new Map(); // この画面から始めた処理 appId -> seq。終わったら一度だけ知らせる
let lastSnapshot = '';

async function refresh() {
  const next = await api('/state');
  Object.assign(state, next, { loaded: true });
  for (const app of state.apps) {
    const seq = myJobs.get(app.id);
    if (!seq || !app.job || app.job.seq < seq || app.job.running) continue;
    myJobs.delete(app.id);
    if (app.job.result) toast(app.job.result);
  }
  // 変わっていないのに作り直すと、押している途中のボタンや選択が外れてしまう
  const snapshot = JSON.stringify(next) + Math.floor(Date.now() / 60000);
  if (snapshot !== lastSnapshot) { lastSnapshot = snapshot; render(); }
}

const isBusy = () => state.github.running || state.apps.some((a) => a.job?.running);
let polling = true;
async function poll() {
  if (!polling) return;
  if (!document.hidden) {
    await refresh().catch(() => {});
    if (state.detailId && state.detailTab === 'logs') await renderLogs().catch(() => {});
  }
  setTimeout(poll, isBusy() ? 700 : 5000);
}

async function startJob(app, kind) {
  const { job } = await post(`/apps/${app.id}/${kind}`);
  myJobs.set(app.id, job.seq);
  app.job = { ...job, running: true }; // 返事を待たずに「ダウンロード中…」を出す
  render();
  watchUntilDone();
}
// ふだんの読み直し（5秒ごと）を待たずに、終わるまで細かく見にいく
let watching = false;
async function watchUntilDone() {
  if (watching) return;
  watching = true;
  do {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await refresh().catch(() => {});
  } while (isBusy());
  watching = false;
}

const act = async (app, action) => { await post(`/apps/${app.id}/${action}`); await refresh(); };
async function patchApp(id, patch) {
  await api(`/apps/${id}`, { method: 'PATCH', body: patch });
  await refresh();
}

async function syncNow() {
  const before = new Set(state.apps.map((a) => a.id));
  state.github.running = true;
  state.hiddenBanners.clear();
  render();
  await post('/github/sync');
  await refresh();
  const added = state.apps.filter((a) => !before.has(a.id)).length;
  const failed = Object.values(state.github.accounts).some((r) => r.error);
  const behind = state.apps.filter((a) => a.git?.behind > 0).length;
  if (!failed) toast(added ? `新しいものが ${added}件ありました` : behind ? `GitHub の方が新しいものが ${behind}件あります` : 'GitHub を確認しました。新しい変更はありません');
}

async function connect(login) {
  const result = await post('/connect', { login });
  state.hiddenBanners.clear();
  await refresh();
  watchUntilDone();
  return result.login;
}

async function switchBranch(app) {
  const { branch } = await post(`/apps/${app.id}/switch`);
  toast(`「${app.name}」を ${branch} に切り替えました`);
  await refresh();
}

// ---------- kanri の更新 ----------
async function updateSelf() {
  toast('kanri を更新しています…');
  const result = await post('/self-update');
  if (result.restartNeeded) await restart();
  else { await refresh(); toast('kanri は最新です'); }
}

async function restart() {
  const running = state.apps.filter((a) => a.runtime?.running).map((a) => a.name);
  if (running.length && !window.confirm(`再起動すると、起動中のアプリも停止します。\n${running.join('、')}`)) return;
  polling = false;
  const { pid } = await api('/health');
  await post('/restart');
  toast('kanri を再起動しています…');
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const health = await api('/health').catch(() => null);
    if (health && health.pid !== pid) { location.reload(); return; }
  }
  throw new Error('再起動できませんでした。kanri を終了して、開き直してください');
}

// ---------- メニュー ----------
let menuAnchor = null;
function openMenu(anchor, items) {
  const menu = $('#menu');
  if (menuAnchor === anchor && !menu.hidden) return closeMenu();
  menuAnchor = anchor;
  menu.replaceChildren(...items.map((item) => {
    if (item === '-') return el('hr');
    const onclick = () => { closeMenu(); item.onclick?.(); };
    return item.href
      ? el('a', { role: 'menuitem', textContent: item.label, href: item.href, target: '_blank', rel: 'noreferrer', onclick })
      : el('button', { role: 'menuitem', textContent: item.label, onclick });
  }));
  menu.hidden = false;
  const box = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = menu;
  menu.style.left = `${Math.max(8, Math.min(box.right - w, innerWidth - w - 8))}px`;
  menu.style.top = `${box.bottom + 4 + h > innerHeight - 8 ? Math.max(8, box.top - h - 4) : box.bottom + 4}px`;
  menu.querySelector('button, a')?.focus({ preventScroll: true });
}
function closeMenu() {
  $('#menu').hidden = true;
  menuAnchor = null;
}

// ---------- ログイン ----------
function openLogin(login = '') {
  state.loginFor = login;
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  $('#login-title').textContent = login ? `GitHub に @${login} でログイン` : 'GitHub にログイン';
  $('#login-who').textContent = login ? `ブラウザの GitHub も @${login} になっているか確かめてください。` : '';
  $('#login-token').value = '';
  $('#login-error').hidden = true;
  $('#login-dialog').showModal();
}

// ---------- 設定 ----------
function renderSettings() {
  $('#settings-accounts').replaceChildren(...state.accounts.map(({ login }) => {
    const r = state.github.accounts?.[login];
    const text = !r ? (state.github.running ? '確認しています…' : 'まだ確認していません')
      : r.error ? r.error
        : `${r.count}件・${r.withPrivate ? 'ログイン済み（非公開も表示）' : r.expired ? 'ログインの期限切れ' : '公開のものだけ'}`;
    return el('li', {}, [
      el('span', {}, [el('b', { textContent: `@${login}` }), el('small', { textContent: text })]),
      !(r?.withPrivate) && el('button', { className: 'btn', textContent: 'ログイン', onclick: () => openLogin(login) }),
      el('button', {
        className: 'btn', textContent: '外す',
        onclick: guard(async () => {
          if (!window.confirm(`@${login} を外します。\nダウンロード済みのフォルダはそのまま残ります。`)) return;
          await api(`/accounts/${login}`, { method: 'DELETE' });
          await refresh();
        }),
      }),
    ]);
  }));
  const dir = $('#download-dir');
  if (document.activeElement !== dir) dir.value = state.settings.downloadDirShort || '';
  $('#btn-choose-download').hidden = state.platform !== 'darwin';
  $('#app-version').textContent = state.version.running || '';
  $('#btn-self-update').textContent = state.version.restartNeeded ? '再起動する' : '最新版にする';

  $('#settings-roots').replaceChildren(...state.settings.scanRoots.map((root) => el('li', {}, [
    el('span', { className: 'mono', textContent: root }),
    root !== state.settings.downloadDir && el('button', {
      className: 'btn', textContent: 'やめる',
      onclick: guard(async () => {
        await api('/settings', { method: 'PATCH', body: { scanRoots: state.settings.scanRoots.filter((r) => r !== root) } });
        await refresh();
      }),
    }),
  ])));

  const box = $('#settings-identities');
  if (!box.contains(document.activeElement)) {
    box.replaceChildren(...state.accounts.map((account) => {
      const form = el('form', { className: 'identity' }, [
        el('b', { textContent: `@${account.login}` }),
        el('input', { className: 'input', name: 'name', value: account.name, 'aria-label': '名前', required: true }),
        el('input', { className: 'input', name: 'email', type: 'email', value: account.email, 'aria-label': 'メール', required: true }),
        el('button', { className: 'btn', textContent: '変更' }),
      ]);
      form.addEventListener('submit', guard(async (e) => {
        e.preventDefault();
        const edited = { login: account.login, name: form.elements.name.value, email: form.elements.email.value };
        await api('/settings', { method: 'PATCH', body: { accounts: state.accounts.map((a) => (a.login === account.login ? edited : a)) } });
        await refresh();
        toast('変更しました');
      }));
      return form;
    }));
  }
}

async function chooseInto(inputSel) {
  const { path } = await post('/choose-folder');
  if (path) $(inputSel).value = path;
}

// ---------- 追加 ----------
function openCreate() {
  $('#create-form').reset();
  $('#create-error').hidden = true;
  $('#c-account').replaceChildren(...state.accounts.map((a) => el('option', { value: a.login, textContent: `@${a.login}` })));
  $('#c-account-field').hidden = state.accounts.length < 2;
  $('#c-open-claude-label').hidden = state.platform !== 'darwin';
  $('#create-dialog').showModal();
}
function openSimple(dialogSel, formSel, errorSel) {
  $(formSel).reset();
  $(errorSel).hidden = true;
  $(dialogSel).showModal();
}

// ---------- GitHub に保存 ----------
async function openSave(app) {
  const info = await api(`/apps/${app.id}/changes`);
  state.savingId = app.id;
  const { files, remote, unpushed } = info;
  $('#save-title').textContent = remote ? `「${app.name}」を GitHub に保存` : `「${app.name}」の変更を記録`;
  $('#save-summary').textContent = files.length
    ? `${files.length}件のファイルが変わっています。`
    : unpushed ? 'この Mac に記録済みの変更を GitHub に送ります。' : '変更はありません。';
  const labels = { '??': '新しい', A: '新しい', M: '変更', D: '削除', R: '名前変更' };
  $('#save-files').replaceChildren(
    ...files.slice(0, 50).map((f) => el('li', {}, [el('span', { className: 'file-state', textContent: labels[f.state] || f.state }), f.file])),
    ...(files.length > 50 ? [el('li', { textContent: `…ほか ${files.length - 50}件` })] : []),
  );
  $('#s-message').value = '';
  $('#s-message-field').hidden = !files.length;
  $('#save-error').hidden = true;
  $('#btn-run-save').disabled = !files.length && !unpushed;
  $('#save-dialog').showModal();
}

async function openClaude(app) {
  try {
    await post(`/apps/${app.id}/claude`);
    toast('ターミナルで Claude Code を開きました');
  } catch {
    const command = `cd "${app.repoPath}" && claude`;
    await navigator.clipboard.writeText(command);
    toast('コマンドをコピーしました。ターミナルに貼り付けて実行してください');
  }
}

// ---------- くわしい設定 ----------
const FORM_FIELDS = ['repoPath', 'startCommand', 'port', 'status', 'url', 'github', 'tags', 'business', 'users', 'personalInfo', 'dataLocation'];

function openEdit(app, { launch = false } = {}) {
  const form = $('#edit-form');
  $('#edit-title').textContent = `「${app.name}」のくわしい設定`;
  const original = {};
  for (const field of FORM_FIELDS) {
    const value = app[field];
    original[field] = Array.isArray(value) ? value.join(', ') : value == null ? '' : String(value);
    form.elements[field].value = original[field];
  }
  // 開いた時点の値を覚えておき、変えた項目だけ送る（開いている間に変わった項目を古い値で上書きしないため）
  state.editing = { id: app.id, name: app.name, original };
  $('#edit-launch').open = launch;
  $('#edit-ledger').open = false;
  $('#edit-error').hidden = true;
  $('#edit-dialog').showModal();
}

// ---------- 詳細とメモ ----------
function openDetail(id) {
  state.detailId = id;
  renderDetail();
}
const detailApp = () => state.apps.find((a) => a.id === state.detailId);

function renderDetail() {
  const app = detailApp();
  $('#detail').hidden = !app;
  if (!app) return;
  $('#detail-name').textContent = app.name;
  const git = app.git || {};
  const facts = [
    ['説明', app.description],
    ['最終更新', updatedAt(app) && dateTimeText(updatedAt(app))],
    ['最後の変更', git.lastCommit?.subject],
    ['GitHub', repoKey(app)],
    ['フォルダ', app.repoPath],
    ['ブランチ', git.branch],
  ].filter(([, value]) => value);
  $('#detail-facts').replaceChildren(...facts.flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v })]));
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === state.detailTab));
  for (const panel of document.querySelectorAll('.tab-panel')) panel.hidden = panel.dataset.panel !== state.detailTab;

  const todos = app.todos || [];
  $('#todo-list').replaceChildren(...todos.map((todo) => el('li', {}, [
    el('input', {
      type: 'checkbox', checked: todo.done, 'aria-label': todo.text,
      onchange: guard((e) => patchApp(app.id, { todos: todos.map((t) => (t.id === todo.id ? { ...t, done: e.target.checked } : t)) })),
    }),
    el('span', { className: todo.done ? 'is-done' : '', textContent: todo.text }),
    el('button', { className: 'btn', textContent: '消す', onclick: guard(() => patchApp(app.id, { todos: todos.filter((t) => t.id !== todo.id) })) }),
  ])));
  const notes = $('#notes-input');
  if (document.activeElement !== notes || notes.dataset.app !== app.id) notes.value = app.notes || '';
  notes.dataset.app = app.id;
  if (state.detailTab === 'logs') renderLogs().catch(() => {});
  if (state.detailTab === 'history') renderHistory(app).catch((err) => toast(err.message, true));
}

async function renderLogs() {
  const id = state.detailId;
  const { logs, runtime } = await api(`/apps/${id}/logs`);
  if (id !== state.detailId) return;
  const view = $('#log-view');
  const atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 30;
  view.replaceChildren(...logs.map((l) => el('div', { className: l.stream, textContent: l.line })));
  $('#log-status').textContent = runtime.running ? `起動中（${relativeTime(runtime.startedAt)}から）`
    : runtime.startedAt ? '止まっています' : 'まだ起動していません。';
  if (atBottom) view.scrollTop = view.scrollHeight;
}

function historyValue(field, value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '（なし）';
  if (field === 'status') return STATUS_LABELS[value] || value;
  if (field === 'personalInfo') return PERSONAL_INFO_LABELS[value] || value;
  return Array.isArray(value) ? value.join('、') : String(value);
}

async function renderHistory(app) {
  const { history } = await api(`/apps/${app.id}/history`);
  const entries = history
    .map((entry) => ({ ...entry, changes: Object.entries(entry.changes || {}).filter(([field]) => field in FIELD_LABELS) }))
    .filter((entry) => entry.action !== 'update' || entry.changes.length);
  $('#history-list').replaceChildren(...entries.map((entry) => el('li', {}, [
    el('div', { className: 'hint', textContent: `${dateTimeText(entry.at)}${entry.action === 'add' ? '　一覧に載せました' : ''}` }),
    ...entry.changes.map(([field, [before, after]]) => el('div', { className: 'history-change' }, [
      el('span', { textContent: `${FIELD_LABELS[field]}: ${historyValue(field, before)} → ${historyValue(field, after)}` }),
      el('button', {
        className: 'btn', textContent: '元に戻す',
        onclick: guard(async () => {
          if (!window.confirm(`「${FIELD_LABELS[field]}」を次の内容に戻します。\n${historyValue(field, before)}`)) return;
          await patchApp(app.id, { [field]: before ?? '' });
          toast(`${FIELD_LABELS[field]} を元に戻しました`);
        }),
      }),
    ])),
  ])));
  if (!entries.length) $('#history-list').replaceChildren(el('li', { className: 'hint', textContent: 'まだ変更はありません。' }));
}

// ---------- ボタンや入力欄をつなぐ ----------
$('#f-status').replaceChildren(...Object.entries(STATUS_LABELS).map(([value, label]) => el('option', { value, textContent: label })));
$('#sort').value = state.sort;
$('#search').addEventListener('input', (e) => { state.search = e.target.value; render(); });
$('#group').addEventListener('change', (e) => { state.group = e.target.checked; savePref('group', state.group); render(); });
$('#btn-classify').addEventListener('click', openClassify);
$('#classify-new').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#classify-name').value.trim();
  if (!name) return;
  if (!state.classify.names.includes(name)) state.classify.names.push(name);
  $('#classify-name').value = '';
  renderClassify();
});
$('#btn-run-classify').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  const { apps, choice } = state.classify;
  const changed = apps.filter((a) => choice.get(a.id) !== (a.category || ''));
  try {
    for (const app of changed) await api(`/apps/${app.id}`, { method: 'PATCH', body: { category: choice.get(app.id) } });
    $('#classify-dialog').close();
    if (changed.length) { state.group = true; savePref('group', true); toast(`${changed.length}件を分類しました`); }
    await refresh();
  } catch (err) {
    $('#classify-error').textContent = err.message;
    $('#classify-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});
$('#sort').addEventListener('change', (e) => { state.sort = e.target.value; savePref('sort', state.sort); render(); });
$('#account-filter').addEventListener('change', (e) => { state.account = e.target.value; render(); });
$('#btn-sync').addEventListener('click', guard(syncNow));
$('#btn-add').addEventListener('click', (e) => openMenu(e.currentTarget, [
  { label: '新しいアプリを作る…', onclick: openCreate },
  { label: 'URL からダウンロード…', onclick: () => openSimple('#clone-dialog', '#clone-form', '#clone-error') },
  {
    label: 'この Mac のフォルダを追加…',
    onclick: () => {
      openSimple('#folder-dialog', '#folder-form', '#folder-error');
      $('#btn-choose-folder').hidden = state.platform !== 'darwin';
    },
  },
]));
$('#btn-settings').addEventListener('click', () => { renderSettings(); $('#settings-dialog').showModal(); });
$('#btn-choose-folder').addEventListener('click', guard(() => chooseInto('#folder-path')));
$('#btn-choose-download').addEventListener('click', guard(() => chooseInto('#download-dir')));
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close());

document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#menu') && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu();
});
addEventListener('scroll', closeMenu, { passive: true });
addEventListener('resize', closeMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#menu').hidden) { const anchor = menuAnchor; closeMenu(); anchor?.focus(); return; }
    if (state.detailId && !document.querySelector('dialog[open]')) { state.detailId = null; renderDetail(); }
  }
  if (!$('#menu').hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    const items = [...$('#menu').querySelectorAll('button, a')];
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
  }
});

onSubmit('#connect-form', '#connect-error', '読み込んでいます…', () => connect($('#connect-login').value));
onSubmit('#account-form', '#account-error', '確認しています…', async (form) => {
  const login = await connect($('#account-login').value);
  form.reset();
  toast(`@${login} を追加しました`);
});
onSubmit('#login-form', '#login-error', '確かめています…', async () => {
  const { login } = await post('/login', { token: $('#login-token').value, login: state.loginFor || undefined });
  $('#login-token').value = '';
  $('#login-dialog').close();
  toast(`@${login} でログインしました。非公開のものも読み込みます`);
  await refresh();
  watchUntilDone();
});
$('#login-dialog').addEventListener('close', () => { $('#login-token').value = ''; });
onSubmit('#download-dir-form', '#download-dir-error', '変更中…', async () => {
  await api('/settings', { method: 'PATCH', body: { downloadDir: $('#download-dir').value } });
  $('#download-dir').blur();
  await refresh();
  toast('ダウンロード先を変更しました。すでにあるフォルダは動かしていません');
});
onSubmit('#clone-form', '#clone-error', 'ダウンロード中…', async () => {
  const { app } = await post('/clone', { url: $('#g-url').value });
  $('#clone-dialog').close();
  await refresh();
  toast(`「${app.name}」をダウンロードしました`);
});
onSubmit('#folder-form', '#folder-error', '探しています…', async () => {
  const { found } = await post('/add-folder', { path: $('#folder-path').value });
  if (!found) throw new Error('その中に、git で管理しているアプリは見つかりませんでした。今後この中にできたものは自動で出てきます');
  $('#folder-dialog').close();
  await refresh();
  toast(`${found}件を一覧に載せました`);
});
onSubmit('#create-form', '#create-error', '作っています…', async (form) => {
  const { app } = await post('/create', {
    name: form.elements.name.value, description: form.elements.description.value, kind: 'html',
    account: $('#c-account').value, openClaude: state.platform === 'darwin' && $('#c-open-claude').checked,
  });
  $('#create-dialog').close();
  await refresh();
  toast(`「${app.name}」を作りました`);
});
onSubmit('#save-form', '#save-error', '送っています…', async () => {
  const app = state.apps.find((a) => a.id === state.savingId);
  const result = await post(`/apps/${app.id}/save`, { message: $('#s-message').value });
  $('#save-dialog').close();
  await refresh();
  toast(result.pushed ? `「${app.name}」を GitHub に保存しました` : result.note || '変更を記録しました');
});
onSubmit('#edit-form', '#edit-error', '保存中…', async (form) => {
  const { id, original } = state.editing;
  const body = Object.fromEntries(FORM_FIELDS.map((f) => [f, form.elements[f].value]).filter(([f, v]) => v.trim() !== original[f].trim()));
  if (Object.keys(body).length) await patchApp(id, { ...body, autoDetected: false });
  $('#edit-dialog').close();
  if (Object.keys(body).length) toast('変更しました');
});
$('#btn-delete').addEventListener('click', guard(async () => {
  const { id, name } = state.editing;
  if (!window.confirm(`「${name}」を一覧から外します。\nGitHub のものも、この Mac のフォルダも消えません。`)) return;
  await api(`/apps/${id}`, { method: 'DELETE' });
  $('#edit-dialog').close();
  if (state.detailId === id) state.detailId = null;
  await refresh();
  toast(`「${name}」を一覧から外しました`);
}));

$('#btn-self-update').addEventListener('click', guard(async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  try { await (state.version.restartNeeded ? restart() : updateSelf()); } finally { button.disabled = false; }
}));
$('#btn-quit').addEventListener('click', guard(async () => {
  const running = state.apps.filter((a) => a.runtime?.running).map((a) => a.name);
  if (running.length && !window.confirm(`kanri を終了すると、起動中のアプリも停止します。\n${running.join('、')}`)) return;
  await post('/shutdown');
  polling = false;
  // Mac アプリ版ならウインドウごと閉じる
  if (window.webkit?.messageHandlers?.kanri) { window.webkit.messageHandlers.kanri.postMessage('quit'); return; }
  document.body.replaceChildren(el('p', { className: 'list-empty', textContent: 'kanri を終了しました。このページは閉じてかまいません。' }));
}));

$('#detail-close').addEventListener('click', () => { state.detailId = null; renderDetail(); });
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => { state.detailTab = tab.dataset.tab; renderDetail(); });
$('#todo-form').addEventListener('submit', guard(async (e) => {
  e.preventDefault();
  const text = $('#todo-input').value.trim();
  const app = detailApp();
  if (!text || !app) return;
  $('#todo-input').value = '';
  await patchApp(app.id, { todos: [...(app.todos || []), { id: crypto.randomUUID(), text, done: false }] });
}));
let notesTimer;
$('#notes-input').addEventListener('input', (e) => {
  const { value, dataset: { app: id } } = e.target;
  $('#notes-status').textContent = '保存中…';
  clearTimeout(notesTimer);
  notesTimer = setTimeout(guard(async () => {
    await patchApp(id, { notes: value });
    $('#notes-status').textContent = '保存しました';
  }), 700);
});

poll();
