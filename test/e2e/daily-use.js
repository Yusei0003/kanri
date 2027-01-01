// ふだん使い：最新にする・ぶつかったとき・別ブランチ・複数アカウント・追加・更新と再起動
const { chromium } = require('playwright'); const fs = require('fs'); const { execSync } = require('child_process');
const W = process.env.W, H = W + '/h2'; let pass = 0, fail = 0; const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(c ? '  ok ' : '  NG ', n, c ? '' : x); };
const env = { PATH: process.env.PATH, HOME: H }; const sh = (c, cwd) => execSync(c, { env, cwd, encoding: 'utf8' }).trim();
const bump = (name, iso = new Date().toISOString()) => { const f = W + '/repos/db.json', d = JSON.parse(fs.readFileSync(f)); d.find((r) => r.name === name).x.pushed_at = iso; fs.writeFileSync(f, JSON.stringify(d)); };
const upstream = (name, file, text, branch = 'main') => { const c = `${W}/src/carol-${name}`; sh(`git checkout -q -B ${branch} origin/${branch} 2>/dev/null || git checkout -q -b ${branch}; echo '${text}' >> ${file}; git add -A; git commit -q -m 更新; git push -q -u origin ${branch}`, c); bump(name); };
(async () => {
  const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1180, height: 820 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' }); const p = await ctx.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (d) => d.accept()); p.setDefaultTimeout(9000);
  const row = (r) => p.locator(`.app-row[data-repo="${r}"]`); const btn = (r, t) => row(r).getByText(t, { exact: true }); const toast = (t) => p.locator('#toast', { hasText: t }).waitFor();
  const menu = async (r, label) => { await row(r).locator('.btn-more').click(); await p.locator('#menu').getByText(label, { exact: true }).click(); };
  const dl = async (r) => { await btn(r, 'ダウンロード').click(); await btn(r, '開く').waitFor(); };
  const D = H + '/Documents/GitHub';
  await p.goto('http://localhost:7821'); await p.fill('#connect-login', 'carol'); await p.keyboard.press('Enter'); await row('carol/dup').waitFor();
  fs.mkdirSync(D + '/dup', { recursive: true }); fs.writeFileSync(D + '/dup/mine.txt', '前からあるもの');
  await dl('carol/dup'); ok('同じ名前のフォルダがあっても重ねない', fs.readdirSync(D + '/dup').join() === 'mine.txt' && fs.existsSync(D + '/dup-carol/index.html'));
  for (const n of ['pullme', 'conflict', 'branchy']) await dl('carol/' + n);
  upstream('pullme', 'index.html', '<p>新しい</p>'); upstream('conflict', 'index.html', '<p>GitHub 側</p>'); upstream('branchy', 'index.html', '<p>作業中</p>', 'claude/new-work');
  fs.appendFileSync(D + '/conflict/index.html', '<p>Mac 側</p>');
  await p.click('#btn-sync'); await btn('carol/pullme', '最新にする').waitFor(); ok('GitHub の方が新しいと分かる', (await row('carol/pullme').textContent()).includes('GitHub の方が新しい'));
  ok('新しく更新したものが上に来る', ['carol/pullme', 'carol/conflict', 'carol/branchy'].includes(await p.locator('.app-row').first().getAttribute('data-repo')));
  await p.screenshot({ path: W + '/shots/b1-news.png' });
  await btn('carol/pullme', '最新にする').click(); await toast('最新にしました'); ok('最新になる', fs.readFileSync(D + '/pullme/index.html', 'utf8').includes('新しい'));
  await btn('carol/conflict', '最新にする').click(); await row('carol/conflict').locator('.is-error').waitFor(); ok('ぶつかるときは上書きしない', fs.readFileSync(D + '/conflict/index.html', 'utf8').includes('Mac 側') && (await row('carol/conflict').textContent()).includes('何も上書きしていません'));
  await menu('carol/conflict', 'GitHub に保存…'); await p.click('#btn-run-save'); await p.locator('#login-dialog[open]').waitFor(); await p.locator('#login-dialog [data-close]').click();
  ok('送れなくても変更は残る', fs.readFileSync(D + '/conflict/index.html', 'utf8').includes('Mac 側') && sh('git status --porcelain', D + '/conflict') === '');
  await btn('carol/branchy', 'この版に切り替える').click(); await toast('切り替えました'); ok('作業中の版に切り替わる', fs.readFileSync(D + '/branchy/index.html', 'utf8').includes('作業中'));
  await p.waitForTimeout(300); ok('切り替えたら案内が消える', await row('carol/branchy').locator('.app-note').count() === 0);
  // 2つ目のアカウントと、アカウントごとのログイン
  await p.click('#btn-settings'); await p.fill('#account-login', 'bob'); await p.click('#account-form button'); await toast('@bob を追加'); await p.screenshot({ path: W + '/shots/b2-settings.png' });
  await p.locator('#settings-accounts li', { hasText: '@carol' }).getByText('ログイン', { exact: true }).click(); await p.fill('#login-token', 'ghp_CAROLtoken0123456789abcd'); await p.click('#login-form [type=submit]'); await row('carol/priv').waitFor(); ok('ログインすると非公開が出る', true);
  await p.locator('.banner[data-key="public:bob"]').getByText('ログインする').click(); await p.fill('#login-token', 'ghp_BOBtoken000123456789abcd'); await p.click('#login-form [type=submit]'); await p.locator('.banner').waitFor({ state: 'detached' });
  await dl('bob/hello'); await dl('carol/priv');
  for (const [r, d] of [['bob/hello', 'hello'], ['carol/priv', 'priv']]) { fs.appendFileSync(`${D}/${d}/index.html`, '<p>変更</p>'); }
  await p.waitForTimeout(300); await p.click('#btn-sync');
  for (const [r, d] of [['bob/hello', 'hello'], ['carol/priv', 'priv']]) { await btn(r, '保存').waitFor({ timeout: 36000 }); await btn(r, '保存').click(); await p.click('#btn-run-save'); await toast('GitHub に保存しました'); await btn(r, '保存').waitFor({ state: 'detached' }); await p.waitForTimeout(200); }
  ok('2つのアカウントに、それぞれのログインで送れる', sh(`git -C ${W}/repos/bob/hello.git show main:index.html`).includes('変更') && sh(`git -C ${W}/repos/carol/priv.git log -1 --format=%ae main`) === '33+carol@users.noreply.github.com');
  // GitHub 側も進んでいるときの保存：ぶつからなければ自動で合わせて送る。ぶつかれば戻して知らせる
  await menu('carol/conflict', 'GitHub に保存…'); await p.click('#btn-run-save'); await p.locator('#save-error', { hasText: '消えていません' }).waitFor(); ok('ぶつかる保存は中止して元のまま', sh('git status -sb --porcelain', D + '/conflict').includes('main') && fs.readFileSync(D + '/conflict/index.html', 'utf8').includes('Mac 側')); await p.locator('#save-dialog [data-close]').click();
  upstream('pullme', 'other.txt', 'GitHub で足した'); fs.writeFileSync(D + '/pullme/mac.txt', 'Mac で足した'); await p.click('#btn-sync'); await btn('carol/pullme', '最新にする').waitFor(); await menu('carol/pullme', 'GitHub に保存…'); await p.click('#btn-run-save'); await toast('「pullme」を GitHub に保存しました');
  ok('ぶつからなければ両方の変更が残る', sh(`git -C ${W}/repos/carol/pullme.git ls-tree --name-only main`).split('\n').join() === 'index.html,mac.txt,other.txt' && fs.existsSync(D + '/pullme/other.txt'));
  await p.selectOption('#account-filter', 'bob'); ok('アカウントで絞れる', await p.locator('.app-row').count() === 1); await p.selectOption('#account-filter', '');
  // メモ・名前・しまう・外す
  await menu('carol/dup', '名前・説明・分類を書き直す'); await p.fill('.is-editing [name=name]', '日本語の名前'); await p.keyboard.press('Enter'); await p.locator('.app-name', { hasText: '日本語の名前' }).waitFor(); ok('名前を変えたら kanri.json に残る', JSON.parse(fs.readFileSync(D + '/dup-carol/kanri.json')).name === '日本語の名前');
  await p.locator('.app-name', { hasText: '日本語の名前' }).click(); await p.fill('#notes-input', 'メモです'); await p.locator('#notes-status', { hasText: '保存しました' }).waitFor(); await p.screenshot({ path: W + '/shots/b3-detail.png' });
  for (const t of ['todos', 'logs', 'history']) await p.click(`[data-tab=${t}]`); await p.locator('#history-list', { hasText: '日本語の名前' }).waitFor(); await p.keyboard.press('Escape'); ok('詳細が開いて閉じる', await p.locator('#detail').isHidden());
  await menu('carol/gone', 'しまう（下にまとめる）'); await p.locator('.archived-head').click(); await menu('carol/gone', '一覧に戻す'); await p.locator('.archived-head').waitFor({ state: 'detached' }); ok('しまって戻せる', true);
  await menu('carol/gone', 'くわしい設定…'); await p.click('#btn-delete'); await row('carol/gone').waitFor({ state: 'detached' }); await p.click('#btn-sync'); await toast('GitHub の方が新しいものが 1件'); ok('外したものは戻ってこない', await row('carol/gone').count() === 0);
  // 追加の3つ
  await p.click('#btn-add'); await p.getByText('URL からダウンロード…').click(); await p.fill('#g-url', 'https://github.com/alice/memo-app'); await p.click('#clone-form [type=submit]'); await toast('ダウンロードしました'); ok('URL からダウンロード', fs.existsSync(D + '/memo-app/memo.html') && await row('alice/memo-app').count() === 1);
  sh(`mkdir -p ${H}/Desktop/mine && cd ${H}/Desktop/mine && git init -q && echo a > index.html`); await p.click('#btn-add'); await p.getByText('この Mac のフォルダを追加…').click(); await p.fill('#folder-path', '~/Desktop/mine'); await p.click('#folder-form [type=submit]'); await toast('1件を一覧に載せました'); ok('フォルダを追加', await p.locator('.app-name', { hasText: 'mine' }).count() === 1);
  await p.click('#btn-add'); await p.getByText('新しいアプリを作る…').click(); await p.fill('#c-name', '会議室予約'); await p.click('#create-form [type=submit]'); await toast('作りました'); ok('新しく作る', fs.existsSync(D + '/会議室予約/CLAUDE.md'));
  await p.fill('#search', '会議'); ok('検索', await p.locator('.app-row').count() === 1); await p.fill('#search', '');
  await p.emulateMedia({ colorScheme: 'dark' }); await p.screenshot({ path: W + '/shots/b4-dark.png' }); await p.emulateMedia({ colorScheme: 'light' });
  await p.setViewportSize({ width: 520, height: 800 }); await p.screenshot({ path: W + '/shots/b5-narrow.png' }); ok('狭くても横にはみ出さない', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await p.setViewportSize({ width: 1180, height: 820 });
  // kanri 自身の更新と再起動
  const pid = (await (await p.request.get('http://localhost:7821/api/health')).json()).pid;
  sh(`echo >> README.md; git commit -qam 新しい版; git push -q origin HEAD:main`, W + '/src/alice-kanri');
  await p.click('#btn-settings'); await p.click('#btn-self-update'); await p.waitForEvent('load', { timeout: 20000 }); await row('carol/pullme').waitFor();
  const h = await (await p.request.get('http://localhost:7821/api/health')).json(); const v = await (await p.request.get('http://localhost:7821/api/version')).json(); ok('ボタン1つで更新して立ち上がり直す', h.pid !== pid && !v.restartNeeded && !v.updateAvailable, JSON.stringify(v));
  ok('画面のエラーなし', errs.length === 0, errs.join()); console.log(`${pass} ok / ${fail} NG`); await b.close();
})().catch((e) => { console.error(String(e).slice(0, 900)); process.exit(1); });
