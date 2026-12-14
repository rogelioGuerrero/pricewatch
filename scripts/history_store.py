"""
history_store.py - copia durable de la historia de precios en Supabase.

prices.db (SQLite) vive en el cache de GitHub Actions y puede
evaporarse: la serie publicada arrancaba de ~8 dias. Las tablas
price_history + product_meta en Supabase (RLS sin politicas: solo
service_role) son la copia de largo plazo; prices.db sigue siendo el
almacen de trabajo del run.

reconcile() corre en dos pases, ambos idempotentes y JAMAS
destructivos (ninguna fila se borra, ni local ni remota):

- restore_only=True — antes de history_index: repoblado de cache.
  Solo baja filas de dias donde el remoto tiene MAS filas que lo
  local (INSERT OR IGNORE: la observacion local directa jamas se
  pisa), con la misma validacion de filas del pase completo.
  Sin POSTs, sin meta y sin checkpoints.
- restore_only=False — despues de grabar el dia: compara el
  CONTENIDO de cada dia (un conteo no prueba contenido igual). Filas
  remotas ausentes se insertan localmente; filas locales ausentes o
  distintas se suben (upsert merge-duplicates: gana la observacion
  local, lo remoto jamas se borra). `today` siempre se verifica; un
  dia cerrado se salta solo si el checkpoint local coincide
  (history_sync_days: digest del contenido ya confirmado + la URL
  del proyecto). Supuesto de UN solo escritor: si otro proceso edita
  un dia cerrado ya confirmado, el checkpoint no lo detecta — el
  hash local no puede ver cambios remotos independientes.

product_meta se reconcilia por contenido con UNA sola lectura
paginada: faltantes remotos se insertan (OR IGNORE) y se suben solo
filas locales nuevas o cambiadas — nunca una fila identica.

JAMAS lanza: reconcile devuelve un resumen con skipped/error y el
caller anota con gh_*; un fallo de Supabase nunca tumba el sweep.
"""

import hashlib
import json
import os
import sqlite3
from datetime import date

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

# Piso fijo de historia real: c2a3d54 confirmo que seed_demo.py solo
# sembro fechas ANTERIORES al primer catalogo real (2026-09-19). NO se
# deriva del snapshot retenido mas viejo: la rotacion (keep=7) lo
# adelantaria y dias reales quedarian excluidos de la copia durable.
REAL_START = "2026-09-19"


def _synthetic_days():
    """({fechas}, demo_only): fechas cuyo snapshot esta marcado
    synthetic=true — exclusiones explicitas ademas del piso
    REAL_START. Directorio ausente o sin snapshots: ({}, False).
    demo_only = hay snapshots y TODOS son sinteticos: este workspace
    es un demo — no sincronizar nada."""
    try:
        snaps = sorted(f for f in os.listdir(SNAP_DIR)
                       if f.endswith(".json"))
    except OSError:
        return set(), False
    if not snaps:
        return set(), False
    synt = {s[:-5] for s in snaps
            if common.snapshot_is_synthetic(os.path.join(SNAP_DIR, s))}
    return synt, len(synt) == len(snaps)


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
            n = r.get("n") if isinstance(r, dict) else None
            try:
                ok = (isinstance(d, str)
                      and date.fromisoformat(d).isoformat() == d
                      and d not in out
                      and type(n) is int and n > 0)
            except (TypeError, ValueError):
                ok = False
            if not ok:
                raise common.CloudReadError(
                    "price_history_days: fila invalida")
            out[d] = n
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


def _remote_day_rows(day, rn):
    """price_history/<day> -> {sku: tupla PRICE_COLS}, validado:
    sku no vacio y unico (unicidad la garantiza _fetch_day),
    date == day, todos los campos presentes y len == rn (la vista de
    conteos y la tabla deben contar lo mismo). Cualquier
    inconsistencia aborta el dia ANTES de escribir nada."""
    rows = _fetch_day(day)
    if len(rows) != rn:
        raise common.CloudReadError(
            f"price_history/{day}: {len(rows)} filas, esperadas {rn}")
    out = {}
    for r in rows:
        s = r.get("sku")
        if (not isinstance(s, str) or not s or r.get("date") != day
                or any(col not in r for col in PRICE_COLS)):
            raise common.CloudReadError(
                f"price_history/{day}: fila invalida")
        out[s] = tuple(r[col] for col in PRICE_COLS)
    return out


