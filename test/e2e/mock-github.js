// 偽の GitHub。7790: API とファイル、443: git（非公開の読み取りと、すべての書き込みはログイン必須）
const http = require('node:http'), https = require('node:https'), fs = require('node:fs'), { spawn, execFileSync } = require('node:child_process');
const R = process.env.REPOS; const CERT = process.env.CERT; const TOKEN = 'ghp_ALICEtoken0123456789abcd'; const WEAK = 'ghp_WEAKtoken00123456789abcd'; const BOB = 'ghp_BOBtoken000123456789abcd'; const CAROL = 'ghp_CAROLtoken0123456789abcd'; const DAVE = 'ghp_DAVEtoken00123456789abcd';
const DB = `${R}/db.json`; const db = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
const repo = (owner, name, x = {}) => ({ name, owner: { login: owner }, html_url: `https://github.com/${owner}/${name}`, description: null, private: false, fork: false, archived: false, default_branch: 'main', homepage: null, has_pages: false, ...x });
const who = (req) => ({ [`Bearer ${TOKEN}`]: 'alice', [`Bearer ${WEAK}`]: 'alice', [`Bearer ${BOB}`]: 'bob', [`Bearer ${CAROL}`]: 'carol', [`Bearer ${DAVE}`]: 'dave' })[req.headers.authorization];
http.createServer((req, res) => {
  const send = (c, b, h = {}) => { res.writeHead(c, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
  const u = new URL(req.url, 'http://x'); const me = who(req);
  // repos/down-名前 というファイルがある間は、そのアカウントの通信だけ切る（つながらないときの確認用）
  if (fs.existsSync(`${R}/down-${me || u.pathname.match(/^\/users\/([^/]+)/)?.[1].toLowerCase()}`)) return req.socket.destroy();
  if (req.headers.authorization && !me) return send(401, { message: 'Bad credentials' });
  const users = { alice: { id: 11, login: 'Alice', name: 'ありす' }, bob: { id: 22, login: 'bob', name: null }, carol: { id: 33, login: 'carol', name: 'キャロル' }, dave: { id: 44, login: 'dave', name: 'でいぶ' } };
  const all = db();
  const list = (o) => all.filter((r) => r.owner === o).map((r) => repo(r.owner === 'alice' ? 'Alice' : r.owner, r.name, r.x));
  if (u.pathname === '/user') return me ? send(200, users[me], { 'x-oauth-scopes': req.headers.authorization.includes('WEAK') ? 'gist' : 'repo, gist' }) : send(401, {});
  if (u.pathname === '/user/repos') return send(200, list(me));
  let m = u.pathname.match(/^\/users\/([^/]+)$/); if (m) return users[m[1].toLowerCase()] ? send(200, users[m[1].toLowerCase()]) : send(404, {});
  m = u.pathname.match(/^\/users\/([^/]+)\/repos$/); if (m) return setTimeout(() => send(200, list(m[1].toLowerCase()).filter((r) => !r.private)), 300);
  const gitShow = (owner, name, what) => execFileSync('git', ['-C', `${R}/${owner.toLowerCase()}/${name}.git`, ...what], { stdio: ['ignore', 'pipe', 'ignore'] });
  const visible = (owner, name) => all.some((r) => r.owner === owner.toLowerCase() && r.name === name && (!r.x?.private || me === r.owner));
  m = u.pathname.match(/^\/raw\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
  if (m) {
    try {
      if (!visible(m[1], m[2])) throw new Error('404');
      const body = gitShow(m[1], m[2], ['show', `${decodeURIComponent(m[3])}:${decodeURIComponent(m[4])}`]); res.writeHead(200); return res.end(body);
    } catch { res.writeHead(404); return res.end('404'); }
  }
  m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/$/);
  if (m) {
    if (!me) return send(403, { message: 'このテストでは、ログインせずに使うと回数を無駄にするので断る' });
    try { return send(200, String(gitShow(m[1], m[2], ['ls-tree', '--name-only', 'main'])).trim().split('\n').map((name) => ({ name, type: 'file' }))); } catch { return send(404, {}); }
  }
  send(404, {});
}).listen(7790, '127.0.0.1');
https.createServer({ key: fs.readFileSync(`${CERT}/key.pem`), cert: fs.readFileSync(`${CERT}/cert.pem`) }, (req, res) => {
  const u = new URL(req.url, 'https://x'); const m = u.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?(\/.*)$/);
  const auth = Buffer.from((req.headers.authorization || '').replace('Basic ', ''), 'base64').toString();
  const user = { [`alice:${TOKEN}`]: 'alice', [`bob:${BOB}`]: 'bob', [`carol:${CAROL}`]: 'carol', [`dave:${DAVE}`]: 'dave' }[auth.replace(/^[^:]+/, (x) => x.toLowerCase())]; const ok = user && m && user === m[1].toLowerCase();
  const rec = m && db().find((r) => r.owner === m[1].toLowerCase() && r.name === m[2]);
  const push = u.search.includes('receive-pack') || u.pathname.endsWith('git-receive-pack');
  if (!rec || ((rec.x?.private || push) && !ok)) { res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }); return res.end('Repository not found'); }
  const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: R, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: `/${m[1].toLowerCase()}/${m[2]}.git${m[3]}`, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '', REMOTE_USER: ok ? 'alice' : '', GIT_PROTOCOL: req.headers['git-protocol'] || '', ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}) } });
  req.pipe(child.stdin); let buf = Buffer.alloc(0), head = false;
  child.stdout.on('data', (d) => { if (head) return res.write(d); buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return; head = true; let code = 200; for (const l of buf.subarray(0, i).toString().split('\r\n')) { const [k, ...v] = l.split(': '); if (k === 'Status') code = parseInt(v[0]); else res.setHeader(k, v.join(': ')); } res.writeHead(code); res.write(buf.subarray(i + 4)); });
  child.stdout.on('end', () => res.end());
}).listen(443, '127.0.0.1');
