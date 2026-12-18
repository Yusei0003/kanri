#!/bin/sh
# ダブルクリックで kanri を開く。
# Mac アプリ（kanri.app）を作ってあればそれを開き、無ければブラウザで開く。
cd "$(dirname "$0")" || exit 1

for app in /Applications/kanri.app "$HOME/Applications/kanri.app" "$HOME/Desktop/kanri.app"; do
  # 今の形式（このフォルダを指している）アプリだけを使う
  if grep -q "<string>$(pwd)</string>" "$app/Contents/Info.plist" 2>/dev/null; then
    open "$app"
    printf 'kanri を開きました。このウインドウは閉じてかまいません。\n'
    exit 0
  fi
done

printf 'Mac アプリがまだ無いので、ブラウザで開きます。\n'
printf '（「kanriを更新.command」をダブルクリックすると Mac アプリが作られます）\n\n'
sh mac/launch.sh
printf '\nこのウインドウは閉じてかまいません。\n'
