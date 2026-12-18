# node を探す（launch.sh と install-mac.sh から読み込んで使う）。
# Finder からの起動やターミナルの設定によっては PATH に node が入っていないため、
# よく使われるインストール先を順に見ていく。見つかれば node のパスを1行出力する。

# 複数バージョンが並ぶフォルダから、いちばん新しいものを選ぶ
newest_node_in() {
  dir="$1"
  sub="$2" # バージョンフォルダの中の node の位置（例: bin/node）
  [ -d "$dir" ] || return 1
  found=$(ls -1 "$dir" 2>/dev/null | sed 's/^v//' | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
  [ -n "$found" ] || return 1
  for name in "$found" "v$found"; do
    [ -x "$dir/$name/$sub" ] && { printf '%s\n' "$dir/$name/$sub"; return 0; }
  done
  return 1
}

find_node() {
  if command -v node > /dev/null 2>&1; then
    command -v node
    return 0
  fi
  # Homebrew / 公式インストーラ / MacPorts / Volta / nodebrew / asdf / mise の標準的な場所
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    /opt/local/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.nodebrew/current/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.local/share/mise/shims/node" \
    "$HOME/.local/bin/node"
  do
    [ -x "$candidate" ] && { printf '%s\n' "$candidate"; return 0; }
  done
  # nvm / fnm / mise は複数バージョンが並ぶので、いちばん新しいものを使う
  newest_node_in "$HOME/.nvm/versions/node" bin/node && return 0
  newest_node_in "$HOME/.local/share/fnm/node-versions" installation/bin/node && return 0
  newest_node_in "$HOME/Library/Application Support/fnm/node-versions" installation/bin/node && return 0
  newest_node_in "$HOME/.local/share/mise/installs/node" bin/node && return 0
  return 1
}
