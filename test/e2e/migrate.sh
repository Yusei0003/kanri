# 前の版のデータからの引き継ぎと、更新の受け取り先が main に移ること
H=$W/h3; mkdir -p "$H/Documents/GitHub"; cp "$W/home/.gitconfig" "$H/"
( export HOME=$H; git clone -q https://github.com/Alice/calendar "$H/Documents/GitHub/calendar" )
sed "s#@H@#$H#g" old-data.json > "$H/old.json"
# 前の Mac と同じく、作業用のブランチから入れた kanri
BRANCH=claude/work bash instance.sh h3 7822 "$H/old.json"; sleep 5
curl -s http://127.0.0.1:7822/api/state > "$H/before.json"
git -C "$H/kanri" status -sb | head -1 > "$H/branch1.txt"
# main だけが先に進む → 画面の「更新する」と同じ操作
( export HOME=$W/home; cd "$W/src/alice-kanri" && echo >> README.md && git commit -qam 新しい版 && git push -q origin HEAD:main )
post() { curl -s -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:7822/api/$1"; }
post self-update > "$H/update.json"
post apps/a2/download > /dev/null; post apps/a3/download > /dev/null; sleep 2.5
curl -s http://127.0.0.1:7822/api/state > "$H/after.json"
# 「kanriを更新.command」でも main に移る（アプリの組み立ては Mac だけなので、取り込みの部分だけ動かす）
( export HOME=$W/h3b; mkdir -p "$HOME"; cp "$W/home/.gitconfig" "$HOME/"
  git clone -q -b claude/work https://github.com/Alice/kanri "$HOME/k"; cd "$HOME/k" && { echo 'finish() { exit "$1"; }'; sed -n '/^if \[ -d .git/,/^fi/p' kanriを更新.command; } > ../pull.sh && sh ../pull.sh > ../pull.out 2>&1
  git status -sb | head -1 > "$H/branch2.txt"; git rev-parse HEAD origin/main | uniq | wc -l >> "$H/branch2.txt" )
node - "$H" <<'EOC'
const fs = require('fs'); const H = process.argv[2]; let ng = 0;
const ok = (n, c, x = '') => { if (!c) ng++; console.log(c ? '  ok ' : '  NG ', n, c ? '' : JSON.stringify(x)); };
const read = (f) => fs.readFileSync(`${H}/${f}`, 'utf8').trim(); const s = JSON.parse(read('before.json')); const t = JSON.parse(read('after.json'));
const by = (r) => s.apps.find((a) => a.github.toLowerCase() === `https://github.com/alice/${r}`); const c = by('calendar');
ok('メモ・やること・固定が残る', c.notes === '大事なメモ' && c.todos.length === 1 && c.pinned && c.onThisMac, c);
ok('フォルダが無いものも残る', by('memo-app').name === '行方不明' && !by('memo-app').onThisMac);
ok('公開ページは別項目に入る', by('site').pagesUrl === 'https://alice.github.io/site/', by('site'));
ok('GitHub から消えたものは片づく', !by('deleted-one')); ok('外したものは復活しない', !by('broken-app'));
ok('前の名前・メールが残る', s.accounts[0].email === 'old@example.invalid');
ok('重複なし', new Set(s.apps.map((a) => a.github.toLowerCase())).size === s.apps.length);
ok('kanri 自身がつながる', by('kanri').isSelf === true, by('kanri'));
ok('ダウンロード先は見張っていたフォルダ', s.settings.downloadDirShort === '~/Documents/GitHub', s.settings);
ok('中身が同じなら、自動で main に移る', read('branch1.txt') === '## main...origin/main', read('branch1.txt'));
ok('main の新しい版に更新できる', JSON.parse(read('update.json')).updated === true, read('update.json'));
ok('「kanriを更新」でも main に移って最新になる', read('branch2.txt').replace(/\s+/g, ' ') === '## main...origin/main 1', read('branch2.txt'));
const a = (i) => t.apps.find((x) => x.id === i);
ok('公開ページ付きもダウンロード後は手元を開く', a('a2').url.startsWith('file://') && a('a2').url.endsWith('/site/index.html'), a('a2'));
ok('無くなったフォルダはダウンロードし直せる', a('a3').onThisMac && a('a3').url.endsWith('GitHub/memo-app/memo.html'), a('a3'));
console.log(`完了 / ${ng} NG`);
EOC
