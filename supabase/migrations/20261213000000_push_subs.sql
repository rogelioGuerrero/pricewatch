-- Suscripciones web push. Equivalente a la tabla push_subs de Appwrite
-- (create("any")): cualquier cliente puede INSERTAR (la identidad es el
-- endpoint); nadie puede leer/modificar/borrar salvo service_role (el
-- sender de notify.py), que bypassa RLS.
create table public.push_subs (
  id text primary key check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]*$' and char_length(id) <= 64),
  endpoint text not null check (char_length(endpoint) <= 500),
  keys text not null check (char_length(keys) <= 500),
  ua text check (char_length(ua) <= 250)
);
alter table public.push_subs enable row level security;
revoke all on public.push_subs from anon, authenticated, public;
grant insert on public.push_subs to anon, authenticated;
create policy push_subs_insert on public.push_subs
  for insert to anon, authenticated with check (true);
