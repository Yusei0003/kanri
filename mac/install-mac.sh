#!/bin/sh
# kanri.app（Mac アプリ）を作る。
# ふだんは直下の「kanriを更新.command」をダブルクリックすれば、これが /Applications 向けに実行される。
#   sh mac/install-mac.sh                → ~/Desktop に作成
#   sh mac/install-mac.sh /Applications  → 場所を指定（Launchpad にも出る）
#   KANRI_BROWSER_MODE=1 sh mac/install-mac.sh → 以前のブラウザで開く版を作る
#
# Xcode コマンドラインツール（git と一緒に入るもの）の swiftc で mac/main.swift を組み立て、
# kanri 専用のウインドウで開くアプリにする。組み立てられないときはブラウザで開く版を作る。
set -eu

APP_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
DEST_DIR="${1:-$HOME/Desktop}"
BUNDLE="${DEST_DIR}/kanri.app"

if [ "$(uname -s)" != "Darwin" ]; then
  printf 'このスクリプトは macOS 専用です（今の OS: %s）\n' "$(uname -s)" >&2
  exit 1
fi

# shellcheck source=find-node.sh
. "${APP_DIR}/mac/find-node.sh"
NODE_BIN=$(find_node) || {
  printf '%s\n' \
    'Node.js が見つかりませんでした（kanri を動かすのに必要です）。' \
    '' \
    '  1. https://nodejs.org/ja を開き、「LTS」と書かれた方の macOS インストーラをダウンロード' \
    '  2. ダウンロードした .pkg を開いて、案内どおりにインストール' \
    '  3. ターミナルを一度閉じて開き直し、もう一度「kanriを更新.command」を実行' \
    '' \
    'すでに入れているはずなのに出る場合は、ターミナルで  which node  を実行した結果を Claude に見せてください。' >&2
  exit 1
}
printf 'Node.js: %s（%s）\n' "$NODE_BIN" "$("$NODE_BIN" -v 2>/dev/null)"

[ -d "$DEST_DIR" ] || {
  printf '置き場所が見つかりません: %s\n' "$DEST_DIR" >&2
  exit 1
}

printf 'kanri の場所: %s\n' "$APP_DIR"
printf 'アイコンの作成先: %s\n\n' "$BUNDLE"

# --- アイコン --------------------------------------------------------
ICON_DIR="${APP_DIR}/mac/build"
"$NODE_BIN" "${APP_DIR}/mac/make-icon.js" "$ICON_DIR"

# --- バンドルを組み立てる ---------------------------------------------
rm -rf "$BUNDLE"
mkdir -p "${BUNDLE}/Contents/MacOS" "${BUNDLE}/Contents/Resources"

# Info.plist に入れるため、パスの & < > を退避する
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
APP_DIR_XML=$(xml_escape "$APP_DIR")

# --- Mac アプリ版（専用ウインドウ）を組み立てる -------------------------------
NATIVE=0
if [ "${KANRI_BROWSER_MODE:-}" != "1" ] && xcode-select -p > /dev/null 2>&1 && command -v swiftc > /dev/null 2>&1; then
  printf 'アプリを組み立てています（初回は1分ほどかかります）…\n'
  BUILD_LOG=$(mktemp)
  if swiftc -O -swift-version 5 -o "${BUNDLE}/Contents/MacOS/kanri" "${APP_DIR}/mac/main.swift" > "$BUILD_LOG" 2>&1; then
    NATIVE=1
  else
    printf '\n警告: アプリを組み立てられませんでした。ブラウザで開く版を作ります。\n' >&2
    printf '（次のエラーを Claude に見せてもらえれば直します）\n' >&2
    tail -n 20 "$BUILD_LOG" >&2
    printf '\n' >&2
  fi
  rm -f "$BUILD_LOG"
