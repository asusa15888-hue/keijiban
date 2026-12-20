-- 掲示板のデータベース設定。SupabaseのSQL Editorに全文を貼り付けて1回実行する。
-- 表は外から直接さわれない board スキーマに置き、公開するのは最後の6つの関数だけ。
begin;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema board;
revoke all on schema board from public;

create table board.threads (
  id bigint generated always as identity primary key,
  title text not null,
  hidden boolean not null default false,      -- trueにするとスレッドごと非表示
  updated_at timestamptz not null default now()
);
create table board.posts (
  id bigint generated always as identity primary key,
  thread_id bigint not null references board.threads(id) on delete cascade,
  no int not null,
  name text not null,
  body text not null,
  key_hash text,
  visitor text,                               -- 接続元を元に戻せない形にした値。90日で消去
  hidden boolean not null default false,      -- trueにすると「削除されました」と表示
  created_at timestamptz not null default now(),
  unique (thread_id, no)
);
create table board.reports (
  id bigint generated always as identity primary key,
  thread_id bigint not null references board.threads(id) on delete cascade,
  no int not null,
  reason text not null,
  created_at timestamptz not null default now()
);
create table board.bans (visitor text primary key, note text, created_at timestamptz not null default now());
create table board.ng_words (word text primary key check (word <> ''));
create table board.actions (visitor text not null, kind text not null, at timestamptz not null default now());
create table board.secret (salt text not null);
insert into board.secret values (encode(extensions.gen_random_bytes(32), 'hex'));
create index on board.threads (updated_at desc);
create index on board.posts (created_at) where visitor is not null;
create index on board.actions (kind, at);

alter table board.threads enable row level security;
alter table board.posts enable row level security;
alter table board.reports enable row level security;
alter table board.bans enable row level security;
alter table board.ng_words enable row level security;
alter table board.actions enable row level security;
alter table board.secret enable row level security;

-- ---------- 内部用 ----------
create function board.visitor() returns text language plpgsql set search_path = '' as $$
declare h jsonb; ip text;
begin
  h := nullif(current_setting('request.headers', true), '')::jsonb;
  ip := coalesce(h->>'cf-connecting-ip', btrim(split_part(h->>'x-forwarded-for', ',', 1)), 'unknown');
  if ip like '%:%' then  -- IPv6は同じ回線(/64)をひとまとめにする
    begin ip := pg_catalog.network(pg_catalog.set_masklen(ip::inet, 64))::text;
    exception when others then null; end;
  end if;
  return encode(extensions.digest((select salt from board.secret limit 1) || ip, 'sha256'), 'hex');
end $$;

create function board.clean(t text) returns text language sql immutable set search_path = '' as $$
  select regexp_replace(replace(replace(coalesce(t, ''), E'\r\n', E'\n'), E'\r', E'\n'), '^[\s　]+|[\s　]+$', '', 'g')
$$;

-- 回数制限。問題があればメッセージ、なければnullを返す
create function board.guard(v text, p_kind text, p_wait interval, p_hour int, p_all int) returns text
language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(v, 0));
  if exists (select 1 from board.bans b where b.visitor = v) then return '現在、書き込みが制限されています。'; end if;
  if exists (select 1 from board.actions a where a.visitor = v and a.kind = p_kind and a.at > now() - p_wait) then
    return '連続で送信できません。数秒待ってからもう一度送信してください。'; end if;
  if (select count(*) from board.actions a where a.visitor = v and a.kind = p_kind and a.at > now() - interval '1 hour') >= p_hour then
    return '送信回数が多すぎます。1時間ほど待ってからお試しください。'; end if;
  if (select count(*) from board.actions a where a.kind = p_kind and a.at > now() - interval '1 hour') >= p_all then
    return '現在、混み合っています。時間をおいてお試しください。'; end if;
  delete from board.actions a where a.at < now() - interval '1 day';
  update board.posts p set visitor = null where p.visitor is not null and p.created_at < now() - interval '90 days';
  insert into board.actions (visitor, kind) values (v, p_kind);
  return null;
