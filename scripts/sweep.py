"""
sweep.py - Snapshot del catalogo PriceSmart SV via Bloomreach Discovery.

Itera las 25 categorias raiz (cada una incluye subcategorias), pagina de
200 en 200, deduplica por master_sku, guarda el snapshot y lo compara
con el anterior para emitir eventos de variacion.

Uso:
    python scripts/sweep.py            # fetch + diff + eventos
    python scripts/sweep.py --dry      # solo diff entre los 2 ultimos snapshots
"""

import json
import os
import sqlite3
import sys
import time
import traceback
from datetime import datetime, timedelta

import history_store
import requests
from common import (
    ensure_prices_table,
    ensure_products_table,
    gh_error,
    gh_notice,
    gh_summary,
    gh_warning,
    prune_jsonl,
    read_events,
    sb_env,
    sb_rows,
    snapshot_is_synthetic,
    today_sv,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data")
SNAP_DIR = os.path.join(DATA_DIR, "snapshots")
EVENTS_LOG = os.path.join(DATA_DIR, "events.jsonl")
DB_PATH = os.path.join(DATA_DIR, "prices.db")

API = "https://www.pricesmart.com/api/br_discovery/getProductsByKeyword"
API_PRODUCT = "https://www.pricesmart.com/api/ct/getProduct"
CHANNEL = "1bad5650-9b56-4490-b3c5-2d50f86c6716"
# getProduct devuelve max 20 productos por llamada (verificado
# 2026-11-24: total>count si se pide mas); un lote mayor pierde
# productos en silencio
PRODUCT_BATCH = 20
COOKIE = (
    "vsf-locale=es-sv; vsf-currency=USD; vsf-country=sv; "
    f"vsf-store=SV; vsf-channel={CHANNEL}"
)
FL = ",".join([
    "pid", "title", "brand", "slug", "master_sku", "currency",
    "thumb_image",
    "price_SV", "sign_price_SV", "original_price_without_saving_SV",
    "saving_amount_SV", "availability_SV", "inventory_SV",
])
ROWS = 200
SLEEP = 0.4  # educado: ~2.5 req/s
MIN_MOVE_PCT = 1.0  # cambios de precio <1% son ruido, no evento

# Categorias raiz es-sv (del sitemap; la query del padre incluye hijos)
CATEGORIES = {
    "G10D03": "Alimentos", "U11D13": "Audiologia", "A10D20": "Automotriz",
    "B10D27": "Bebe", "C10D29": "Computadoras y tablets", "S30D26": "Deportes",
    "S20D23": "Electrodomesticos", "E10D24": "Electronicos", "L10D22": "Equipaje",
    "O20D30": "Exteriores", "H10D21": "Ferreteria", "H30D22": "Hogar",
    "J10D44": "Joyeria y relojes", "T10D46": "Juguetes", "G10D08014": "Licor",
    "M10D43": "Linea blanca", "P10D51": "Mascotas", "F10D40": "Moda",
    "F20D27": "Muebles", "O10D25": "Oficina", "U10D72": "Optica",
    "T20D42": "Peliculas/musica/libros", "S10D45": "Temporada",
    "H20D09": "Salud y belleza", "R10D22": "Restaurantes",
}

FIELDS = ["title", "brand", "slug", "thumb_image", "price_SV", "sign_price_SV",
          "original_price_without_saving_SV", "saving_amount_SV",
          "inventory_SV", "availability_SV"]

# una sola sesion para todo el barrido: keep-alive TLS + gzip (el batch
# de ct/getProduct pesa ~220KB/producto sin comprimir). urllib abria
# conexion nueva en cada pagina y cada lote de clubes.
SESSION = requests.Session()
PS_HEADERS = {"cookie": COOKIE, "accept": "application/json"}


def fetch_category(cat_key):
    """Pagina una categoria completa; devuelve docs y el numFound reportado."""
    docs, start, num_found = [], 0, None
    while True:
        body = [{
            "url": f"https://www.pricesmart.com/es-sv/categoria/{cat_key}",
            "start": start, "q": cat_key, "fq": [],
            "search_type": "category", "rows": ROWS,
            "account_id": "7024", "auth_key": "ev7libhybjg5h1d1",
            "request_id": int(time.time() * 1000),
            "domain_key": "pricesmart_bloomreach_io_es",
            "fl": FL, "view_id": "SV",
        }]
        for attempt in range(2):
            try:
                response = SESSION.post(API, json=body, headers=PS_HEADERS,
                                        timeout=30)
                response.raise_for_status()
                resp = response.json()["response"]
                count, page = resp["numFound"], resp["docs"]
                if (type(count) is not int or count < 0
                        or not isinstance(page, list)
                        or any(not isinstance(d, dict)
                               or not (d.get("master_sku") or d.get("pid"))
                               for d in page)):
                    raise ValueError("respuesta de catalogo invalida")
                if not page and start < (num_found if num_found is not None
                                         else count):
                    raise ValueError("categoria incompleta: pagina vacia")
                break
            except Exception:
                if attempt:
                    raise
                time.sleep(3)
        if num_found is None:
            num_found = count
        docs.extend(page)
        start += len(page)
        if start >= num_found:
            break
        time.sleep(SLEEP)
    return docs, num_found


def sweep():
    """Fetch del catalogo completo; devuelve ({sku: producto},
    {categorias que fallaron})."""
    products, failed = {}, set()
    for cat_key, cat_name in CATEGORIES.items():
        try:
            docs, num_found = fetch_category(cat_key)
        except Exception as e:
            print(f"  ! {cat_name}: fallo ({e})")
            failed.add(cat_name)
            continue
        for d in docs:
            sku = str(d.get("master_sku") or d.get("pid"))
            if sku in products:
                continue
            p = {f: d.get(f) for f in FIELDS}
            p["category"] = cat_name
            # saving_amount_SV viene como string negativo ("-2.2" = $2.20)
            try:
                p["saving_usd"] = abs(float(p["saving_amount_SV"]))
            except (TypeError, ValueError):
                p["saving_usd"] = 0.0
            products[sku] = p
        print(f"  {cat_name}: {len(docs)}/{num_found} docs "
              f"({len(products)} unicos acumulados)")
        time.sleep(SLEEP)
    return products, failed


def load_previous_snapshot():
    """Devuelve el snapshot mas reciente, prefiriendo uno real
    (los sinteticos del demo no deben contaminar el diff de produccion)."""
    if not os.path.isdir(SNAP_DIR):
        return None, None
    snaps = sorted(os.listdir(SNAP_DIR))
    if not snaps:
        return None, None
    real = [s for s in snaps
            if not snapshot_is_synthetic(os.path.join(SNAP_DIR, s))]
    last = real[-1] if real else snaps[-1]
    with open(os.path.join(SNAP_DIR, last), encoding="utf-8") as f:
        return last[:-5], json.load(f)


def prune_snapshots(keep=7):
    """Retiene solo los ultimos `keep` snapshots: sirven para el diff
    del dia siguiente; la historia longitudinal ya vive en prices.db."""
    snaps = sorted(f for f in os.listdir(SNAP_DIR) if f.endswith(".json"))
    for s in snaps[:-keep]:
        os.remove(os.path.join(SNAP_DIR, s))
        print("snapshot antiguo eliminado:", s)


def cleanup_synthetic():
    """Purga snapshots/filas demo cuando ya hay suficiente historia real."""
    snaps = sorted(os.listdir(SNAP_DIR)) if os.path.isdir(SNAP_DIR) else []
    real, synt = [], []
    for s in snaps:
        path = os.path.join(SNAP_DIR, s)
        (synt if snapshot_is_synthetic(path) else real).append(s)
    if len(real) < 5:
        return
    first_real = real[0][:-5]
    for s in synt:
        os.remove(os.path.join(SNAP_DIR, s))
        print("snapshot sintetico eliminado:", s)
    conn = sqlite3.connect(DB_PATH)
    conn.execute("DELETE FROM prices WHERE date < ?", (first_real,))
    n = conn.total_changes
    conn.commit()
    conn.close()
    if n:
        print("filas demo eliminadas de prices.db:", n)


def history_index():
    """Indice de prices.db: skus conocidos, ultimo estado por sku,
    y ultima fecha con stock (para 'dias fuera')."""
    known, last, last_in = set(), {}, {}
    if not os.path.exists(DB_PATH):
        return known, last, last_in
    conn = sqlite3.connect(DB_PATH)
    try:
        for sku, price, d, st in conn.execute(
                "SELECT sku, price, date, in_stock FROM prices "
                "ORDER BY sku, date"):
            known.add(sku)
            last[sku] = (price, d)
            if st:
                last_in[sku] = d
    except sqlite3.OperationalError:
        pass
    conn.close()
    return known, last, last_in


def _days_between(d_old, d_new):
    try:
        return (datetime.strptime(d_new, "%Y-%m-%d")
                - datetime.strptime(d_old, "%Y-%m-%d")).days
    except (TypeError, ValueError):
        return None


def _move_type(p_new, p_old, sv_new):
    """Bajada sin letrero de ahorro = 'rebaja' (rebaja silenciosa, suele
    ser permanente); con letrero es mecanica de promo ('bajo')."""
    if p_new < p_old:
        return "rebaja" if not sv_new else "bajo"
    return "subio"


def diff(prev, cur, today=None, known=None, last=None, last_in=None):
    """Genera eventos comparando snapshots {sku: {price_SV, inventory_SV,...}}.

    - 'reaparecio' fusiona la vuelta de stock con el cambio de precio
      (un solo evento dice: volvio tras N dias, antes $X ahora $Y).
    - 'regreso' (volvio al catalogo tras haber salido) se distingue de
      'nuevo' (SKU jamas visto) consultando la historia en prices.db.
    """
    known, last, last_in = known or set(), last or {}, last_in or {}
    events = []
    for sku, p in cur.items():
        if sku not in prev:
            if sku in known:  # salio del catalogo y regreso: NO es nuevo
                lp, ld = last.get(sku, (None, None))
                e = {"sku": sku, "type": "regreso", "title": p["title"],
                     "price": p["price_SV"], "prev_price": lp,
                     "days_out": _days_between(ld, today)}
                if lp and p["price_SV"] and p["price_SV"] != lp:
                    e["from"], e["to"] = lp, p["price_SV"]
                    e["pct"] = round((p["price_SV"] - lp) / lp * 100, 1)
                events.append(e)
            else:
                events.append({"sku": sku, "type": "nuevo",
                               "title": p["title"], "price": p["price_SV"]})
            continue
        old = prev[sku]
        p_new, p_old = p.get("price_SV"), old.get("price_SV")
        price_changed = (p_new is not None and p_old is not None
                         and p_new != p_old)
        pct = (round((p_new - p_old) / p_old * 100, 1)
               if price_changed and p_old else None)
        # filtro de ruido: jitter <1% no es evento (movimientos que importan)
        if pct is not None and abs(pct) < MIN_MOVE_PCT:
            price_changed, pct = False, None
        sv_new, sv_old = p.get("saving_usd") or 0, old.get("saving_usd") or 0
        # Si el precio sube justo hasta el precio regular (lo que costaba
        # sin el letrero), no "subio": termino la oferta. Un solo evento.
        offer_reverted = (sv_old > 0 and sv_new == 0
                          and price_changed and p_new > p_old
                          and abs(p_new - (p_old + round(sv_old * 100))) <= 5)
        if offer_reverted:
            events.append({"sku": sku, "type": "oferta_termino",
                           "title": p["title"], "price": p_new,
                           "from": p_old, "to": p_new, "pct": pct})
            price_changed = False
        s_new = p.get("inventory_SV") == "in stock"
        s_old = old.get("inventory_SV") == "in stock"
        if s_new != s_old:
            if s_new:
                # Volvio: un solo evento cubre el cambio de precio si hubo
                e = {"sku": sku, "type": "reaparecio", "title": p["title"],
                     "price": p_new, "prev_price": p_old,
                     "days_out": _days_between(last_in.get(sku), today)}
                if price_changed:
                    e["from"], e["to"], e["pct"] = p_old, p_new, pct
                events.append(e)
            else:
                events.append({"sku": sku, "type": "agotado",
                               "title": p["title"], "price": p_new})
                if price_changed:
                    events.append({
                        "sku": sku,
                        "type": _move_type(p_new, p_old, sv_new),
                        "title": p["title"], "from": p_old, "to": p_new,
                        "delta": p_new - p_old, "pct": pct})
        elif price_changed:
            events.append({
                "sku": sku, "type": _move_type(p_new, p_old, sv_new),
                "title": p["title"], "from": p_old, "to": p_new,
                "delta": p_new - p_old, "pct": pct})
        # Oferta con letrero: cambia el ahorro sin que cambie el precio
        if sv_new != sv_old:
            if sv_new > sv_old:
                events.append({"sku": sku, "type": "oferta",
                               "title": p["title"], "saving": sv_new,
                               "price": p_new})
            elif not sv_new and not offer_reverted:
                # el letrero desaparecio del todo (sv_new==0). Si solo
                # menguo (2.00 -> 0.50) la oferta sigue activa: no es
                # "termino" aunque el ahorro baje
                events.append({"sku": sku, "type": "oferta_termino",
                               "title": p["title"], "price": p_new})
    for sku, old in prev.items():
        if sku not in cur:
            events.append({"sku": sku, "type": "salio_del_catalogo",
                           "title": old["title"], "price": old.get("price_SV")})
    return events


def club_stock_diff(date, skus, products):
    """Transiciones de stock por club para los skus dados: compara la
    corrida actual contra la fecha anterior registrada en club_stock.
    Devuelve eventos club_agotado / club_volvio / se_agota (velocidad:
    la cantidad cae >=40% sin llegar a cero — 'se vende rapido')."""
    if not os.path.exists(DB_PATH):
        return []
    conn = sqlite3.connect(DB_PATH)
    try:
        prev_date = conn.execute(
            "SELECT MAX(date) FROM club_stock WHERE date < ?",
            (date,)).fetchone()[0]
        if not prev_date:
            return []
        prev = {(s, c): (st, q) for s, c, st, q in conn.execute(
            "SELECT sku, club, in_stock, qty FROM club_stock "
            "WHERE date = ?", (prev_date,))}
        cur = conn.execute(
            "SELECT sku, club, club_name, in_stock, qty FROM club_stock "
            "WHERE date = ?", (date,)).fetchall()
    except sqlite3.OperationalError:
        return []
    finally:
        conn.close()
    events = []
    for sku, club, name, st, qty in cur:
        if sku not in skus:
            continue
        old = prev.get((sku, club))
        if old is None:
            continue
        o_st, o_qty = old
        if o_st != st:
            events.append({
                "sku": sku,
                "type": "club_volvio" if st else "club_agotado",
                "title": (products.get(sku) or {}).get("title", sku),
                "price": (products.get(sku) or {}).get("price_SV"),
                "club": name, "prev_date": prev_date})
        elif st and qty is not None and o_qty and qty <= o_qty * 0.6 \
                and o_qty - qty >= 2:
            events.append({
                "sku": sku, "type": "se_agota",
                "title": (products.get(sku) or {}).get("title", sku),
                "price": (products.get(sku) or {}).get("price_SV"),
                "club": name, "qty_from": o_qty, "qty_to": qty,
                "prev_date": prev_date})
    return events


# el DDL de prices/products vive en common.py (ensure_*_table): lo
# comparten record_history, fetch_club_stock y la restauracion de
# history_store — una sola definicion, jamas divergentes


def _fav_product_meta(prod, variant):
    """Fila `products` para un favorito que ya no sale en el listado:
    title/brand/category/slug salen del getProduct; image queda NULL.
    Devuelve None si no hay titulo usable — sin el no se inserta."""
    cur = prod["masterData"]["current"]
    title = cur.get("name")
    if not isinstance(title, str) or not title:
        return None
    mv = (variant.get("masterVariant") or cur.get("masterVariant")
          or variant)
    attrs = mv.get("attributesRaw") or []
    brand = next((a.get("value") for a in attrs
                  if isinstance(a, dict) and a.get("name") == "brand"),
                 "")
    if not isinstance(brand, str):
        brand = ""
    cats = cur.get("categories") or []
    category = (cats[0].get("name") or "") \
        if cats and isinstance(cats[0], dict) else ""
    return (variant["sku"], title, brand, category,
            cur.get("slug"), None)


def fetch_club_stock(skus, date, favs=None):
    """Nivel 2: stock por club SV para los skus dados (lotes de
    PRODUCT_BATCH).
    Guarda en club_stock(sku,date,club,nombre,en_stock,qty).
    Con `favs` (lista del usuario) ademas anota fav_skus.last_seen y
    siembra la meta en `products` cuando el sku aun no tiene fila —
    un favorito descatalogado conserva titulo/marca/ultimo precio.
    Devuelve cuantos lotes fallaron (0 = todos respondieron)."""
    skus = sorted(skus)
    if not skus:
        return 0
    favs = favs or set()
    conn = sqlite3.connect(DB_PATH)
    conn.execute("""CREATE TABLE IF NOT EXISTS club_stock (
        sku TEXT, date TEXT, club TEXT, club_name TEXT,
        in_stock INT, qty INT, PRIMARY KEY (sku, date, club))""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_club_stock_date "
                 "ON club_stock(date)")
    conn.execute("""CREATE TABLE IF NOT EXISTS fav_skus (
        sku TEXT PRIMARY KEY, last_seen TEXT)""")
    ensure_products_table(conn)
    rows, fav_seen, fav_meta = [], [], []
    # cobertura de la lista del usuario: favs pedidos, devueltos por
    # getProduct y con al menos una fila de club SV — el diagnostico
    # va a anotaciones publicas y al resumen del run
    fav_req = favs & set(skus)
    fav_back, fav_rows = set(), set()
    n_batches = (len(skus) + PRODUCT_BATCH - 1) // PRODUCT_BATCH
    n_failed = n_trunc = 0
    for i in range(0, len(skus), PRODUCT_BATCH):
        batch = skus[i:i + PRODUCT_BATCH]
        body = [{"skus": batch},
                {"products": "getProductBySKU",
                 "metadata": {"channelId": CHANNEL}}]
        try:
            prods = SESSION.post(API_PRODUCT, json=body,
                                 headers=PS_HEADERS,
                                 timeout=60).json()["data"]["products"]
            res = prods["results"]
        except Exception as e:
            n_failed += 1
            print(f"  ! club_stock batch {i}: fallo ({e})")
            continue
        tot = prods.get("total")
        if isinstance(tot, int) and tot > len(res):
            # guardia: si el tope por llamada baja (o el lote crece),
            # el resto del lote se pierde sin error — que se vea
            n_trunc += 1
            print(f"  ! getProduct lote {i}: {len(res)} de {tot} "
                  "productos (truncado)")
            gh_warning("getProduct",
                       f"respuesta truncada: {len(res)} de {tot} "
                       f"en el lote {i}")
        for prod in res:
            for v in prod["masterData"]["current"]["allVariants"]:
                chans = (v.get("availability") or {}).get("channels", {}) \
                        .get("results", [])
                n0 = len(rows)
                for c in chans:
                    key = c["channel"]["key"]
                    if not key.startswith("67"):
                        continue  # solo canales SV (67xx + canal nacional "67")
                    name = (c["channel"].get("nameAllLocales")
                            or [{"value": key}])[0]["value"]
                    a = c["availability"]
                    rows.append((v["sku"], date, key, name,
                                 int(a["isOnStock"]),
                                 a["availableQuantity"]))
                sku_v = v.get("sku")
                if sku_v in favs:
                    fav_back.add(sku_v)
                    if len(rows) > n0:
                        fav_rows.add(sku_v)
                    fav_seen.append((sku_v, date))
                    try:
                        m = _fav_product_meta(prod, v)
                        if m:
                            fav_meta.append(m)
                    except Exception:
                        pass   # meta incompleta no rompe el lote
        time.sleep(SLEEP)
    conn.executemany(
        "INSERT OR REPLACE INTO club_stock VALUES (?,?,?,?,?,?)", rows)
    conn.executemany(
        "INSERT OR REPLACE INTO fav_skus VALUES (?,?)", fav_seen)
    # el listado Bloomreach manda: solo se siembra la meta cuando el
    # sku aun no tiene fila en products (INSERT OR IGNORE, jamas pisa)
    conn.executemany(
        "INSERT OR IGNORE INTO products VALUES (?,?,?,?,?,?)", fav_meta)
    # poda: club_stock crecia ~2000 filas/dia sin tope. Quedan 90 dias
    # + las 2 fechas mas recientes (la penultima es la linea base del
    # diff: sin ella el proximo run no tendria con que comparar)
    cutoff = (datetime.strptime(date, "%Y-%m-%d").date()
              - timedelta(days=90)).isoformat()
    conn.execute(
        "DELETE FROM club_stock WHERE date < ? AND date NOT IN "
        "(SELECT DISTINCT date FROM club_stock ORDER BY date DESC LIMIT 2)",
        (cutoff,))
    conn.commit()
    conn.close()
    if n_failed:
        # annotation publica del run: lotes caidos = huecos mudos en el
        # stock por club (antes el 'continue' los tragaba en silencio)
        print(f"::warning::club_stock: {n_failed}/{n_batches} "
              "lotes fallidos")
    if favs:
        fav_nochan = sorted(fav_back - fav_rows)
        fav_missing = sorted(fav_req - fav_back)
        line = (f"favs: leidos={len(favs)} solicitados={len(fav_req)} "
                f"devueltos={len(fav_back)} con_stock={len(fav_rows)} "
                f"sin_canales={len(fav_nochan)} "
                f"no_devueltos={len(fav_missing)} "
                f"lotes_fallidos={n_failed}/{n_batches} "
                f"candidatos={len(skus)} truncados={n_trunc}")
        print(line)
        gh_summary("### Favoritos / stock por club\n- " + line)
        if len(fav_rows) < len(favs) or n_failed or n_trunc:
            extra = ""
            if fav_nochan:
                extra += " sin_canales=[" + ",".join(fav_nochan[:8]) + "]"
            if fav_missing:
                extra += (" no_devueltos=["
                          + ",".join(fav_missing[:8]) + "]")
            gh_warning("favs", line + extra)
        else:
            gh_notice("favs", line)
    return n_failed


def record_history(products, date, skip=None):
    """Anexa el snapshot a prices.db: historia longitudinal por sku/dia.
    'skip' excluye skus heredados de categorias que no respondieron
    (no se observaron hoy: no se fabrica un dato)."""
    conn = sqlite3.connect(DB_PATH)
    ensure_prices_table(conn)
    ensure_products_table(conn)
    items = [(sku, p) for sku, p in products.items()
             if not (skip and sku in skip)]
    conn.executemany(
        "INSERT OR REPLACE INTO prices VALUES (?,?,?,?,?,?)",
        [(sku, date, p.get("price_SV"), p.get("sign_price_SV"),
          p.get("saving_usd"), int(p.get("inventory_SV") == "in stock"))
         for sku, p in items])
    conn.executemany(
        "INSERT OR REPLACE INTO products VALUES (?,?,?,?,?,?)",
        [(sku, p.get("title"), p.get("brand"), p.get("category"),
          p.get("slug"), p.get("thumb_image")) for sku, p in items])
    conn.commit()
    conn.close()


def _history_sync(today):
    """Copia durable de prices.db en Supabase: jamas tumba el run —
    reconcile no lanza y aun asi se envuelve en un try de cinturon;
    el resumen va a anotaciones publicas del run."""
    try:
        r = history_store.reconcile(today=today)
    except Exception as e:
        r = {"error": f"{type(e).__name__}: {e}"}
    if r.get("error"):
        gh_warning("historia", f"sync fallo: {r['error']}")
    elif r.get("skipped"):
        gh_notice("historia", f"sync omitido: {r['skipped']}")
    else:
        line = (f"historia: subidos {r['uploaded_days']} dias/"
                f"{r['uploaded_rows']} filas, restaurados "
                f"{r['restored_days']} dias/{r['restored_rows']} filas, "
                f"meta +{r['meta_up']}/-{r['meta_down']}")
        gh_notice("historia", line)
        gh_summary(f"- {line}")


def favs_remote():
    """SKUs de la lista del usuario en Supabase (si hay service key en env).
    La tabla es del proyecto personal: una sola usuaria, pocos rows.
    Una falla ya no pasa en silencio: ::warning:: publico del run."""
    if not all(sb_env()):
        gh_warning("favs", "Supabase no configurado: 0 favoritos")
        return set()
    try:
        rows = sb_rows("favs", strict=True)
    except Exception as e:
        print(f"  (favs remotos no disponibles: {e})")
        gh_warning("favs",
                   f"lectura de Supabase fallo: {type(e).__name__}: {e}")
        return set()
    favs = {str(x.get("sku")) for x in rows if x.get("sku")}
    if not favs:
        gh_warning("favs", "tabla favs sin filas legibles (0 favoritos)")
    return favs


def _priority_watch(pri, rest, cap):
    """Ofertas + lista del usuario nunca quedan fuera del cap; los
    eventos recientes llenan el resto."""
    return set(sorted(pri)
               + [s for s in sorted(rest) if s not in pri][:cap])


def stock_candidates(today, products, favs=None, events=None):
    """SKUs a vigilar diario: ofertas activas + lista del usuario +
    cualquier producto con evento en los ultimos 14 dias. `events`
    (lista ya leida del log) evita releer el archivo entero; None lo
    lee como siempre."""
    pri = {s for s, p in products.items()
           if (p.get("saving_usd") or 0) > 0}
    pri |= favs or set()
    rest = set()
    try:
        from datetime import timedelta
        lim = (datetime.strptime(today, "%Y-%m-%d")
               - timedelta(days=14)).strftime("%Y-%m-%d")
        if events is None:
            events = read_events(EVENTS_LOG)
        for e in events:
            if e.get("date", "") >= lim and e.get("sku"):
                rest.add(e["sku"])
    except Exception:
        pass
    return _priority_watch(pri, rest, 400)


def append_events(events, today):
    """Escribe eventos al log sin duplicar (mismo date+sku+type+club)."""
    existing = set()
    if os.path.exists(EVENTS_LOG):
        for line in open(EVENTS_LOG, encoding="utf-8"):
            try:
                e = json.loads(line)
                existing.add((e.get("date"), e.get("sku"), e.get("type"),
                              e.get("club")))
            except Exception:
                pass
    new = [e for e in events
           if (today, e.get("sku"), e.get("type"), e.get("club"))
           not in existing]
    if new:
        with open(EVENTS_LOG, "a", encoding="utf-8") as f:
            for e in new:
                e["date"] = today
                f.write(json.dumps(e, ensure_ascii=False) + "\n")
    print(f"Eventos anexados a {EVENTS_LOG}: {len(new)}")
    prune_log()
    return new


def prune_log(keep_days=45):
    """Recorta el log a los ultimos `keep_days` dias: el sitio solo
    muestra los ultimos 200 eventos y el digest solo lee hoy; la
    historia longitudinal vive en prices.db."""
    prune_jsonl(EVENTS_LOG, keep_days)


def main():
    os.makedirs(SNAP_DIR, exist_ok=True)
    # Fecha SV (GMT-6): alineada con notify.py — con UTC puro un run
    # tardio (>6pm UTC) quedaba fechado "maniana" y el digest lo perdia
    today = today_sv()

    if "--stock-check" in sys.argv:
        # Chequeo diario ligero: solo stock por club de candidatos,
        # sin barrer el catalogo. Detecta velocidad de venta (se_agota).
        prev_name, prev_full = load_previous_snapshot()
        cur = prev_full["products"] if prev_full else {}
        favs = favs_remote()
        cands = stock_candidates(today, cur, favs)
        print(f"[{today}] Stock-check: {len(cands)} candidatos "
              f"(ofertas + lista + eventos recientes)")
        fetch_club_stock(cands, today, favs=favs)
        events = club_stock_diff(today, cands, cur)
        print(f"Transiciones/velocidad: {len(events)}")
        for e in events[:15]:
            print(f"  {e['type']:>12} | {e['title'][:50]} | {e['club']}"
                  + (f" {e['qty_from']}->{e['qty_to']}"
                     if e["type"] == "se_agota" else ""))
        append_events(events, today)
        return

    if "--dry" not in sys.argv:
        prev_name, prev_full = load_previous_snapshot()  # antes de escribir
        prev = prev_full["products"] if prev_full else {}
        print(f"[{today}] Sweep catalogo SV...")
        cur, failed = sweep()
        print(f"Total: {len(cur)} productos unicos"
              + (f" ({len(failed)} categorias sin respuesta)"
                 if failed else ""))
        # guarda de catastrofe: si cayo gran parte del catalogo, abortar
        # sin escribir snapshot/historia — mejor un job rojo que fabricar
        # miles de 'salio_del_catalogo' por un cambio de API o un bloqueo
        if len(failed) >= 5 or (prev and len(cur) < len(prev) * 0.6):
            sys.exit(f"ABORT: {len(failed)} categorias caidas, "
                     f"{len(cur)}/{len(prev)} productos hoy — "
                     "posible cambio de API o bloqueo")
        # Categorias que no respondieron: heredar sus productos del
        # snapshot anterior para no declararlos 'salio_del_catalogo' por
        # un fallo de red (ni 'regreso' falso cuando la categoria vuelva).
        # Max 3 corridas seguidas: si la categoria sigue caida, se
        # declaran fuera. No se graban en prices.db (no se observaron).
        inherited = {}
        for sku, p in prev.items():
            if p.get("category") in failed and sku not in cur:
                n = (p.get("_carried") or 0) + 1
                if n <= 3:
                    inherited[sku] = {**p, "_carried": n}
        if inherited:
            cur.update(inherited)
            print(f"  ! {len(inherited)} productos heredados de "
                  f"{', '.join(sorted(failed))} (no verificados hoy)")
        snap_file = os.path.join(SNAP_DIR, f"{today}.json")
        # repoblar desde la copia durable ANTES de indexar: un cache
        # evictado vuelve con la historia real y los eventos se
        # calculan contra la ultima fecha restaurada (cache frio +
        # Supabase vacio = primera observacion, sin eventos falsos)
        _history_sync(today)
        # indice de historia ANTES de grabar hoy (last = ultimo estado previo)
        hist_idx = history_index()
    else:
        snaps = sorted(os.listdir(SNAP_DIR))
        with open(os.path.join(SNAP_DIR, snaps[-1]), encoding="utf-8") as f:
            cur = json.load(f)["products"]
        print(f"Dry-run sobre {snaps[-1]}")
        prev_name, prev = snaps[-1], {}
        if len(snaps) >= 2:
            prev_name = snaps[-2]
            with open(os.path.join(SNAP_DIR, snaps[-2]), encoding="utf-8") as f:
                prev = json.load(f)["products"]
        hist_idx = history_index()

    known, last, last_in = hist_idx
    events = diff(prev, cur, today, known, last, last_in)
    if not prev and not known:
        # primera observacion (o perdida del cache): todo el catalogo
        # apareceria como 'nuevo' — no es noticia
        events = []
    by_type = {}
    for e in events:
        by_type[e["type"]] = by_type.get(e["type"], 0) + 1
    print(f"\nEventos vs snapshot anterior ({prev_name}): {by_type}")
    for e in events[:15]:
        if e["type"] in ("bajo", "subio", "rebaja"):
            print(f"  {e['type']:>10} | {e['title'][:55]} | "
                  f"${e['from']/100:.2f} -> ${e['to']/100:.2f} ({e['pct']}%)")
        else:
            print(f"  {e['type']:>10} | {e['title'][:55]} | "
                  f"${(e.get('price') or 0)/100:.2f}")
    if len(events) > 15:
        print(f"  ... y {len(events)-15} mas")

    # Los eventos del catalogo entran al log ANTES de grabar historia
    # y snapshot: append_events dedupea (date+sku+type+club), asi un
    # reintento tras una caida a mitad de run no duplica eventos
    if events and "--dry" not in sys.argv:
        append_events(events, today)

    if "--dry" not in sys.argv:
        record_history(cur, today, skip=set(inherited))
        print(f"Historia actualizada en {DB_PATH}")
        # el snapshot se escribe AL FINAL: su existencia = corrida
        # completa. Las claves meta van ANTES de "products" para que
        # snapshot_is_synthetic las vea en la cabecera (~1 KB)
        with open(snap_file + ".tmp", "w", encoding="utf-8") as f:
            json.dump({"date": today, "synthetic": False,
                       "failed_categories": sorted(failed),
                       "inherited_count": len(inherited),
                       "products": cur}, f)
        os.replace(snap_file + ".tmp", snap_file)
        print(f"Snapshot: {snap_file}")
        cleanup_synthetic()
        prune_snapshots()

    # Nivel 2: stock por club de los candidatos (ofertas + lista +
    # eventos de 14 dias). Un solo fetch: antes el --stock-check de la
    # tarde repetia esta misma descarga contra la misma fecha base
    if "--dry" not in sys.argv:
        # stock_candidates debe ver los eventos de HOY ya anexados:
        # una sola lectura del log, post-append
        favs = favs_remote()
        cands = stock_candidates(today, cur, favs,
                                 events=read_events(EVENTS_LOG)) \
            - set(inherited)
        if cands:
            print(f"Detalle por club para {len(cands)} productos "
                  "(ofertas + lista + eventos recientes)…")
            fetch_club_stock(cands, today, favs=favs)
            club_ev = club_stock_diff(today, cands, cur)
            if club_ev:
                print(f"Transiciones por club: {len(club_ev)}")
                append_events(club_ev, today)
        # el dia de hoy y la meta sembrada por club ya estan en
        # prices.db: segunda reconciliacion los lleva a la copia durable
        _history_sync(today)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # annotation publica: los logs del run piden login (run #36)
        traceback.print_exc()
        gh_error("PriceSmart sweep", f"{type(e).__name__}: {e}")
        sys.exit(1)
