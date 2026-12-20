// 見本データ  追加: node sample.js   まとめて削除: node sample.js remove
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

const dbFile = new URL('./data/board.db', import.meta.url);
const idFile = new URL('./data/sample-ids.json', import.meta.url);
if (!existsSync(dbFile)) { console.error('先に掲示板を一度起動してください。'); process.exit(1); }
const db = new DatabaseSync(dbFile, { timeout: 5000 });
db.exec('PRAGMA foreign_keys = ON');

const SAMPLES = [
  ['【見本】掲示板の使い方', 180, [
    ['見本・管理者', 'これは見本の投稿です。\n連絡や相談ごとに、スレッドを1つ立てて使います。'],
    ['見本・Aさん', '>>1\n返信番号を書くと、その投稿へのリンクになります。'],
  ]],
  ['【見本】会議室の予約について', 90, [
    ['見本・Aさん', '来週の会議室を予約したいのですが、空いている時間はありますか？'],
    ['見本・Bさん', '>>1\n火曜の午後なら空いています。'],
    ['見本・Aさん', '>>2\nありがとうございます。火曜の14時からでお願いします。'],
  ]],
  ['【見本】備品の補充をお願いします', 30, [
    ['', 'コピー用紙が残り少なくなっています。次の発注に追加をお願いします。'],
  ]],
];

db.exec('BEGIN IMMEDIATE');
if (process.argv[2] === 'remove') {
  const ids = existsSync(idFile) ? JSON.parse(readFileSync(idFile, 'utf8')) : [];
  const del = db.prepare('DELETE FROM threads WHERE id = ?');
  for (const id of ids) del.run(id);
  db.exec('COMMIT');
  rmSync(idFile, { force: true });
  console.log(`見本スレッドを${ids.length}件削除しました。`);
} else {
  if (existsSync(idFile)) { console.error('見本データはすでに入っています。'); process.exit(1); }
  const ids = SAMPLES.map(([title, minutesAgo, posts]) => {
    const start = Date.now() - minutesAgo * 60000;
    const at = (i) => start + i * 5 * 60000;
    const id = Number(db.prepare('INSERT INTO threads (title, updated_at) VALUES (?, ?)').run(title, at(posts.length - 1)).lastInsertRowid);
    posts.forEach(([name, body], i) => db.prepare('INSERT INTO posts (thread_id, no, name, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, i + 1, name || '名無しさん', body, at(i)));
    return id;
  });
  db.exec('COMMIT');
  writeFileSync(idFile, JSON.stringify(ids));
  console.log(`見本スレッドを${ids.length}件追加しました。`);
}
