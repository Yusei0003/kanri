# instance.sh 名前 ポート [前からある台帳] … 別々の Mac に見立てた kanri を1つ動かす
export HOME=$W/$1
mkdir -p "$HOME/bin"; cp "$W/home/.gitconfig" "$HOME/.gitconfig" 2> /dev/null
git clone -q -b "${BRANCH:-main}" https://github.com/Alice/kanri "$HOME/kanri" || exit 1
[ -n "$3" ] && mkdir -p "$HOME/kanri/data" && cp "$3" "$HOME/kanri/data/apps.json"
# 「ブラウザで開く」は、開こうとした場所を記録するだけにする
printf '#!/bin/sh\necho "$1" >> "%s/opened.txt"\n' "$HOME" > "$HOME/bin/xdg-open"; chmod +x "$HOME/bin/xdg-open"; : > "$HOME/opened.txt"
cd "$HOME/kanri" || exit 1
PATH=$HOME/bin:$PATH KANRI_GITHUB_API=http://127.0.0.1:7790 KANRI_GITHUB_RAW=http://127.0.0.1:7790/raw KANRI_NO_OPEN=1 PORT=$2 \
  nohup node app/server.js > "$HOME/server.log" 2>&1 &
