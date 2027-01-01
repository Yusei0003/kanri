#!/bin/sh
# ダブルクリックで kanri を最新版にし、Mac アプリ（kanri.app）を作り直す。
# 初めてのときも、これで Mac アプリが作られる。
cd "$(dirname "$0")" || exit 1

finish() {
  printf '\nEnter キーを押すと閉じます。'
  read -r _
  exit "$1"
}

if [ -d .git ]; then
  printf '== 最新版を取り込みます ==\n'
  # ふだん使う版は main。作業用のブランチから入れていた場合は、main が追いついていれば main に切り替える。
  git fetch -q origin
  if [ "$(git rev-parse --abbrev-ref HEAD)" != main ] && git merge-base --is-ancestor HEAD origin/main 2>/dev/null; then
    git switch -q main && git branch -q --set-upstream-to=origin/main main
  fi
  if ! git pull --ff-only; then
    printf '\n最新版を取り込めませんでした。上のメッセージを Claude に見せてください。\n'
    finish 1
  fi
else
  printf '※ このフォルダは ZIP でダウンロードしたもののため、最新版の取り込みは行いません。\n'
  printf '   今後も更新したいときは、git clone で取り込み直してください（README 参照）。\n'
fi

# /Applications に書けない（管理者でない）ときは、自分用のアプリケーションフォルダに作る
DEST=/Applications
if [ ! -w "$DEST" ]; then
  DEST="$HOME/Applications"
  mkdir -p "$DEST"
fi

printf '\n== Mac アプリを作ります（%s） ==\n' "$DEST"
if ! sh mac/install-mac.sh "$DEST"; then
  finish 1
fi

if curl -fsS --max-time 2 http://127.0.0.1:7788/api/health > /dev/null 2>&1; then
  printf '\n※ kanri が起動したままです。新しい版にするには、kanri を終了（⌘Q）してから開き直してください。\n'
fi
finish 0
