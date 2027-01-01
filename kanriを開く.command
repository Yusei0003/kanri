#!/bin/sh
# ダブルクリックで kanri を開く。
# Mac アプリ（kanri.app）を作ってあればそれを開き、無ければブラウザで開く。
cd "$(dirname "$0")" || exit 1

# アプリに書いてある「kanri のフォルダの場所」を取り出す
app_directory() {
  sed -n '/<key>KanriDirectory<\/key>/{n;s/.*<string>\(.*\)<\/string>.*/\1/p;}' "$1/Contents/Info.plist" 2>/dev/null |
    sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e 's/&amp;/\&/g'
}

for app in /Applications/kanri.app "$HOME/Applications/kanri.app" "$HOME/Desktop/kanri.app"; do
  # 今の形式（このフォルダを指している）アプリだけを使う。
  # 「プ」のような文字は Finder とターミナルで内部の表し方が違うことがあるので、
  # 文字列ではなく「同じフォルダか」（-ef）で比べる。
  dir=$(app_directory "$app")
  if [ -n "$dir" ] && [ "$dir" -ef . ]; then
    open "$app"
    printf 'kanri を開きました。このウインドウは閉じてかまいません。\n'
    exit 0
  fi
done

printf 'Mac アプリがまだ無いので、ブラウザで開きます。\n'
printf '（「kanriを更新.command」をダブルクリックすると Mac アプリが作られます）\n\n'
sh mac/launch.sh
printf '\nこのウインドウは閉じてかまいません。\n'
