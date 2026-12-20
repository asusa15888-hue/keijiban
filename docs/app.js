'use strict';
const SITE = 'みんなの掲示板';
const $ = (id) => document.getElementById(id);
const dateFmt = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit',
});

// 投稿内容は必ず文字として追加する(HTMLとして解釈させない)
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const time = (iso) => el('time', { dateTime: iso }, dateFmt.format(new Date(iso)));

function formatBody(text, id) {
  return text.split(/(https?:\/\/[^\s<>"'、。」）]+|>>\d{1,4})/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith('>>')) return el('a', { href: `#/t/${id}/${part.slice(2)}` }, part);
    return el('a', { href: part, target: '_blank', rel: 'nofollow ugc noopener noreferrer' }, part);
  });
}

class BoardError extends Error {}
async function call(name, args) {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new BoardError('この掲示板は準備中です。');
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
  } catch {
    throw new BoardError('接続できませんでした。通信状態を確認して、もう一度お試しください。');
  }
  if (!res.ok) {
    console.error(name, res.status, await res.text());
    throw new BoardError('エラーが発生しました。時間をおいてお試しください。');
  }
  const data = await res.json();
  if (data.error) throw new BoardError(data.error);
  return data;
}
const messageOf = (e) => {
  if (!(e instanceof BoardError)) console.error(e);
  return e instanceof BoardError ? e.message : 'エラーが発生しました。ページを開き直してください。';
};

function setStatus(text) {
  $('status').textContent = text;
  $('status').hidden = !text;
}
function show(view, title) {
  for (const s of document.querySelectorAll('[data-view]')) s.hidden = s.dataset.view !== view;
  document.title = title ? `${title} | ${SITE}` : SITE;
}

// 送信中の二重送信を防ぎ、失敗したら入力を残したまま理由を表示する
function onSubmit(form, action) {
  form.onsubmit = async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    const error = form.querySelector('.error');
    button.disabled = true;
    error.hidden = true;
    try {
      await action(Object.fromEntries(new FormData(form)));
    } catch (e) {
      error.textContent = messageOf(e);
      error.hidden = false;
    } finally {
      button.disabled = false;
    }
  };
}
function postForm(slot, isNew, action) {
  const form = $('post-form').content.firstElementChild.cloneNode(true);
  if (!isNew) form.querySelector('[data-title]').remove();
  form.querySelector('button').textContent = isNew ? 'スレッドを立てる' : '返信する';
  onSubmit(form, action);
  slot.replaceChildren(form);
  return form;
}
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };

async function openList(q, page, alive) {
  const data = await call('board_list', { p_q: q, p_page: page });
  if (!alive()) return;
  if (page > data.pages) return go(listHash(q, data.pages));
  $('list-title').textContent = q ? `「${q}」の検索結果 ${data.total}件` : 'スレッド一覧';
  $('threads').replaceChildren(...data.threads.map((t) => el('li', {}, el('a', { href: `#/t/${t.id}` },
    el('span', { className: 'count' }, el('b', {}, String(t.replies)), '返信'),
    el('span', { className: 'summary' }, el('strong', {}, t.title), el('span', { className: 'excerpt' }, t.excerpt)),
    time(t.updated_at)))));
  $('threads').hidden = data.threads.length === 0;
  $('none').hidden = data.threads.length > 0;
  $('none').textContent = q ? '見つかりませんでした。別のキーワードを試してください。' : 'まだスレッドがありません。最初の話題を書いてみましょう。';
  $('pager').replaceChildren(...(data.pages > 1 ? [
    ...(page > 1 ? [el('a', { href: listHash(q, page - 1) }, '前へ')] : []),
    el('span', {}, `${page} / ${data.pages}`),
    ...(page < data.pages ? [el('a', { href: listHash(q, page + 1) }, '次へ')] : []),
  ] : []));
  show('list', q ? `「${q}」の検索結果` : '');
}
const listHash = (q, page) => `#/${q || page > 1 ? `?${new URLSearchParams({ ...(q && { q }), page })}` : ''}`;

