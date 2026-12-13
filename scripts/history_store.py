"""
history_store.py - copia durable de la historia de precios en Supabase.

prices.db (SQLite) vive en el cache de GitHub Actions y puede
evaporarse: la serie publicada arrancaba de ~8 dias. Las tablas
price_history + product_meta en Supabase (RLS sin politicas: solo
service_role) son la copia de largo plazo; prices.db sigue siendo el
almacen de trabajo del run.

reconcile() es simetrico por dia e idempotente:
- dia con MAS filas remotas -> restaurar esas filas (INSERT OR
  IGNORE: la observacion local directa jamas se pisa)
- dia con MAS filas locales -> subir las filas locales de ese dia
  (upsert merge-duplicates: lo remoto jamas se borra)
- mismo conteo -> nada (un conteo no prueba contenido igual, pero
  con escritura diaria atomica es suficiente y barato)

JAMAS lanza: reconcile devuelve un resumen con skipped/error y el
caller anota con gh_*; un fallo de Supabase nunca tumba el sweep.
"""

import os
import sqlite3

import common

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data")
DB_PATH = os.path.join(DATA_DIR, "prices.db")
SNAP_DIR = os.path.join(DATA_DIR, "snapshots")

PAGE = 1000          # tope real de filas por request en PostgREST
BATCH = 1000         # lotes de upsert por POST
PRICE_COLS = ("sku", "date", "price", "sign_price", "saving",
              "in_stock")
META_COLS = ("sku", "title", "brand", "category", "slug", "image")


def _real_floor():
    """(floor, demo_only): fecha del primer snapshot NO sintetico.

    seed_demo siembra trayectorias ANTERIORES al primer snapshot real
    y cleanup_synthetic purga `prices.date < primer_real` — la misma
    regla excluye lo demo de la copia durable: dias < floor no suben
    ni se restauran. Sin snapshots (cache frio) floor = "" y no hay
    nada que excluir. demo_only = hay snapshots y TODOS son sinteticos:
    este workspace es un demo — no sincronizar nada."""
    try:
        snaps = sorted(f for f in os.listdir(SNAP_DIR)
                       if f.endswith(".json"))
    except OSError:
        return "", False
    if not snaps:
        return "", False
    for s in snaps:
        if not common.snapshot_is_synthetic(os.path.join(SNAP_DIR, s)):
            return s[:-5], False
    return "", True


def _remote_day_counts():
    """{date: n} de la vista price_history_days, keyset por date."""
    out = {}
    cursor = None
    while True:
        params = {"select": "date,n", "order": "date.asc",
                  "limit": str(PAGE)}
        if cursor:
            params["date"] = f"gt.{cursor}"
        page, code = common.sb_request("GET", "price_history_days",
                                       params=params)
        if code != 200 or not isinstance(page, list):
            raise common.CloudReadError(
                f"price_history_days: HTTP {code}")
        if not page:
            return out
        for r in page:
            d = r.get("date") if isinstance(r, dict) else None
            if not isinstance(d, str) or not d:
                raise common.CloudReadError(
                    "price_history_days: fila invalida")
            out[d] = int(r.get("n") or 0)
        nxt = page[-1].get("date")
        if not nxt or nxt == cursor:
            raise common.CloudReadError(
                "price_history_days: cursor sin avance")
        cursor = nxt


def _fetch_day(day):
    """Todas las filas de price_history de un dia: keyset por sku
    hasta pagina VACIA (PostgREST recorta a 1000 por request)."""
    rows, cursor, seen = [], None, set()
    while True:
        params = {"date": f"eq.{day}", "order": "sku.asc",
                  "limit": str(PAGE)}
        if cursor:
            params["sku"] = f"gt.{cursor}"
        page, code = common.sb_request("GET", "price_history",
                                     params=params)
        if (code != 200 or not isinstance(page, list)
                or any(not isinstance(r, dict) for r in page)):
            raise common.CloudReadError(
                f"price_history/{day}: HTTP {code}")
        if not page:
            return rows
        nxt = page[-1].get("sku")
        if not nxt or nxt == cursor:
            raise common.CloudReadError(
                f"price_history/{day}: cursor sin avance")
        for r in page:
            s = r.get("sku")
            if s in seen:
                raise common.CloudReadError(
                    f"price_history/{day}: sku duplicado {s}")
            seen.add(s)
        rows.extend(page)
        cursor = nxt


def _fetch_all_meta(select=None):
    """Filas de product_meta, keyset por sku; select="sku" para solo
    las llaves (comparar cobertura antes de bajar filas completas)."""
    rows, cursor = [], None
    while True:
        params = {"order": "sku.asc", "limit": str(PAGE)}
        if select:
            params["select"] = select
        if cursor:
            params["sku"] = f"gt.{cursor}"
        page, code = common.sb_request("GET", "product_meta",
                                     params=params)
        if (code != 200 or not isinstance(page, list)
                or any(not isinstance(r, dict) for r in page)):
            raise common.CloudReadError(f"product_meta: HTTP {code}")
        if not page:
            return rows
        nxt = page[-1].get("sku")
        if not nxt or nxt == cursor:
            raise common.CloudReadError(
                "product_meta: cursor sin avance")
        rows.extend(page)
        cursor = nxt


