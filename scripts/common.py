"""
common.py - utilidades de dominio compartidas por los scripts del pipeline.

Un solo lugar para: la fecha de negocio (GMT-6 El Salvador), la
normalizacion de titulos (paridad estricta con tkeyJS del PWA), el match
de talla de variante, la distancia aHash de imagenes, la poda de logs
JSONL y el cliente PostgREST de Supabase (schema public del proyecto).
"""

import json
import os
import re
import sqlite3
import unicodedata
from datetime import date, datetime, timedelta, timezone

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# todas las fechas de negocio son GMT-6 (El Salvador): con UTC puro un
# run tardio (>6pm UTC) queda fechado "maniana" y el digest lo pierde
SV_TZ = timezone(timedelta(hours=-6))


def today_sv():
    """Fecha de negocio YYYY-MM-DD en GMT-6."""
    return datetime.now(SV_TZ).strftime("%Y-%m-%d")


TOKEN_RE = re.compile(r"[a-z0-9]+")


def norm(s):
    """minusculas, sin tildes, solo tokens [a-z0-9]; cualquier otro
    caracter (incluidos '²', 'º', '½', que Python considera
    alfanumericos) se vuelve separador. Paridad estricta con tkeyJS
    del PWA (/[^a-z0-9]+/g -> espacio)."""
    s = unicodedata.normalize("NFD", (s or "").lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return " ".join(TOKEN_RE.findall(s))


def tkey(title):
    """Identidad del producto que sobrevive recodificados."""
    return norm(title)


def talla_hit(vname, talla):
    """La variante corresponde a la talla pedida? '36X32'->36, 'BLUE:38'->38,
    'NAVY:L'->L. Solo matching de token exacto para no confundir 11 con 110."""
    if not talla:
        return True
    v = (vname or "").upper()
    v = re.sub(r"(?<=\d)[Xx](?=\d)", " ", v)   # 36X32 -> 36 32
    v = re.sub(r"[:/\-_,]", " ", v)
    t = str(talla).upper()
    return re.search(rf"(?<![0-9A-Z]){re.escape(t)}(?![0-9A-Z])", v) is not None


def hamming(a, b):
    """Distancia entre dos aHash hex de 64 bits; 99 si alguno es invalido."""
    try:
        return bin(int(a, 16) ^ int(b, 16)).count("1")
    except (ValueError, TypeError):
        return 99


def read_events(path):
    """Lee JSONL sin dejar que una linea truncada invalide todo el build."""
    out = []
    if not os.path.exists(path):
        return out
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                e = json.loads(line)
                if (not isinstance(e, dict)
                        or not isinstance(e.get("type"), str)
                        or not e["type"]
                        or not any(isinstance(e.get(k), str) and e[k]
                                   for k in ("sku", "iid"))
                        or not isinstance(e.get("date"), str)
                        or date.fromisoformat(e["date"]).isoformat()
                        != e["date"]):
                    continue
            except (ValueError, TypeError):
                continue
            out.append(e)
    return out


def snapshot_is_synthetic(path):
    """¿El snapshot es del demo? Lee solo la cabecera (~1 KB): los
    escritores emiten las claves meta ANTES de "products", asi el flag
    cabe ahi y no hace falta parsear varios MB por archivo. Si la
    cabecera no trae la clave "products" (orden legacy) se parsea el
    archivo completo como antes."""
    try:
        with open(path, encoding="utf-8") as f:
            head = f.read(1024)
        if '"products"' not in head:
            with open(path, encoding="utf-8") as f:
                return bool(json.load(f).get("synthetic"))
        return bool(re.search(r'"synthetic"\s*:\s*true', head))
    except Exception:
        return False


def prune_jsonl(path, keep_days=45):
    """Recorta un log JSONL a los ultimos `keep_days` dias (fecha SV):
    el sitio solo muestra los ultimos 200 eventos y el digest solo lee
    hoy; la historia longitudinal vive en las db. Sin esto el archivo
    crece sin tope. Devuelve cuantas lineas se eliminaron."""
    if not os.path.exists(path):
        return 0
    cutoff = (datetime.now(SV_TZ).date() - timedelta(days=keep_days)).isoformat()
    with open(path, encoding="utf-8") as f:
        lines = f.readlines()
    keep = []
    for line in lines:
        try:
            if json.loads(line).get("date", "") >= cutoff:
                keep.append(line)
        except Exception:
            continue  # linea corrupta: fuera
    if len(keep) == len(lines):
        return 0
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.writelines(keep)
    os.replace(tmp, path)
    print(f"log podado: -{len(lines) - len(keep)} eventos "
          f"anteriores a {cutoff}")
    return len(lines) - len(keep)


def _gh_cmd(level, title, msg):
    """::{level}:: workflow command: annotation PUBLICA del run (los
    logs piden login para leerse). Escapes oficiales: % -> %25,
    CR -> %0D, LF -> %0A; el mensaje se recorta a 300 chars."""
    msg = (str(msg)[:300].replace("%", "%25")
           .replace(chr(13), "%0D").replace(chr(10), "%0A"))
    print(f"::{level} title={title}::{msg}")


def gh_error(title, msg):
    _gh_cmd("error", title, msg)


def gh_warning(title, msg):
    _gh_cmd("warning", title, msg)


def gh_notice(title, msg):
    _gh_cmd("notice", title, msg)


def gh_summary(line):
    """Anexa `line` al step summary del run (GITHUB_STEP_SUMMARY, solo
    existe dentro de Actions); fuera de CI es no-op. Diagnostico para
    el desarrollador: nunca rompe el caller."""
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass  # el resumen jamas tumba el sweep


# ---------------- prices.db (cache de trabajo de Actions) ----------------

# DDL compartido: record_history escribe el snapshot diario y
# history_store restaura la copia durable de Supabase — una sola
# definicion para que ambas tablas nunca diverjan de la escritura
def ensure_prices_table(conn):
    """Tabla prices (observacion por sku/dia) + indice por fecha."""
    conn.execute("""CREATE TABLE IF NOT EXISTS prices (
        sku TEXT, date TEXT, price INT, sign_price INT, saving REAL,
        in_stock INT, PRIMARY KEY (sku, date))""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_prices_date "
                 "ON prices(date)")


def ensure_products_table(conn):
    """Tabla products (meta por sku): catalogo observado + favoritos
    sembrados por fetch_club_stock."""
    conn.execute("""CREATE TABLE IF NOT EXISTS products (
        sku TEXT PRIMARY KEY, title TEXT, brand TEXT, category TEXT,
        slug TEXT, image TEXT)""")
    try:
        conn.execute("ALTER TABLE products ADD COLUMN image TEXT")
    except sqlite3.OperationalError:
        pass  # columna ya existe


# ---------------- Supabase (PostgREST server-side, service key) ----------------

# las tablas viven declaradas en supabase/migrations; server-side solo
# lee (todas) y borra push_subs podadas — todo por PostgREST con la
# service key, que bypassa RLS

# una sola sesion: keep-alive TLS + gzip automatico en todos los fetch
SESSION = requests.Session()
UA = {"User-Agent": "PriceWatch/1.0 (+github-actions)"}


def sb_env():
    """(url, service_key) desde el env; "" si falta alguna."""
    return (os.environ.get("SUPABASE_URL", "").rstrip("/"),
            os.environ.get("SUPABASE_SERVICE_KEY", ""))


def sb_request(method, table, params=None, body=None, prefer=None,
               timeout=20):
    """Un request a /rest/v1/<table> -> (json, status).
    (None, 0) sin credenciales o ante falla de red; (None, status)
    cuando la respuesta no trae JSON (p.ej. 204 de un DELETE)."""
    url, key = sb_env()
    if not (url and key):
        return None, 0
    headers = {"apikey": key, "Authorization": f"Bearer {key}", **UA}
    if prefer:
        headers["Prefer"] = prefer
    try:
        r = SESSION.request(method, f"{url}/rest/v1/{table}",
                            params=params, json=body, headers=headers,
                            timeout=timeout)
    except Exception:
        return None, 0
    try:
        return r.json(), r.status_code
    except ValueError:
        return None, r.status_code


class CloudReadError(RuntimeError):
    """A failed read is not an empty collection."""


def sb_rows(table, limit=500, *, strict=False):
    """All rows, keyset-paginated on id; strict consumers distinguish
    failure/empty. PostgREST puede recortar por max-rows: una pagina
    CORTA no es el fin — se sigue con id.gt.<ultimo> hasta una pagina
    VACIA. Ids duplicados, fila no-dict o cursor sin avance = error."""
    url, key = sb_env()
    if not (url and key):
        if strict:
            raise CloudReadError(f"{table}: Supabase not configured")
        return []
    rows, cursor, seen = [], None, set()
    page_size = min(500, max(1, int(limit)))
    try:
        while True:
            params = {"order": "id.asc", "limit": str(page_size)}
            if cursor:
                params["id"] = f"gt.{cursor}"
            page, code = sb_request("GET", table, params=params)
            if (code != 200 or not isinstance(page, list)
                    or any(not isinstance(r, dict) for r in page)):
                raise CloudReadError(f"{table}: HTTP {code}/invalid rows")
            if not page:
                return rows
            next_cursor = page[-1].get("id")
            if not next_cursor or next_cursor == cursor:
                raise CloudReadError(f"{table}: cursor did not advance")
            for r in page:
                rid = r.get("id")
                if rid in seen:
                    raise CloudReadError(f"{table}: duplicate id {rid}")
                seen.add(rid)
            rows.extend(page)
            cursor = next_cursor
    except CloudReadError:
        if strict:
            raise
        print(f"  ! {table}: read failed; no partial rows returned")
        return []


def sb_delete(table, row_id):
    """DELETE /rest/v1/<table>?id=eq.<row_id> -> True si la fila quedo
    borrada (204) o ya no existia (404)."""
    url, key = sb_env()
    if not (url and key):
        return False
    _, code = sb_request("DELETE", table,
                         params={"id": f"eq.{row_id}"},
                         prefer="return=minimal")
    return code in (200, 204, 404)
