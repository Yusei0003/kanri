// 初めて使うところから：アカウント名 → 一覧 → ダウンロード → 開く → ログイン → 保存
const { chromium } = require('playwright'); const fs = require('fs'); const { execSync } = require('child_process');
const W = process.env.W, TOKEN = 'ghp_ALICEtoken0123456789abcd';
let pass = 0, fail = 0; const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(c ? '  ok ' : '  NG ', n, c ? '' : x); };
const sh = (c) => execSync(c, { env: { PATH: process.env.PATH, HOME: W + '/home' }, encoding: 'utf8' }).trim();
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: 1, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (d) => d.accept());
  p.setDefaultTimeout(8000);
  const row = (r) => p.locator(`.app-row[data-repo="Alice/${r}"]`); const toast = (t) => p.locator('#toast', { hasText: t }).waitFor();
  const menu = async (r, label) => { await row(r).locator('.btn-more').click(); await p.locator('#menu').getByText(label, { exact: true }).click(); };
  await p.goto('http://localhost:7820');
  await p.locator('#welcome').waitFor(); await p.screenshot({ path: W + '/shots/1-welcome.png' });
  ok('候補のアカウント名が入っている', await p.inputValue('#connect-login') === 'Alice', await p.inputValue('#connect-login'));
  await p.fill('#connect-login', 'nobody-here'); await p.click('#connect-form button');
  await p.locator('#connect-error', { hasText: '見つかりませんでした' }).waitFor(); ok('無いアカウントは理由が出る', true);
  await p.fill('#connect-login', 'https://github.com/alice'); await p.click('#connect-form button');
  await row('calendar').waitFor(); await row('web-tool').waitFor();
  ok('1項目だけで一覧が出る', await p.locator('.app-row').count() === 6, await p.locator('.app-row').count());
  const order = await p.locator('.app-row').evaluateAll((e) => e.map((x) => x.dataset.repo.split('/')[1]));
  // calendar は kanri.json に分類「総務」があるので、先にまとまる。残りは新しい順
  ok('分類の中で、最終更新が新しい順', order.join() === 'calendar,web-tool,kanri,memo-app,broken-app,site', order.join());
  ok('アーカイブ済みは下にまとまる', await p.locator('.archived-head').textContent() === '▸ しまったもの 1件');
  await p.locator('.banner', { hasText: '非公開のものも出すには' }).waitFor(); ok('非公開は出ず、ログインの案内が出る', await row('secret-report').count() === 0);
  await p.screenshot({ path: W + '/shots/2-list.png' });
  ok('kanri 自身は「このアプリ」', (await row('kanri').textContent()).includes('いま使っているこのアプリ') && await row('kanri').getByText('ダウンロード', { exact: true }).count() === 0);
  // ダウンロード
  await row('calendar').getByText('ダウンロード', { exact: true }).click(); await toast('ダウンロードしました');
  const dir = W + '/home/Documents/GitHub';
  ok('1クリックで書類/GitHub に入る', fs.existsSync(dir + '/calendar/index.html'));
  ok('ダウンロードだけでは変更ができない', sh(`git -C ${dir}/calendar status --porcelain`) === '');
  ok('記録の名前がアカウントのもの', sh(`git -C ${dir}/calendar config user.email`) === '11+Alice@users.noreply.github.com');
  await row('calendar').getByText('開く', { exact: true }).click(); await p.waitForTimeout(600);
  ok('開くと手元の画面が開く', fs.readFileSync(W + '/home/opened.txt', 'utf8').includes('file://' + dir + '/calendar/index.html'), fs.readFileSync(W + '/home/opened.txt', 'utf8'));
  await row('memo-app').getByText('ダウンロード', { exact: true }).click(); await toast('ちょっと').catch(() => {}); await row('memo-app').getByText('開く', { exact: true }).waitFor();
  ok('kanri.json を勝手に作らない', !fs.existsSync(dir + '/memo-app/kanri.json') && sh(`git -C ${dir}/memo-app status --porcelain`) === '');
  await row('memo-app').getByText('開く', { exact: true }).click(); await p.waitForTimeout(600);
  ok('memo.html が開く', fs.readFileSync(W + '/home/opened.txt', 'utf8').includes('memo.html'));
  // サーバーが要るもの
  await row('web-tool').getByText('ダウンロード', { exact: true }).click(); await row('web-tool').getByText('開く', { exact: true }).waitFor();
  await row('web-tool').getByText('開く', { exact: true }).click(); await row('web-tool').getByText('停止', { exact: true }).waitFor(); await p.waitForTimeout(2200);
  ok('起動してから、ログに出た場所を開く', fs.readFileSync(W + '/home/opened.txt', 'utf8').includes('http://localhost:4571/'));
  await p.screenshot({ path: W + '/shots/3-running.png' });
  await row('web-tool').getByText('停止', { exact: true }).click(); await row('web-tool').getByText('停止', { exact: true }).waitFor({ state: 'detached' }); ok('停止できる', true);
  // 失敗する起動
  await row('broken-app').getByText('ダウンロード', { exact: true }).click(); await row('broken-app').getByText('開く', { exact: true }).click();
  await row('broken-app').locator('.app-note.is-error').waitFor(); ok('ログへ案内する', await row('broken-app').getByText('理由を見る').count() === 1); ok('起動失敗が行に出る', (await row('broken-app').locator('.app-note').textContent()).includes('起動できませんでした'));
  await p.screenshot({ path: W + '/shots/4-error.png' });
  await row('broken-app').locator('.app-note').getByText('閉じる').click(); await row('broken-app').locator('.app-note').waitFor({ state: 'detached' }); ok('失敗の表示を閉じられる', true);
  // 変更して保存（未ログイン → ログイン）
  fs.appendFileSync(dir + '/calendar/index.html', '<p>追記</p>'); await p.click('#btn-sync'); await p.waitForTimeout(500);
  sh(`true`); await row('calendar').getByText('保存', { exact: true }).waitFor({ timeout: 40000 });
  await row('calendar').getByText('保存', { exact: true }).click(); await p.screenshot({ path: W + '/shots/5-save.png' });
  await p.click('#btn-run-save'); await p.locator('#login-dialog[open]').waitFor(); ok('ログインが必要なら、その画面が出る', true);
  await p.screenshot({ path: W + '/shots/6-login.png' });
  await p.fill('#login-token', 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxx'); await p.click('#login-form [type=submit]'); await p.locator('#login-error', { hasText: '使えませんでした' }).waitFor(); ok('違うトークンは理由が出る', true);
  await p.fill('#login-token', 'ghp_WEAKtoken00123456789abcd'); await p.click('#login-form [type=submit]'); await p.locator('#login-error', { hasText: 'repo' }).waitFor(); ok('権限不足は理由が出る', true);
  await p.fill('#login-token', 'ghp_BOBtoken000123456789abcd'); await p.click('#login-form [type=submit]'); await p.locator('#login-error', { hasText: '@bob のもの' }).waitFor(); ok('別人のトークンは断る', true);
  await p.fill('#login-token', TOKEN); await p.click('#login-form [type=submit]'); await row('secret-report').waitFor(); ok('ログインすると非公開も出る', (await row('secret-report').textContent()).includes('非公開'));
  ok('ログインの案内が消える', await p.locator('.banner').count() === 0, await p.locator('#banners').textContent());
  ok('トークンは kanri のファイルに残らない', sh(`grep -rl "${TOKEN}" ${W}/home/kanri ${W}/home/server.log || true`) === '');
  await row('calendar').getByText('保存', { exact: true }).click(); await p.click('#btn-run-save'); await toast('GitHub に保存しました'); await row('calendar').getByText('保存', { exact: true }).waitFor({ state: 'detached' });
  ok('GitHub に届いている', sh(`git -C ${W}/repos/alice/calendar.git show main:index.html`).includes('追記'));
  await row('secret-report').getByText('ダウンロード', { exact: true }).click(); await row('secret-report').getByText('開く', { exact: true }).waitFor(); ok('非公開もダウンロードできる', fs.existsSync(dir + '/secret-report/index.html'));
  ok('画面のエラーなし', errs.length === 0, errs.join()); console.log(`${pass} ok / ${fail} NG`); await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
