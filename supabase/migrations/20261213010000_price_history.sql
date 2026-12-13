-- Historia durable de precios PriceSmart. prices.db vive en el cache de
-- Actions (evictable); Supabase es la copia de largo plazo. Solo
-- service_role (scripts de Actions) escribe y lee: RLS activo SIN
-- politicas + revoke a anon/authenticated = ningun cliente del navegador.

create table public.price_history (
  sku text not null check (char_length(sku) <= 64),
  date date not null,
  price integer,
  sign_price integer,
  saving double precision,
  in_stock smallint check (in_stock in (0, 1)),
  primary key (sku, date)
);
create index price_history_date_idx on public.price_history (date);

create table public.product_meta (
  sku text primary key check (char_length(sku) <= 64),
  title text,
  brand text,
  category text,
  slug text,
  image text
);

-- conteo de filas por dia: el reconcile compara dias locales vs remotos
-- con UNA lectura barata (PostgREST no agrega sin esto)
create view public.price_history_days
  with (security_invoker = true) as
  select date, count(*)::integer as n
  from public.price_history group by date;

alter table public.price_history enable row level security;
alter table public.product_meta enable row level security;
revoke all on public.price_history, public.product_meta,
  public.price_history_days from anon, authenticated, public;
