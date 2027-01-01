'use strict';
// GitHub のログイン情報（トークン）を、git がふだん使う保管場所（Mac ならキーチェーン）に出し入れする。
// kanri のファイルには書かない。ここに入れておけば、ダウンロードも保存（送信）も同じ情報で通る。
const { execFile, execFileSync } = require('node:child_process');

const NO_PROMPT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };

// Mac で保管場所が設定されていない git でも、キーチェーンを使うようにする
let helperArgs = null;
function helper() {
  if (helperArgs) return helperArgs;
  helperArgs = [];
  if (process.platform === 'darwin') {
    try {
      execFileSync('git', ['config', '--get-all', 'credential.helper'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      helperArgs = ['-c', 'credential.helper=osxkeychain'];
    }
  }
  return helperArgs;
}

// git credential <fill|approve|reject>。画面やターミナルに入力を求めることは絶対にしない。
function credential(action, fields) {
  return new Promise((resolve) => {
    const child = execFile('git', [...helper(), '-c', 'core.askPass=', '-c', 'credential.interactive=false', 'credential', action], {
      timeout: 8000, env: { ...process.env, ...NO_PROMPT_ENV },
    }, (err, stdout) => resolve(err ? null : String(stdout)));
    child.stdin.on('error', () => {}); // git がすぐ終了したときの EPIPE を無視する
    child.stdin.end(`${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join('\n')}\n\n`);
  });
}

const target = (login) => ({ protocol: 'https', host: 'github.com', username: login });

// 覚えているトークン。無ければ null。
async function tokenFor(login) {
  const out = await credential('fill', target(login));
  if (!out) return null;
  const fields = Object.fromEntries(out.split('\n').filter(Boolean).map((line) => {
    const i = line.indexOf('=');
    return [line.slice(0, i), line.slice(i + 1)];
  }));
  // 別のアカウントのものが返ってきたときは使わない
  if (fields.username && fields.username.toLowerCase() !== login.toLowerCase()) return null;
  return fields.password || null;
}

// 保存できたら true。古いもの（期限切れなど）が残っていると上書きされないことがあるので、先に消す。
async function saveToken(login, token) {
  await credential('reject', target(login));
  await credential('approve', { ...target(login), password: token });
  return (await tokenFor(login)) === token;
}

const forgetToken = (login) => credential('reject', target(login));

module.exports = { helper, tokenFor, saveToken, forgetToken };
