'use strict';
// README・HTML から名前と説明を読み取る部分（app/lib/about.js）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const a = require('../../app/lib/about');

const t = (name, got, want) => test(name, () => assert.deepStrictEqual(got, want));

t('ふつう', a.parseReadme('# 勤務カレンダー\n\n係の予定を**月ごと**に見る画面です。\n改行しても続く。\n\n## 使い方\nx'), { title: '勤務カレンダー', summary: '係の予定を月ごとに見る画面です。改行しても続く。' });
t('バッジと画像', a.parseReadme('[![b](x)](y)\n\n# 扶養 *チェック*\n![s](a.png)\n\n> [!NOTE]\n> 扶養の[条件](http://x)を確かめる\n'), { title: '扶養 チェック', summary: '扶養の条件を確かめる' });
t('見出しに説明', a.parseReadme('# kanri — Claude Code で作ったアプリの台帳\n'), { title: 'kanri', summary: 'Claude Code で作ったアプリの台帳' });
t('コードと箇条書きを飛ばす', a.parseReadme('# app\n```\nnpm i\n```\n- a\n- b\n\n| a |\n|---|\n\n本文です'), { title: '', summary: '本文です' });
t('雛形', a.parseReadme('# React + TypeScript + Vite\n\nThis template provides a minimal setup'), { title: '', summary: '' });
t('Next', a.parseReadme('This is a [Next.js](https://nextjs.org) project bootstrapped with create-next-app.\n\n## Getting Started\n\nFirst, run the development server:').title, '');
t('空', a.parseReadme(''), { title: '', summary: '' });
t('見出しだけ', a.parseReadme('# shift-calendar'), { title: 'shift-calendar', summary: '' });
t('CRLF と前書き', a.parseReadme('\uFEFF---\r\ntitle: x\r\n---\r\n# 名簿\r\n\r\n名簿を作る\r\n'), { title: '名簿', summary: '名簿を作る' });
t('下線の見出し', a.parseReadme('名簿づくり\n=====\n\n名簿を作る'), { title: '名簿づくり', summary: '名簿を作る' });
t('長い文', a.parseReadme('# x\n' + 'あ'.repeat(40) + '。' + 'い'.repeat(80)).summary, 'あ'.repeat(40) + '。');
t('HTML', a.parseHtml('<!doctype html><head><title>試合 &amp; 審判 タイムテーブル</title><meta name="description" content="試合の表を作る"></head>'), { title: '試合 & 審判 タイムテーブル', summary: '試合の表を作る' });
t('HTML 雛形', a.parseHtml('<title>Document</title>'), { title: '', summary: '' });
t('スクリプトを説明にしない', a.parseHtml('<script>var a="<title>"</script>').summary, '');
t('Shift_JIS', a.parseHtml(a.decode(Buffer.concat([Buffer.from('<meta charset="Shift_JIS"><title>'), Buffer.from([0x96, 0xbc, 0x95, 0xeb]), Buffer.from('</title>')]))).title, '名簿');
t('日本語を優先', a.pickTitle(['Shift Calendar App', '勤務カレンダー'], ['shift-calendar']), '勤務カレンダー');
t('リポジトリ名と同じ見出しは使わない', a.pickTitle(['Shift Calendar', ''], ['shift-calendar']), '');
t('英語しか無ければ英語', a.pickTitle(['Referee Board'], ['ref']), 'Referee Board');
t('ファイル選び', [a.choose(['readme.md', 'kenshin.html']), a.choose(['a.html', 'b.html'])], [{ readme: 'readme.md', html: 'kenshin.html' }, { readme: '', html: '' }]);
t('HTML の README', a.parseReadme('<h1 align="center">出欠ボード</h1>\n<p align="center">出欠を集める</p>'), { title: '出欠ボード', summary: '出欠を集める' });
t('kanri 自身の README', a.parseReadme(fs.readFileSync(path.join(__dirname, '../../README.md'), 'utf8')), { title: 'kanri', summary: 'GitHub にある自分のアプリを一覧にして、最終更新を見る・ダウンロードする・開く・保存するための Mac 用アプリです。' });
