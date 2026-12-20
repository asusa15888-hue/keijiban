import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { esc, render } from './views.js';

// .env があれば設定を読み込む(すでにある環境変数が優先)
const envFile = new URL('./.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const SITE_NAME = process.env.SITE_NAME || 'みんなの掲示板';
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1'; // 既定ではこのPCからのみ接続可
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const PER_PAGE = 20;
const MAX_POSTS = 1000;
const COOLDOWN_MS = 5000;
const LIMIT = { title: 80, name: 30, body: 2000, key: 64 };

// ---------- データベース ----------
const dataDir = new URL('./data/', import.meta.url);
mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(new URL('board.db', dataDir));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    no INTEGER NOT NULL,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    key_hash TEXT,
    created_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    UNIQUE (thread_id, no)
  );
  CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(updated_at DESC);
`);

const MATCH = `(?1 = '' OR instr(lower(t.title), lower(?1)) > 0 OR EXISTS (
  SELECT 1 FROM posts s WHERE s.thread_id = t.id AND s.deleted = 0 AND instr(lower(s.body), lower(?1)) > 0))`;
const sql = {
  count: db.prepare(`SELECT count(*) AS n FROM threads t WHERE ${MATCH}`),
  list: db.prepare(`SELECT t.*, (SELECT count(*) FROM posts p WHERE p.thread_id = t.id) AS posts,
    (SELECT CASE WHEN deleted THEN '' ELSE body END FROM posts p WHERE p.thread_id = t.id AND no = 1) AS excerpt
    FROM threads t WHERE ${MATCH} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?2 OFFSET ?3`),
  thread: db.prepare('SELECT * FROM threads WHERE id = ?'),
  posts: db.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY no'),
  post: db.prepare('SELECT * FROM posts WHERE thread_id = ? AND no = ?'),
  lastNo: db.prepare('SELECT coalesce(max(no), 0) AS n FROM posts WHERE thread_id = ?'),
  addThread: db.prepare('INSERT INTO threads (title, updated_at) VALUES (?, ?)'),
  addPost: db.prepare('INSERT INTO posts (thread_id, no, name, body, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  touch: db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?'),
  blank: db.prepare("UPDATE posts SET deleted = 1, name = '', body = '', key_hash = NULL WHERE id = ?"),
  dropThread: db.prepare('DELETE FROM threads WHERE id = ?'),
};

function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- 補助 ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);

function hashKey(key) {
  if (!key) return null;
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(key, salt, 32).toString('hex')}`;
}
function checkKey(key, stored) {
  if (!key || !stored) return false;
  const [salt, hash] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  return same(scryptSync(key, salt, 32), hash);
}
const isAdmin = (key) => ADMIN_KEY !== '' && same(Buffer.from(key), Buffer.from(ADMIN_KEY));

const dateFmt = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit',
});
const time = (ms) => ({ iso: new Date(ms).toISOString(), date: dateFmt.format(ms) });