async function openThread(id, target, alive) {
  const t = await call('board_thread', { p_id: id });
  if (!alive()) return;
  $('title').textContent = t.title;
  const form = postForm($('reply-slot'), false, async (v) => {
    const { no } = await call('board_reply', { p_id: id, p_name: v.name, p_body: v.body, p_key: v.key });
    go(`#/t/${id}/${no}`);
  });
  $('posts').replaceChildren(...t.posts.map((p) => {
    const no = el('span', { className: 'no' }, String(p.no));
    if (p.hidden) return el('li', { id: `p${p.no}`, className: 'deleted' }, no, ' この投稿は削除されました');
    const reply = el('a', { href: `#/t/${id}/${p.no}` }, '返信');
    reply.onclick = (event) => {
      event.preventDefault();
      const box = form.elements.body;
      box.value += `${box.value && !box.value.endsWith('\n') ? '\n' : ''}>>${p.no}\n`;
      box.focus();
    };
    return el('li', { id: `p${p.no}` },
      el('div', { className: 'meta' }, no, el('b', {}, p.name), time(p.created_at), el('span', { className: 'acts' },
        reply, el('a', { href: `#/delete/${id}/${p.no}` }, '削除'), el('a', { href: `#/report/${id}/${p.no}` }, '通報'))),
      el('div', { className: 'body' }, ...formatBody(p.body, id)));
  }));
  show('thread', t.title);
  if (target) $(`p${target}`)?.scrollIntoView();
}

let run = 0; // 画面を切り替えたあとに届いた古い応答を捨てるための番号
let shown = '';
async function route() {
  const hash = location.hash || '#/';
  const id = ++run;
  const alive = () => id === run;
  const m = hash.match(/^#\/(t|delete|report)\/(\d{1,12})(?:\/(\d{1,4}))?$/);
  const back = m && `#/t/${m[2]}${m[3] ? `/${m[3]}` : ''}`;
  for (const a of document.querySelectorAll('[data-to-thread]')) a.href = back || '#/';

  // 同じスレッド内の >>番号 は読み込み直さず移動だけする
  if (m && m[1] === 't' && m[3] && shown === m[2] && $(`p${m[3]}`)) { setStatus(''); show('thread', $('title').textContent); return $(`p${m[3]}`).scrollIntoView(); }
  shown = '';
  window.scrollTo(0, 0);
  setStatus('');
  if (hash === '#/about') return show('about', 'ルールと個人情報の扱い');
  if (hash === '#/new') {
    postForm($('new-slot'), true, async (v) => {
      const t = await call('board_new', { p_title: v.title, p_name: v.name, p_body: v.body, p_key: v.key });
      go(`#/t/${t.id}`);
    });
    return show('new', 'スレッドを立てる');
  }
  if (m && m[1] !== 't' && m[3]) {
    const form = $(`${m[1]}-form`);
    const args = { p_id: Number(m[2]), p_no: Number(m[3]) };
    form.reset();
    form.querySelector('.error').hidden = true;
    onSubmit(form, m[1] === 'delete' ? async (v) => {
      const r = await call('board_delete', { ...args, p_key: v.key });
      go(r.gone ? '#/' : back);
    } : async (v) => {
      await call('board_report', { ...args, p_reason: v.reason });
      show('', '通報しました');
      setStatus('通報を受け付けました。管理者が内容を確認します。');
    });
    return show(m[1], m[1] === 'delete' ? '投稿の削除' : '通報');
  }
  show('');
  setStatus('読み込んでいます…');
  try {
    if (m) {
      await openThread(Number(m[2]), m[3], alive);
      if (alive()) shown = m[2];
    } else {
      const p = new URLSearchParams(hash.split('?')[1]);
      const q = (p.get('q') || '').slice(0, 100);
      $('search').elements.q.value = q;
      await openList(q, Math.max(1, Math.trunc(Number(p.get('page'))) || 1), alive);
    }
    if (alive()) setStatus('');
  } catch (e) {
    if (alive()) setStatus(messageOf(e));
  }
}

$('search').addEventListener('submit', (event) => {
  event.preventDefault();
  go(listHash(event.target.elements.q.value.trim(), 1));
});
addEventListener('hashchange', route);
route();
