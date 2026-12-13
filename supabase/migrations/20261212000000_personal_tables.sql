-- PriceWatch SV: seis tablas personales (equivalentes a APPWRITE_TABLES en
-- scripts/common.py). push_subs y TerraSAT quedan fuera por decision.
-- id TEXT conserva los ids originales de Appwrite; PK (user_id, id).

create table public.favs (
  user_id uuid not null default auth.uid()
    references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$'),
  sku text not null check (char_length(sku) <= 36),
  primary key (user_id, id)
);

create table public.compras (
  user_id uuid not null default auth.uid()
    references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$'),
  sku text not null check (char_length(sku) <= 36),
  paid double precision not null,
  date text not null check (char_length(date) <= 10),
  primary key (user_id, id)
);

create table public.targets (
  user_id uuid not null default auth.uid()
    references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$'),
  sku text not null check (char_length(sku) <= 36),
  target integer not null,
  primary key (user_id, id)
);

create table public.siman_watch (
  user_id uuid not null default auth.uid()
    references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$'),
  q text not null check (char_length(q) <= 120),
  talla text check (char_length(talla) <= 12),
  filtro text check (char_length(filtro) <= 200),
  primary key (user_id, id)
);

create table public.siman_muted (
  user_id uuid not null default auth.uid()
    references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$'),
  tkey text not null check (char_length(tkey) <= 250),
  primary key (user_id, id)
);

create table public.siman_seen (
  user_id uuid not null default auth.uid()
    references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$'),
  tkey text not null check (char_length(tkey) <= 250),
  price double precision not null,
  date text not null check (char_length(date) <= 10),
  primary key (user_id, id)
);

-- RLS: solo el dueno, solo autenticado; anon sin acceso alguno.
do $$
declare t text;
begin
  foreach t in array array['favs','compras','targets',
                           'siman_watch','siman_muted','siman_seen']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, public', t);
    execute format('grant select, insert, update, delete on public.%I '
                   'to authenticated', t);
    execute format($p$create policy %I on public.%I for all
      to authenticated
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id)$p$, t || '_owner', t);
  end loop;
end $$;
