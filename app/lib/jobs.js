'use strict';
// 時間のかかる処理（ダウンロード・最新化・起動）の進み具合を、アプリごとに1つずつ持つ。
// 画面は一覧を読み直すたびにこれを見て「ダウンロード中…」や失敗の理由を出す。
const jobs = new Map(); // appId -> job
let seq = 0;

const isRunning = (id) => Boolean(jobs.get(id)?.running);

// fn(job) は成功時に知らせる文を返す。失敗したら throw する（err.needLogin があれば画面でログインを、err.showLog があれば起動ログを案内する）。
function run(id, kind, message, fn) {
  if (isRunning(id)) throw new Error('いま別の処理をしています。少し待ってください');
  const job = { seq: ++seq, kind, message, running: true, result: '', error: '', needLogin: '' };
  jobs.set(id, job);
  Promise.resolve()
    .then(() => fn(job))
    .then((result) => { job.result = result || ''; })
    .catch((err) => { job.error = err.message; job.needLogin = err.needLogin || ''; job.showLog = Boolean(err.showLog); })
    .finally(() => { job.running = false; });
  return job;
}

module.exports = { run, isRunning, get: (id) => jobs.get(id) || null, clear: (id) => jobs.delete(id) };