def _fetch_all_meta():
    """Todas las filas de product_meta, keyset por sku hasta pagina
    VACIA (PostgREST recorta a 1000 por request)."""
    rows, cursor = [], None
    while True:
        params = {"order": "sku.asc", "limit": str(PAGE)}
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


def _digest(rows):
    """sha256 estable del contenido (filas como listas/tuplas):
    fingerprint de un dia ya confirmado. Se incluye la URL del
    proyecto — un checkpoint de otro Supabase no valida nada."""
    return hashlib.sha256(
        json.dumps(rows, ensure_ascii=False, allow_nan=False,
                   separators=(",", ":")).encode()).hexdigest()


def _day_rows(c, day):
    """Todas las filas locales de un dia, ordenadas por sku."""
    return [tuple(r) for r in c.execute(
        "SELECT sku, date, price, sign_price, saving, in_stock "
        "FROM prices WHERE date = ? ORDER BY sku", (day,))]


def _insert_missing(c, rows, res):
    """INSERT OR IGNORE de las filas dadas (la observacion local jamas
    se pisa). `with c` commitea o revierte: una excepcion a mitad de
    lote no deja una transaccion abierta que un commit posterior
    promueva. restored_* cuentan filas efectivamente insertadas."""
    before = c.total_changes
    with c:
        c.executemany(
            "INSERT OR IGNORE INTO prices VALUES (?,?,?,?,?,?)", rows)
    n = c.total_changes - before
    if n:
        res["restored_days"] += 1
        res["restored_rows"] += n


def _same_price(local, remote):
    """Postgres con extra_float_digits=0 emite el ahorro con 15 cifras
    significativas. Comparar su representacion sin redondear lo guardado."""
    if local == remote:
        return True
    return (local is not None and remote is not None
            and local[:4] == remote[:4] and local[5:] == remote[5:]
            and local[4] is not None
            and float(format(local[4], '.15g')) == remote[4])


def _day_content_sync(c, day, local_rows, remote, url, res):
    """Un dia del pase completo: inserta las remotas faltantes y sube
    las locales ausentes/cambiadas (la observacion local manda).
    Devuelve el digest del contenido local ya fusionado — el estado
    confirmado que el checkpoint guarda tras exito completo."""
    local = {r[0]: r for r in local_rows}
    missing = [r for k, r in remote.items() if k not in local]
    changed = [dict(zip(PRICE_COLS, r)) for k, r in local.items()
               if not _same_price(r, remote.get(k))]
    if missing:
        _insert_missing(c, missing, res)
    posted = 0
    for i in range(0, len(changed), BATCH):
        if not _post_rows("price_history", "sku,date",
                          changed[i:i + BATCH]):
            raise common.CloudReadError(
                f"price_history/{day}: POST fallo")
        posted += len(changed[i:i + BATCH])
    if posted:
        res["uploaded_days"] += 1
        res["uploaded_rows"] += posted
    # digest de lo que QUEDO en la db (tipos canonicos de SQLite, no
    # de los dicts JSON): asi el checkpoint coincide al releer
    return _digest([url, _day_rows(c, day)])


def _meta_sync(get_conn, local_meta, res):
    """product_meta por contenido: una sola lectura paginada. Filas
    remotas faltantes se insertan localmente (OR IGNORE) y solo se
    suben filas locales nuevas o cambiadas — una fila identica jamas
    se postea. meta_* cuentan cambios reales."""
    remote, seen = {}, set()
    for r in _fetch_all_meta():
        s = r.get("sku")
        if (not isinstance(s, str) or not s or s in seen
                or any(col not in r for col in META_COLS)):
            raise common.CloudReadError("product_meta: fila invalida")
        seen.add(s)
        remote[s] = tuple(r[col] for col in META_COLS)
    local = {r[0]: r for r in local_meta}
    missing = [r for k, r in remote.items() if k not in local]
    if missing:
        c = get_conn()
        common.ensure_products_table(c)
        before = c.total_changes
        c.executemany("INSERT OR IGNORE INTO products "
                      "VALUES (?,?,?,?,?,?)", missing)
        c.commit()
        res["meta_down"] = c.total_changes - before
    changed = [dict(zip(META_COLS, r)) for k, r in local.items()
               if remote.get(k) != r]
    for i in range(0, len(changed), BATCH):
        if not _post_rows("product_meta", "sku", changed[i:i + BATCH]):
            raise common.CloudReadError("product_meta: POST fallo")
        res["meta_up"] += len(changed[i:i + BATCH])