// エスケープ後にURLと >>番号 だけをリンクにする
function formatBody(body) {
  return body.split(/(https?:\/\/[^\s<>"'、。」）]+|>>\d{1,4})/g).map((part, i) => {
    if (i % 2 === 0) return esc(part);
    if (part.startsWith('>>')) return `<a href="#p${part.slice(2)}">${esc(part)}</a>`;
    return `<a href="${esc(part)}" rel="nofollow ugc noopener noreferrer" target="_blank">${esc(part)}</a>`;
  }).join('');
}

// ---------- 画面 (HTMLは views フォルダ) ----------
const limits = Object.fromEntries(Object.entries(LIMIT).map(([k, n]) => [`limit_${k}`, n]));

function page(file, title, data, q = '') {
  return render('layout', {
    siteName: SITE_NAME, q,
    pageTitle: title ? `${title} | ${SITE_NAME}` : SITE_NAME,
    content: render(file, { ...limits, ...data }),
  });
}

const formData = (action, v, error, isNew) => ({
  action, error, isNew, v_title: v.title, v_body: v.body, v_name: v.name,
});

function listPage(q, current) {
  const total = sql.count.get(q).n;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const now = Math.min(current, pages);
  const link = (p) => `/?${new URLSearchParams({ ...(q && { q }), page: p })}`;
  const threads = sql.list.all(q, PER_PAGE, (now - 1) * PER_PAGE).map((t) => ({
    id: t.id, title: t.title, replies: t.posts - 1, excerpt: t.excerpt.slice(0, 120), ...time(t.updated_at),
  }));
  return page('list', q ? `「${q}」の検索結果` : '', {
    q, total, threads, hasThreads: threads.length > 0, hasPager: pages > 1, page: now, pages,
    prev: now > 1 ? link(now - 1) : '', next: now < pages ? link(now + 1) : '',
  }, q);
}

const newPage = (v, error) => page('new', 'スレッドを立てる', formData('/new', v, error, true));

function getThread(id) {
  const t = sql.thread.get(id);
  if (!t) throw new HttpError(404, 'このスレッドは存在しないか、削除されました。');
  return t;
}

function threadPage(id, v, error) {
  const t = getThread(id);
  const posts = sql.posts.all(id);
  return page('thread', t.title, {
    ...formData(`/thread/${id}#reply`, v, error, false),
    title: t.title, threadId: id, maxPosts: MAX_POSTS, full: posts.at(-1).no >= MAX_POSTS,
    posts: posts.map((p) => ({
      no: p.no, name: p.name, deleted: p.deleted, bodyHtml: formatBody(p.body), ...time(p.created_at),
    })),
  });
}

function getPost(id, no) {
  getThread(id);
  const p = sql.post.get(id, no);
  if (!p || p.deleted) throw new HttpError(404, 'この投稿は存在しないか、削除されました。');
  return p;
}

function deletePage(id, no, error) {
  const p = getPost(id, no);
  return page('delete', '投稿の削除', { threadId: id, no, error, excerpt: p.body.slice(0, 300) });
}

// ---------- 投稿処理 ----------
async function readForm(req) {
  // 他サイトからの投稿(CSRF)を拒否
  let originHost;
  try { originHost = req.headers.origin && new URL(req.headers.origin).host; } catch { originHost = 'invalid'; }
  if (originHost && originHost !== req.headers.host) throw new HttpError(403, '別のサイトからは投稿できません。');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, '送信内容が大きすぎます。');
    chunks.push(c);
  }
  const f = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const get = (k) => (f.get(k) || '').replace(/\r\n?/g, '\n');
  return { title: get('title').trim(), name: get('name').trim(), body: get('body').trim(), key: get('key'), website: get('website') };
}

function validate(v, isThread) {
  if (v.website) return '投稿できませんでした。';
  if (isThread && !v.title) return 'タイトルを入力してください。';
  if (!v.body) return '本文を入力してください。';
  for (const [k, label] of [['title', 'タイトル'], ['name', '名前'], ['body', '本文'], ['key', '削除キー']]) {
    if (v[k].length > LIMIT[k]) return `${label}は${LIMIT[k]}文字以内にしてください。`;
  }
  return null;
}

const recent = { post: new Map(), delete: new Map() };
function tooFast(kind, ip, wait) {
  const now = Date.now();
  const map = recent[kind];
  if (map.size > 5000) for (const [k, t] of map) if (now - t > COOLDOWN_MS) map.delete(k);
  if (now - (map.get(ip) || 0) < wait) return true;
  map.set(ip, now);
  return false;
}

function addPost(threadId, v, now) {
  const no = sql.lastNo.get(threadId).n + 1;
  if (no > MAX_POSTS) throw new HttpError(409, 'このスレッドは投稿数の上限に達しました。');
  sql.addPost.run(threadId, no, v.name || '名無しさん', v.body, hashKey(v.key), now);
  sql.touch.run(now, threadId);
  return no;
}