def _post_rows(table, on_conflict, rows):
    """Un lote de upsert merge-duplicates; exito = status 2xx."""
    _, code = common.sb_request(
        "POST", table, params={"on_conflict": on_conflict}, body=rows,
        prefer="resolution=merge-duplicates,return=minimal")
    return 200 <= (code or 0) < 300


def reconcile(conn_path=DB_PATH, today=None):
    """Sincroniza prices.db <-> Supabase. Devuelve el resumen:
    {uploaded_days, uploaded_rows, restored_days, restored_rows,
     meta_up, meta_down, skipped, error} — nunca lanza."""
    res = {"uploaded_days": 0, "uploaded_rows": 0,
           "restored_days": 0, "restored_rows": 0,
           "meta_up": 0, "meta_down": 0,
           "skipped": None, "error": None}
    try:
        _reconcile(conn_path, today or common.today_sv(), res)
    except Exception as e:
        res["error"] = f"{type(e).__name__}: {e}"
    return res


def _reconcile(conn_path, today, res):
    url, key = common.sb_env()
    if not (url and key):
        res["skipped"] = "sin credenciales"
        return
    floor, demo_only = _real_floor()
    if demo_only:
        res["skipped"] = "run demo"
        return

    # ---- lectura local (sin crear el archivo si no existe) ----
    local_days, local_meta = {}, []
    if os.path.exists(conn_path):
        conn = sqlite3.connect(conn_path)
        try:
            try:
                for d, n in conn.execute(
                        "SELECT date, COUNT(*) FROM prices "
                        "GROUP BY date"):
                    local_days[d] = n
            except sqlite3.OperationalError:
                pass  # sin tabla prices todavia: todo es restauracion
            try:
                local_meta = [tuple(r) for r in conn.execute(
                    "SELECT sku, title, brand, category, slug, image "
                    "FROM products ORDER BY sku")]
            except sqlite3.OperationalError:
                pass  # sin tabla products todavia
        finally:
            conn.close()

    remote_days = _remote_day_counts()
    first_err = []

    def fail(msg):
        if not first_err:
            first_err.append(msg)

    conn_holder = {"conn": None}

    def conn():
        # la db se crea perezosa: solo si hay algo que restaurar/subir
        if conn_holder["conn"] is None:
            c = sqlite3.connect(conn_path)
            common.ensure_prices_table(c)
            conn_holder["conn"] = c
        return conn_holder["conn"]

    try:
        # ---- historia por dia (simetrico, un dia malo no frena los demas)
        for day in sorted(set(local_days) | set(remote_days)):
            if day < floor or day > today:
                continue          # demo sembrado o fecha futura
            ln, rn = local_days.get(day, 0), remote_days.get(day, 0)
            if rn > ln:
                try:
                    rows = _fetch_day(day)
                    conn().executemany(
                        "INSERT OR IGNORE INTO prices "
                        "VALUES (?,?,?,?,?,?)",
                        [[r.get(c) for c in PRICE_COLS] for r in rows])
                    conn().commit()
                    res["restored_days"] += 1
                    res["restored_rows"] += len(rows)
                except Exception as e:
                    fail(f"{day}: {type(e).__name__}: {e}")
            elif ln > rn:
                try:
                    batch = [dict(zip(PRICE_COLS, r)) for r in
                             conn().execute(
                                 "SELECT sku, date, price, sign_price,"
                                 " saving, in_stock FROM prices "
                                 "WHERE date = ? ORDER BY sku", (day,))]
                    ok = True
                    for i in range(0, len(batch), BATCH):
                        if not _post_rows("price_history", "sku,date",
                                          batch[i:i + BATCH]):
                            ok = False
                            break
                    if not ok:
                        raise common.CloudReadError(
                            f"price_history/{day}: POST fallo")
                    res["uploaded_days"] += 1
                    res["uploaded_rows"] += len(batch)
                except Exception as e:
                    fail(f"{day}: {type(e).__name__}: {e}")

        # ---- meta de productos: subir todo local, bajar faltantes ----
        try:
            for i in range(0, len(local_meta), BATCH):
                rows = [dict(zip(META_COLS, r))
                        for r in local_meta[i:i + BATCH]]
                if not _post_rows("product_meta", "sku", rows):
                    raise common.CloudReadError("product_meta: POST fallo")
            res["meta_up"] = len(local_meta)
            remote_skus = {r.get("sku")
                           for r in _fetch_all_meta(select="sku")}
            local_skus = {r[0] for r in local_meta}
            if remote_skus - local_skus:
                # hay mas meta remota que local: bajar filas e insertar
                # solo las faltantes (OR IGNORE protege las locales)
                missing = [r for r in _fetch_all_meta()
                           if r.get("sku") in remote_skus - local_skus]
                common.ensure_products_table(conn())
                conn().executemany(
                    "INSERT OR IGNORE INTO products "
                    "VALUES (?,?,?,?,?,?)",
                    [[r.get(c) for c in META_COLS] for r in missing])
                conn().commit()
                res["meta_down"] = len(missing)
        except Exception as e:
            fail(f"meta: {type(e).__name__}: {e}")
    finally:
        if conn_holder["conn"] is not None:
            conn_holder["conn"].close()

    if first_err:
        res["error"] = first_err[0]