def reconcile(conn_path=DB_PATH, today=None, *, restore_only=False):
    """Sincroniza prices.db <-> Supabase. Devuelve el resumen:
    {uploaded_days, uploaded_rows, restored_days, restored_rows,
     meta_up, meta_down, skipped, error} — nunca lanza."""
    res = {"uploaded_days": 0, "uploaded_rows": 0,
           "restored_days": 0, "restored_rows": 0,
           "meta_up": 0, "meta_down": 0,
           "skipped": None, "error": None}
    try:
        _reconcile(conn_path, today or common.today_sv(), res,
                   restore_only)
    except Exception as e:
        res["error"] = f"{type(e).__name__}: {e}"
    return res


def _reconcile(conn_path, today, res, restore_only):
    url, key = common.sb_env()
    if not (url and key):
        res["skipped"] = "sin credenciales"
        return
    synthetic, demo_only = _synthetic_days()
    if demo_only:
        res["skipped"] = "run demo"
        return

    # ---- lectura local (sin crear el archivo si no existe) ----
    local_days, local_meta, checkpoints = {}, [], {}
    if os.path.exists(conn_path):
        c0 = sqlite3.connect(conn_path)
        try:
            try:
                for d, n in c0.execute(
                        "SELECT date, COUNT(*) FROM prices "
                        "GROUP BY date"):
                    local_days[d] = n
            except sqlite3.OperationalError:
                pass  # sin tabla prices todavia: todo es restauracion
            if not restore_only:
                try:
                    local_meta = [tuple(r) for r in c0.execute(
                        "SELECT sku, title, brand, category, slug,"
                        " image FROM products ORDER BY sku")]
                except sqlite3.OperationalError:
                    pass  # sin tabla products todavia
                try:
                    checkpoints = {d: g for d, g in c0.execute(
                        "SELECT date, digest FROM history_sync_days")}
                except sqlite3.OperationalError:
                    pass  # primera corrida: aun sin checkpoints
        finally:
            c0.close()

    remote_days = _remote_day_counts()
    first_err = []

    def fail(msg):
        if not first_err:
            first_err.append(msg)

    conn_holder = {"conn": None}

    def conn():
        # la db se crea perezosa: solo si hay algo que leer/escribir;
        # el checkpoint de dias cerrados solo existe en el pase completo
        if conn_holder["conn"] is None:
            c = sqlite3.connect(conn_path)
            common.ensure_prices_table(c)
            if not restore_only:
                c.execute("""CREATE TABLE IF NOT EXISTS
                    history_sync_days (
                    date TEXT PRIMARY KEY, digest TEXT NOT NULL)""")
            conn_holder["conn"] = c
        return conn_holder["conn"]

    try:
        # ---- historia por dia: un dia malo no frena los demas ----
        for day in sorted(set(local_days) | set(remote_days)):
            if day < REAL_START or day in synthetic or day > today:
                continue      # demo sembrado, sintetico o futuro
            ln, rn = local_days.get(day, 0), remote_days.get(day, 0)
            try:
                if restore_only:
                    # repoblado previo a history_index: MISMA
                    # validacion que el pase completo — una fila
                    # parcial o mal fechada no se importa
                    if rn > ln:
                        remote = _remote_day_rows(day, rn)
                        _insert_missing(conn(), remote.values(), res)
                    continue
                local_rows = _day_rows(conn(), day)
                # dia cerrado ya confirmado: mismo conteo + el digest
                # del contenido local == checkpoint -> ni se lee remoto
                if (day != today and ln == rn
                        and checkpoints.get(day)
                        == _digest([url, local_rows])):
                    continue
                remote = _remote_day_rows(day, rn) if rn else {}
                dg = _day_content_sync(conn(), day, local_rows, remote,
                                       url, res)
                # checkpoint SOLO tras exito completo del dia, y solo
                # si el digest cambio (reintentos idempotentes)
                if checkpoints.get(day) != dg:
                    conn().execute(
                        "INSERT OR REPLACE INTO history_sync_days "
                        "VALUES (?,?)", (day, dg))
                    conn().commit()
                    checkpoints[day] = dg
            except Exception as e:
                fail(f"{day}: {type(e).__name__}: {e}")

        if not restore_only:
            # ---- meta: por contenido, una sola lectura remota ----
            try:
                _meta_sync(conn, local_meta, res)
            except Exception as e:
                fail(f"meta: {type(e).__name__}: {e}")
    finally:
        if conn_holder["conn"] is not None:
            conn_holder["conn"].close()

    if first_err:
        res["error"] = first_err[0]