// ---------- ルーティング ----------
const SLOW = '連続で投稿できません。数秒待ってからもう一度送信してください。';

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const path = url.pathname;
  const isPost = req.method === 'POST';
  if (!isPost && req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'この操作には対応していません。');
  const ip = req.socket.remoteAddress;
  const html = (body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const go = (to) => { res.writeHead(303, { Location: to }); res.end(); };

  if (path === '/style.css') {
    const css = readFileSync(new URL('./public/style.css', import.meta.url));
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(css);
  }
  if (path === '/' && !isPost) {
    const current = Math.max(1, Math.trunc(Number(url.searchParams.get('page'))) || 1);
    return html(listPage((url.searchParams.get('q') || '').trim().slice(0, 100), current));
  }
  if (path === '/new') {
    if (!isPost) return html(newPage({}));
    const v = await readForm(req);
    const error = validate(v, true);
    if (error) return html(newPage(v, error), 400);
    if (tooFast('post', ip, COOLDOWN_MS)) return html(newPage(v, SLOW), 429);
    const id = transaction(() => {
      const now = Date.now();
      const threadId = sql.addThread.run(v.title, now).lastInsertRowid;
      addPost(threadId, v, now);
      return threadId;
    });
    return go(`/thread/${id}`);
  }
  let m = path.match(/^\/thread\/(\d{1,12})$/);
  if (m) {
    const id = Number(m[1]);
    if (!isPost) {
      const re = url.searchParams.get('re') || '';
      return html(threadPage(id, /^\d{1,4}$/.test(re) ? { body: `>>${re}\n` } : {}));
    }
    const v = await readForm(req);
    getThread(id);
    const error = validate(v, false);
    if (error) return html(threadPage(id, v, error), 400);
    if (tooFast('post', ip, COOLDOWN_MS)) return html(threadPage(id, v, SLOW), 429);
    return go(`/thread/${id}#p${transaction(() => addPost(id, v, Date.now()))}`);
  }
  m = path.match(/^\/thread\/(\d{1,12})\/delete\/(\d{1,4})$/);
  if (m) {
    const [id, no] = [Number(m[1]), Number(m[2])];
    if (!isPost) return html(deletePage(id, no));
    const { key } = await readForm(req);
    const p = getPost(id, no);
    if (tooFast('delete', ip, 1000)) return html(deletePage(id, no, '少し待ってからもう一度お試しください。'), 429);
    const admin = isAdmin(key);
    if (!admin && (key.length > LIMIT.key || !checkKey(key, p.key_hash))) {
      return html(deletePage(id, no, p.key_hash ? '削除キーが違います。' : 'この投稿には削除キーが設定されていないため、管理者のみ削除できます。'), 403);
    }
    // 1番を消すとき、返信がない場合か管理者の場合はスレッドごと削除
    if (no === 1 && (admin || sql.lastNo.get(id).n === 1)) { sql.dropThread.run(id); return go('/'); }
    sql.blank.run(p.id);
    return go(`/thread/${id}#p${no}`);
  }
  throw new HttpError(404, 'ページが見つかりません。');
}

http.createServer((req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  handle(req, res).catch((e) => {
    if (!(e instanceof HttpError)) console.error(e);
    const message = e instanceof HttpError ? e.message : 'エラーが発生しました。時間をおいてお試しください。';
    if (res.headersSent) return res.end();
    let body;
    try { body = page('error', 'エラー', { message }); } catch (e2) { console.error(e2); body = esc(message); } // HTMLの編集ミスでも止まらない
    res.writeHead(e.status || 500, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
}).listen(PORT, HOST, () => {
  console.log(`${SITE_NAME}: http://localhost:${PORT}`);
  if (HOST !== '0.0.0.0') return;
  console.log('同じネットワークの端末からは、次のどれかで開けます:');
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const a of list) if (a.family === 'IPv4' && !a.internal) console.log(`  http://${a.address}:${PORT}  (${name})`);
  }
});