end $$;

create function board.check_text(p_title text, p_name text, p_body text, p_key text) returns text
language plpgsql set search_path = '' as $$
begin
  if p_body = '' then return '本文を入力してください。'; end if;
  if length(p_title) > 80 then return 'タイトルは80文字以内にしてください。'; end if;
  if length(p_name) > 30 then return '名前は30文字以内にしてください。'; end if;
  if length(p_body) > 2000 then return '本文は2000文字以内にしてください。'; end if;
  if octet_length(coalesce(p_key, '')) > 64 then return '削除キーが長すぎます。'; end if;
  if (select count(*) from regexp_matches(p_body, 'https?://', 'gi')) > 3 then return 'URLは3つまでにしてください。'; end if;
  if exists (select 1 from board.ng_words w where position(lower(w.word) in lower(p_title || ' ' || p_name || ' ' || p_body)) > 0) then
    return '使用できない言葉が含まれています。'; end if;
  return null;
end $$;

create function board.insert_post(p_thread bigint, v text, p_name text, p_body text, p_key text) returns int
language plpgsql set search_path = '' as $$
declare n int;
begin
  select coalesce(max(p.no), 0) + 1 into n from board.posts p where p.thread_id = p_thread;
  insert into board.posts (thread_id, no, name, body, key_hash, visitor)
  values (p_thread, n, coalesce(nullif(p_name, ''), '名無しさん'), p_body,
    case when coalesce(p_key, '') <> '' then extensions.crypt(p_key, extensions.gen_salt('bf', 8)) end, v);
  update board.threads t set updated_at = now() where t.id = p_thread;
  return n;
end $$;

-- ---------- 公開する関数 ----------
create function public.board_list(p_q text default '', p_page int default 1) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare q text := lower(left(board.clean(p_q), 100)); pg int := least(greatest(coalesce(p_page, 1), 1), 100000); total int; rows jsonb;
begin
  with hit as (
    select t.* from board.threads t where not t.hidden and (q = '' or position(q in lower(t.title)) > 0
      or exists (select 1 from board.posts s where s.thread_id = t.id and not s.hidden and position(q in lower(s.body)) > 0))
  ), part as (select * from hit order by updated_at desc, id desc limit 20 offset (pg - 1) * 20)
  select (select count(*) from hit), coalesce(jsonb_agg(jsonb_build_object(
    'id', x.id, 'title', x.title, 'updated_at', x.updated_at,
    'replies', (select count(*) - 1 from board.posts p where p.thread_id = x.id),
    'excerpt', coalesce((select left(p.body, 120) from board.posts p where p.thread_id = x.id and p.no = 1 and not p.hidden), '')
  ) order by x.updated_at desc, x.id desc), '[]') into total, rows from part x;
  return jsonb_build_object('total', total, 'page', pg, 'pages', greatest(1, ceil(total / 20.0)), 'threads', rows);
end $$;

create function public.board_thread(p_id bigint) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce((select jsonb_build_object('id', t.id, 'title', t.title, 'posts', (
    select jsonb_agg(case when p.hidden then jsonb_build_object('no', p.no, 'hidden', true)
      else jsonb_build_object('no', p.no, 'name', p.name, 'body', p.body, 'created_at', p.created_at) end order by p.no)
    from board.posts p where p.thread_id = t.id))
  from board.threads t where t.id = p_id and not t.hidden),
  jsonb_build_object('error', 'このスレッドは存在しないか、削除されました。'))
$$;