elif [ "${KANRI_BROWSER_MODE:-}" != "1" ]; then
  printf '注意: Xcode コマンドラインツールが見つからないため、ブラウザで開く版を作ります。\n' >&2
  printf '      専用ウインドウ版にするには、ターミナルで xcode-select --install を実行してから、もう一度このスクリプトを実行してください。\n\n' >&2
fi

if [ "$NATIVE" = "1" ]; then
  UI_ELEMENT=''
else
  # ブラウザを開いたらすぐ終了するので、Dock には出さない
  UI_ELEMENT='<key>LSUIElement</key>
	<true/>'
  # 起動用の実行ファイル。kanri の場所を埋め込む。
  cat > "${BUNDLE}/Contents/MacOS/kanri" <<LAUNCHER
#!/bin/sh
# mac/install-mac.sh が生成。直接編集しないでください。
KANRI_DIR='${APP_DIR}'
export KANRI_DIR
exec "\${KANRI_DIR}/mac/launch.sh"
LAUNCHER
  chmod +x "${BUNDLE}/Contents/MacOS/kanri"
fi

cat > "${BUNDLE}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key>
	<string>kanri</string>
	<key>CFBundleDisplayName</key>
	<string>kanri</string>
	<key>CFBundleIdentifier</key>
	<string>local.kanri.app</string>
	<key>CFBundleVersion</key>
	<string>0.2.0</string>
	<key>CFBundleShortVersionString</key>
	<string>0.2.0</string>
	<key>CFBundleExecutable</key>
	<string>kanri</string>
	<key>CFBundleIconFile</key>
	<string>kanri</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleDevelopmentRegion</key>
	<string>ja</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSHumanReadableCopyright</key>
	<string>Claude Code で作ったアプリの台帳とランチャー</string>
	<!-- kanri の場所（アプリ版がサーバーを起動するときに使う） -->
	<key>KanriDirectory</key>
	<string>${APP_DIR_XML}</string>
	<!-- 「Claude Code」ボタンでターミナルを開くときに、Mac が表示する許可ダイアログの説明 -->
	<key>NSAppleEventsUsageDescription</key>
	<string>「Claude Code」ボタンで、ターミナルを開いてアプリのフォルダで claude を起動するために使います。</string>
	<!-- 手元の kanri サーバー（http://localhost）への接続を許可する -->
	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSAllowsLocalNetworking</key>
		<true/>
	</dict>
	${UI_ELEMENT}
</dict>
</plist>
PLIST

if [ -f "${ICON_DIR}/kanri.icns" ]; then
  cp "${ICON_DIR}/kanri.icns" "${BUNDLE}/Contents/Resources/kanri.icns"
else
  printf '警告: .icns を作れなかったため、標準のアイコンになります\n' >&2
fi

# 手元で作ったアプリとして署名しておく（Apple シリコンの Mac で起動できるように）
if [ "$NATIVE" = "1" ] && command -v codesign > /dev/null 2>&1; then
  codesign --force --deep --sign - "$BUNDLE" > /dev/null 2>&1 || true
fi

# Finder と Dock にアイコンの更新を気づかせる
touch "$BUNDLE"

printf '\n完成しました。\n'
if [ "$NATIVE" = "1" ]; then
  printf '  「kanri」をダブルクリックすると、kanri 専用のウインドウで開きます（Dock にも出ます）。\n'
  printf '  ウインドウを閉じるか ⌘Q で終了します（kanri から起動したアプリも止まります）。\n'
  printf '  Dock のアイコンを右クリック →「オプション」→「Dock に追加」で、いつでも Dock から開けます。\n'
else
  printf '  「kanri」をダブルクリックすると、ブラウザで開きます。\n'
  printf '  終了するときは、⌘Q を押すか、「設定」の「kanri を終了」を押してください。\n'
fi
printf '\n  ※ kanri のフォルダ（%s）を移動したり、git pull で更新したりしたら、\n' "$APP_DIR"
printf '     このスクリプトをもう一度実行してください。\n'
