// 何のリポジトリか分かるようにする：自動の名前と説明、その場での書き直し、分類
const { chromium } = require('playwright'); const fs = require('fs'); const { execSync } = require('child_process');
const W = process.env.W, H = W + '/h4'; let pass = 0, fail = 0; const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(c ? '  ok ' : '  NG ', n, c ? '' : x); };
const sh = (c, cwd) => execSync(c, { env: { PATH: process.env.PATH, HOME: H }, cwd, encoding: 'utf8' }).trim();
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1180, height: 900 }, deviceScaleFactor: 2, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (d) => d.accept()); p.setDefaultTimeout(9000);
  const row = (r) => p.locator(`.app-row[data-repo="dave/${r}"]`); const name = (r) => row(r).locator('.app-name').textContent(); const desc = (r) => row(r).locator('.app-desc').textContent();
  const toast = (t) => p.locator('#toast', { hasText: t }).waitFor(); const rewrite = async (r) => { await row(r).hover(); await row(r).getByText('書き直す', { exact: true }).click(); };
  const edit = (n) => p.locator(`.is-editing [name=${n}]`);
  await p.goto('http://localhost:7823'); await p.fill('#connect-login', 'dave'); await p.keyboard.press('Enter');
  await row('shift-calendar').locator('.app-name', { hasText: '勤務カレンダー' }).waitFor(); await row('nothing').waitFor();
  ok('README の見出しが名前に、本文が説明になる', await desc('shift-calendar') === '係の勤務予定を月ごとに見る画面です。', await desc('shift-calendar'));
  ok('リポジトリ名も小さく残る', await row('shift-calendar').locator('.app-repo').textContent() === 'shift-calendar');
  ok('英語の説明より README の日本語を出す', await name('eng') === '名簿づくり' && await desc('eng') === '参加者の名簿を作る', await desc('eng'));
  ok('ひな形の決まり文句は使わない', await name('next-one') === 'next-one' && (await desc('next-one')).includes('説明がありません'), await desc('next-one'));
  ok('手がかりが無ければ、そう出る', (await desc('nothing')).includes('説明がありません'));
  await p.locator('.banner').getByText('ログインする').click(); await p.fill('#login-token', 'ghp_DAVEtoken00123456789abcd'); await p.click('#login-form [type=submit]');
  await row('tt-maker').locator('.app-name', { hasText: '試合タイムテーブル作成' }).waitFor(); ok('README が無くても画面の題名から分かる', await desc('tt-maker') === '大会の対戦表と審判の割り当てを作る', await desc('tt-maker'));
  // その場で書く
  await row('nothing').getByText('書く', { exact: true }).click(); ok('「書く」で説明の欄に入る', await edit('description').evaluate((e) => e === document.activeElement));
  await edit('description').fill('かきかけの説明'); await edit('description').evaluate((e) => { e.dataset.mark = '1'; window.keep = e; });
  await p.evaluate(() => fetch('/api/github/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })); await p.waitForTimeout(5600);
  ok('書いている間に読み直しても、途中の文字と入力位置が消えない', await p.evaluate(() => window.keep === document.activeElement && window.keep.isConnected && window.keep.value === 'かきかけの説明'));
  await p.screenshot({ path: W + '/shots/c1-edit.png' });
  await edit('name').fill('データ置き場'); await edit('category').fill('資料'); await edit('category').press('Enter'); await p.locator('.is-editing').waitFor({ state: 'detached' });
  ok('名前・説明・分類をまとめて保存', await name('nothing') === 'データ置き場' && await desc('nothing') === 'かきかけの説明');
  ok('分類を付けると見出しが出る', (await p.locator('.group-head').allTextContents()).join('/') === '▾資料1件/▾まだ分類していないもの5件', (await p.locator('.group-head').allTextContents()).join('/'));
  await rewrite('shift-calendar'); await edit('name').fill('いらない'); await p.keyboard.press('Escape'); ok('Esc でやめられる', await name('shift-calendar') === '勤務カレンダー');
  await rewrite('shift-calendar'); await edit('name').fill('自分で決めた名前'); await edit('name').press('Enter'); await row('shift-calendar').locator('.app-name', { hasText: '自分で決めた名前' }).waitFor();
  await rewrite('shift-calendar'); await edit('name').fill(''); await edit('name').press('Enter'); await row('shift-calendar').locator('.app-name', { hasText: '勤務カレンダー' }).waitFor(); ok('空にすると自動の名前に戻る', true);
  await rewrite('next-one'); await edit('description').fill('別の行へ移っても残る'); await rewrite('eng'); await row('next-one').locator('.app-desc', { hasText: '別の行へ移っても残る' }).waitFor(); ok('書きかけのまま別の行へ移ると、先に保存される', await p.locator('.is-editing').count() === 1); await p.keyboard.press('Escape');
  ok('CSV にも画面と同じ名前が出る', await p.evaluate(() => fetch('/api/export.csv').then((r) => r.text()).then((t) => t.includes('勤務カレンダー') && t.includes('係の勤務予定を月ごとに見る画面です。'))));
  // ダウンロード前に決めたものが、フォルダの kanri.json に負けない
  ok('kanri.json の名前も使う', await name('named') === 'kanri.json の名前'); await rewrite('named'); await edit('name').fill('わたしの名前'); await edit('name').press('Enter'); await row('named').locator('.app-name', { hasText: 'わたしの名前' }).waitFor();
  await row('named').getByText('ダウンロード', { exact: true }).click(); await toast('ダウンロードしました'); await p.waitForTimeout(600); ok('ダウンロードしても自分の名前のまま', await name('named') === 'わたしの名前' && await desc('named') === 'kanri.json の説明', await name('named'));
  await row('eng').getByText('ダウンロード', { exact: true }).click(); await toast('「名簿づくり」をダウンロードしました'); const D = H + '/Documents/GitHub';
  fs.writeFileSync(D + '/eng/README.md', '# 参加者名簿\n\n書き直した説明\n'); await row('eng').locator('.app-name', { hasText: '参加者名簿' }).waitFor(); ok('手元の README を直すと表示も変わる', await desc('eng') === '書き直した説明'); sh('git checkout -q README.md', D + '/eng'); await row('eng').locator('.app-name', { hasText: '名簿づくり' }).waitFor();
  // まとめて分類
  await p.click('#btn-classify'); await p.fill('#classify-name', 'バスケ'); await p.keyboard.press('Enter'); await p.fill('#classify-name', '仕事'); await p.keyboard.press('Enter');
  const pick = (t, c) => p.locator('#classify-list li', { hasText: t }).getByText(c, { exact: true }).click();
  await pick('試合タイムテーブル作成', 'バスケ'); await pick('勤務カレンダー', '仕事'); await pick('名簿づくり', '仕事'); await pick('わたしの名前', '仕事'); await pick('わたしの名前', '仕事');
  ok('残りの数が分かる', (await p.textContent('#classify-rest')) === 'まだ分類していないもの 2件', await p.textContent('#classify-rest')); await p.screenshot({ path: W + '/shots/c2-classify.png' });
  await p.click('#btn-run-classify'); await toast('3件を分類しました'); await p.mouse.move(5, 400); await p.waitForTimeout(300);
  ok('分類ごとに並ぶ', (await p.locator('.group-head b').allTextContents()).sort().join() === ['資料', '仕事', 'バスケ', 'まだ分類していないもの'].sort().join() && (await p.locator('.group-head b').last().textContent()) === 'まだ分類していないもの', (await p.locator('.group-head b').allTextContents()).join());
  await p.screenshot({ path: W + '/shots/c3-groups.png' });
  ok('分類だけではフォルダを変えない', sh('git status --porcelain', D + '/eng') === '');
  await p.locator('.group-head[data-group="バスケ"]').click(); await row('tt-maker').waitFor({ state: 'detached' }); await p.reload(); await row('eng').waitFor(); ok('畳んだことを覚えている', await row('tt-maker').count() === 0);
  await p.fill('#search', 'タイムテーブル'); ok('探すと畳んだ中からも出る', await row('tt-maker').count() === 1); await p.fill('#search', '');
  await p.uncheck('#group'); ok('分類ごとをやめると、行に分類が付く', await p.locator('.group-head').count() === 0 && (await row('eng').locator('.app-category').textContent()) === '仕事'); await p.check('#group');
  // つながらないとき、「確認した時刻」を進めない
  const gh = () => p.evaluate(() => fetch('/api/state').then((r) => r.json()).then((s) => s.github)); const head = () => p.textContent('#sync-status'); const before = await gh(); const down = W + '/repos/down-dave';
  fs.writeFileSync(down, ''); await p.waitForTimeout(1100); await p.click('#btn-sync'); await p.locator('.banner', { hasText: 'つながりませんでした' }).waitFor(); const during = await gh(); await p.screenshot({ path: W + '/shots/c4-offline.png' });
  ok('つながらないときは、最後に確認できた時刻のまま', /^最後に GitHub を確認できたのは/.test(await head()) && during.lastOkAt === before.lastOkAt && during.lastRunAt > before.lastRunAt, `${await head()} ${JSON.stringify([before.lastOkAt, during.lastOkAt])}`); ok('つながらなくても一覧は残る', await row('eng').count() === 1);
  fs.unlinkSync(down); await p.locator('.banner').getByText('もう一度確認').click(); await p.locator('.banner', { hasText: 'つながりませんでした' }).waitFor({ state: 'detached' }); ok('つながれば元の表示に戻る', await head() === 'GitHub を確認: たった今' && (await gh()).lastOkAt > before.lastOkAt, await head());
  await p.setViewportSize({ width: 520, height: 800 }); await p.click('#btn-classify'); ok('狭くても横にはみ出さない', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#classify-dialog').scrollWidth <= innerWidth));
  ok('画面のエラーなし', errs.length === 0, errs.join()); console.log(`${pass} ok / ${fail} NG`); await b.close();
})().catch((e) => { console.error(String(e).slice(0, 900)); process.exit(1); });
