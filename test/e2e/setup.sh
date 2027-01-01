# 試験用のリポジトリ一式を $W に作る（run.sh から呼ばれる）
set -e
ROOT=$(cd "$(dirname "$0")/../.." && pwd); R=$W/repos; S=$W/src
mkdir -p "$W/home" "$W/shots" "$W/cert" "$R/alice" "$R/bob" "$R/carol" "$R/dave" "$S"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$W/cert/key.pem" -out "$W/cert/cert.pem" -days 2 -subj /CN=github.com -addext subjectAltName=DNS:github.com 2> /dev/null
export HOME=$W/home
cat > "$HOME/.gitconfig" <<EOC
[credential]
	helper = store
[http]
	sslCAInfo = $W/cert/cert.pem
	curloptResolve = github.com:443:127.0.0.1
[user]
	name = mac user
	email = mac@example.invalid
[init]
	defaultBranch = main
EOC
DB=
# repo 持ち主 名前 日時 一覧に足す項目  … 中身は先に $S/持ち主-名前 に置いておく
repo() {
  d=$S/$1-$2
  (cd "$d" && git init -q && git add -A && GIT_COMMITTER_DATE="$3" git commit -q --allow-empty --date "$3" -m "最初の版" &&
    git clone -q --bare . "$R/$1/$2.git" && git -C "$R/$1/$2.git" config http.receivepack true &&
    git remote add origin "$R/$1/$2.git" && git fetch -q && git branch -q -u origin/main)
  DB="$DB${DB:+,}{\"owner\":\"$1\",\"name\":\"$2\",\"x\":{\"pushed_at\":\"$3\"$4}}"
}
put() { mkdir -p "$S/$1"; printf '%b' "$3" > "$S/$1/$2"; } # put フォルダ ファイル 中身

# alice：初めて使うとき
put alice-calendar index.html '<h1>カレンダー</h1>'; put alice-calendar README.md '# 共有カレンダー\n\n課の予定をまとめて見る\n'
put alice-calendar kanri.json '{"kanri":1,"name":"共有カレンダー","description":"課の予定をまとめて見る","category":"総務","status":"production","url":"index.html","tags":["庁内"]}'
put alice-memo-app memo.html '<h1>メモ</h1>'
put alice-web-tool package.json '{"name":"web-tool","scripts":{"dev":"node server.js"}}'
cat > "$S/alice-web-tool/server.js" <<'EOC'
setTimeout(() => require('http').createServer((q, r) => r.end('ok')).listen(4571, () => console.log('\x1b[32m➜\x1b[0m Local: http://localhost:4571/')), 900);
EOC
put alice-secret-report index.html '<h1>秘密</h1>'; put alice-site index.html '<h1>サイト</h1>'; put alice-old-thing memo.txt x
put alice-broken-app package.json '{"name":"broken-app","scripts":{"start":"node nothing.js"}}'
repo alice calendar 2026-12-30T00:00:00Z ',"description":"GitHub の説明"'
repo alice memo-app 2026-12-20T00:00:00Z ',"description":"ちょっとしたメモを残すための画面"'
repo alice web-tool 2026-12-31T11:00:00Z ',"description":"サーバーが必要なアプリ"'
repo alice secret-report 2026-12-31T01:00:00Z ',"private":true'
repo alice site 2026-09-01T01:00:00Z ',"has_pages":true'
repo alice old-thing 2024-02-01T01:00:00Z ',"archived":true'
repo alice broken-app 2026-11-11T01:00:00Z

# bob・carol：ふだん使い
put bob-hello index.html '<h1>hello</h1>'; repo bob hello 2026-10-10T01:00:00Z
for n in pullme conflict branchy gone dup; do put carol-$n index.html "<h1>$n</h1>\n"; repo carol $n 2026-12-10T00:00:00Z; done
put carol-priv index.html '<h1>priv</h1>\n'; repo carol priv 2026-12-10T00:00:00Z ',"private":true'

# dave：何のリポジトリか分かるようにする
put dave-shift-calendar README.md '# 勤務カレンダー\n\n係の勤務予定を**月ごと**に見る画面です。\n'; put dave-shift-calendar index.html '<title>x</title>'
put dave-tt-maker tt.html '<!doctype html><title>試合タイムテーブル作成</title><meta name="description" content="大会の対戦表と審判の割り当てを作る">'
put dave-next-one README.md 'This is a [Next.js](https://nextjs.org) project bootstrapped with create-next-app.\n'
put dave-eng README.md '# 名簿づくり\n\n参加者の名簿を作る\n'
put dave-named README.md '# 中の名前\n\n中の説明\n'; put dave-named kanri.json '{"kanri":1,"name":"kanri.json の名前","description":"kanri.json の説明","category":"","url":""}'
put dave-nothing data.txt x
repo dave shift-calendar 2026-12-30T00:00:00Z; repo dave tt-maker 2026-12-29T00:00:00Z ',"private":true'; repo dave next-one 2026-12-28T00:00:00Z
repo dave eng 2026-12-27T00:00:00Z ',"description":"A roster tool"'; repo dave named 2026-12-26T00:00:00Z; repo dave nothing 2026-12-25T00:00:00Z

# kanri 自身（更新の確認用）。作業用のブランチも作っておく
mkdir "$S/alice-kanri" && (cd "$ROOT" && cp -r app mac README.md package.json .gitignore ./*.command "$S/alice-kanri/")
repo alice kanri 2026-12-29T01:00:00Z ',"description":"この管理アプリ"'
git -C "$R/alice/kanri.git" branch claude/work main
echo "[$DB]" > "$R/db.json"
