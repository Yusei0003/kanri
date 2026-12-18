'use strict';
// 「新しく作る」で置くひな形。Claude Code がすぐ作業に入れるよう CLAUDE.md を必ず置く。

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function claudeMd({ name, description, kind }) {
  return `# ${name}

${description || '（このアプリで何をしたいかを、ここに書いてください）'}

## 作り方の方針

- 説明・コメント・画面の文言は日本語で書く
- ${kind === 'html'
    ? 'サーバー不要で、index.html をブラウザで開くだけで動く形にする（外部の CDN やサーバーに頼らない）'
    : '起動方法が決まったら README.md と kanri.json の startCommand に書く'}
- 入力したデータを外部のサービスに送らない（個人情報を扱う可能性があるため）
- 変更したら、何を変えたかが分かるメッセージでコミットする

## kanri.json について

アプリ管理ツール kanri が読み書きする設定ファイルです（名前・起動方法・開くファイルなど）。
消さずに、ほかのファイルと一緒にコミットしてください。
`;
}

function readme({ name, description, kind }) {
  return `# ${name}

${description || ''}

## 使い方

${kind === 'html' ? 'index.html をブラウザで開きます。' : '（起動方法をここに書きます）'}
`;
}

function indexHtml({ name }) {
  const title = escapeHtml(name);
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { font-family: "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif; margin: 40px; line-height: 1.7; }
</style>
</head>
<body>
<h1>${title}</h1>
<p>ここから Claude Code で作っていきます。</p>
</body>
</html>
`;
}

// kind: 'html'（index.html を開くだけのアプリ） / 'empty'（中身は Claude Code に任せる）
function files({ name, description = '', kind = 'html' }) {
  const opts = { name, description, kind: kind === 'empty' ? 'empty' : 'html' };
  const out = {
    'CLAUDE.md': claudeMd(opts),
    'README.md': readme(opts),
    '.gitignore': '.DS_Store\nnode_modules/\n',
  };
  if (opts.kind === 'html') out['index.html'] = indexHtml(opts);
  return out;
}

module.exports = { files };
