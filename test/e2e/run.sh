#!/bin/bash
# 偽の GitHub と、本物の git・ブラウザで、画面の操作をひととおり確かめる（4系統を並行。1分ほど）。
# 必要なもの: Linux・root（443 番を使う）・openssl・Playwright。使い方: bash test/e2e/run.sh [系統の名前…]
cd "$(dirname "$0")" || exit 1
export W; W=$(mktemp -d); export NODE_PATH; NODE_PATH=$(npm root -g)
# 手元の git の設定を持ち込まない。github.com は、この中だけ 127.0.0.1 の偽物につながる（setup.sh の curloptResolve）
for v in $(env | grep -o '^GIT_[A-Z_0-9]*'); do unset "$v"; done
export no_proxy=github.com,127.0.0.1,localhost NO_PROXY=github.com,127.0.0.1,localhost
bash setup.sh || exit 1
REPOS="$W/repos" CERT="$W/cert" node mock-github.js > "$W/mock.log" 2>&1 & MOCK=$!
stop() {
  for p in 7820 7821 7822 7823; do curl -s -m 2 -o /dev/null -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:$p/api/shutdown"; done
  kill $MOCK 2> /dev/null
}
trap stop EXIT
sleep 0.7
suites=("$@"); [ $# -eq 0 ] && suites=(first-use daily-use migrate names)
pids=()
for s in "${suites[@]}"; do
  case $s in
    first-use) (bash instance.sh home 7820; sleep 1; timeout 75 node first-use.js) ;;
    daily-use) (bash instance.sh h2 7821; sleep 1; timeout 90 node daily-use.js) ;;
    migrate) bash migrate.sh ;;
    names) (bash instance.sh h4 7823; sleep 1; timeout 75 node names.js) ;;
  esac > "$W/$s.out" 2>&1 &
  pids+=($!)
done
wait "${pids[@]}"
code=0
for s in "${suites[@]}"; do
  echo "== $s: $(grep -c '^  ok ' "$W/$s.out") ok"
  grep -v '^  ok ' "$W/$s.out" && { grep -q ' / 0 NG$' "$W/$s.out" || code=1; }
  grep -q '完了\| ok / ' "$W/$s.out" || code=1
done
echo "画面の写真とログ: $W"
exit $code