create function public.board_new(p_title text, p_name text, p_body text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v text := board.visitor(); e text; tid bigint;
begin
  p_title := board.clean(p_title); p_name := board.clean(p_name); p_body := board.clean(p_body);
  if p_title = '' then return jsonb_build_object('error', 'タイトルを入力してください。'); end if;
  e := coalesce(board.check_text(p_title, p_name, p_body, p_key), board.guard(v, 'post', '5 seconds', 20, 300));
  if e is not null then return jsonb_build_object('error', e); end if;
  insert into board.threads (title) values (p_title) returning id into tid;
  perform board.insert_post(tid, v, p_name, p_body, p_key);
  return jsonb_build_object('id', tid);
end $$;

create function public.board_reply(p_id bigint, p_name text, p_body text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v text := board.visitor(); e text;
begin
  p_name := board.clean(p_name); p_body := board.clean(p_body);
  perform 1 from board.threads t where t.id = p_id and not t.hidden for update;
  if not found then return jsonb_build_object('error', 'このスレッドは存在しないか、削除されました。'); end if;
  if (select max(p.no) from board.posts p where p.thread_id = p_id) >= 1000 then
    return jsonb_build_object('error', '投稿が1000件に達しました。新しいスレッドを立ててください。'); end if;
  e := coalesce(board.check_text('', p_name, p_body, p_key), board.guard(v, 'post', '5 seconds', 20, 300));
  if e is not null then return jsonb_build_object('error', e); end if;
  return jsonb_build_object('no', board.insert_post(p_id, v, p_name, p_body, p_key));
end $$;

create function public.board_delete(p_id bigint, p_no int, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare e text; target board.posts;
begin
  perform 1 from board.threads t where t.id = p_id and not t.hidden for update;
  select * into target from board.posts p where p.thread_id = p_id and p.no = p_no and not p.hidden;
  if target.id is null then return jsonb_build_object('error', 'この投稿は存在しないか、削除されました。'); end if;
  e := board.guard(board.visitor(), 'delete', '1 second', 20, 1000);
  if e is not null then return jsonb_build_object('error', e); end if;
  if target.key_hash is null then return jsonb_build_object('error', 'この投稿には削除キーが設定されていません。消したい場合は通報してください。'); end if;
  if extensions.crypt(coalesce(p_key, ''), target.key_hash) <> target.key_hash then
    return jsonb_build_object('error', '削除キーが違います。'); end if;
  if p_no = 1 and not exists (select 1 from board.posts p where p.thread_id = p_id and p.no > 1) then
    delete from board.threads t where t.id = p_id;
    return jsonb_build_object('gone', true);
  end if;
  update board.posts p set hidden = true, name = '', body = '', key_hash = null where p.id = target.id;
  return jsonb_build_object('ok', true);
end $$;

create function public.board_report(p_id bigint, p_no int, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare e text;
begin
  p_reason := board.clean(p_reason);
  if p_reason = '' or length(p_reason) > 500 then return jsonb_build_object('error', '理由を500文字以内で入力してください。'); end if;
  if not exists (select 1 from board.posts p join board.threads t on t.id = p.thread_id
    where t.id = p_id and p.no = p_no and not p.hidden and not t.hidden) then
    return jsonb_build_object('error', 'この投稿は存在しないか、削除されました。'); end if;
  e := board.guard(board.visitor(), 'report', '5 seconds', 10, 300);
  if e is not null then return jsonb_build_object('error', e); end if;
  insert into board.reports (thread_id, no, reason) values (p_id, p_no, p_reason);
  return jsonb_build_object('ok', true);
end $$;

revoke all on all functions in schema board from public;
revoke all on function public.board_list(text, int), public.board_thread(bigint), public.board_new(text, text, text, text),
  public.board_reply(bigint, text, text, text), public.board_delete(bigint, int, text), public.board_report(bigint, int, text) from public;
grant execute on function public.board_list(text, int), public.board_thread(bigint), public.board_new(text, text, text, text),
  public.board_reply(bigint, text, text, text), public.board_delete(bigint, int, text), public.board_report(bigint, int, text) to anon, authenticated;
commit;
