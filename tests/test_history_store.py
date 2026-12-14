"""Tests de history_store.reconcile — copia durable de prices.db en
Supabase. Todo contra FakePostgrest (implementa sb_request): ningun
test toca la red ni credenciales reales."""

import json
import os
import sqlite3

import common
import history_store as hs

# ---------- fakes ----------

class FakePostgrest:
    """PostgREST minimo: tablas dict {pk: row}; soporta select=,
    filtros eq./gt., order=<col>.asc, limit y on_conflict upsert."""

    def __init__(self):
        self.tables = {"price_history": {}, "product_meta": {}}
        self.posts = []          # {table, on_conflict, rows, prefer}
        self.gets = []           # {table, params}
        self.fail_post = set()   # tablas cuyo POST devuelve 500
        self.fail_get = set()    # tablas cuyo GET devuelve 500

    def _view_days(self):
        out = {}
        for r in self.tables["price_history"].values():
            out[r["date"]] = out.get(r["date"], 0) + 1
        return [{"date": d, "n": n} for d, n in sorted(out.items())]

    def _get(self, table, params):
        self.gets.append({"table": table, "params": dict(params or {})})
        if table == "price_history_days":
            rows = self._view_days()
        else:
            rows = list(self.tables[table].values())
        params = params or {}
        for col, cond in params.items():
            if col in ("select", "order", "limit"):
                continue
            op, _, val = cond.partition(".")
            if op == "eq":
                rows = [r for r in rows if str(r.get(col)) == val]
            elif op == "gt":
                rows = [r for r in rows
                        if r.get(col) is not None
                        and str(r.get(col)) > val]
        order = params.get("order")
        if order:
            col, _, d = order.partition(".")
            rows.sort(key=lambda r: str(r.get(col)),
                      reverse=(d == "desc"))
        if params.get("limit"):
            rows = rows[:int(params["limit"])]
        if params.get("select"):
            cols = params["select"].split(",")
            rows = [{c: r.get(c) for c in cols} for r in rows]
        return rows

    def __call__(self, method, table, params=None, body=None,
                 prefer=None, timeout=20):
        if method == "GET":
            if table in self.fail_get:
                return None, 500
            return self._get(table, params), 200
        if method == "POST":
            self.posts.append({"table": table, "body": body,
                               "params": dict(params or {}),
                               "prefer": prefer})
            if table in self.fail_post:
                return None, 500
            pk = {"price_history": ("sku", "date"),
                  "product_meta": ("sku",)}[table]
            for row in body:
                self.tables[table][tuple(row[k] for k in pk)] = row
            return None, 201
        return None, 405


def _env(monkeypatch, fake, creds=("u", "k")):
    monkeypatch.setattr(common, "sb_env", lambda: creds)
    monkeypatch.setattr(common, "sb_request", fake)


def _db(tmp_path, price_rows=(), meta_rows=()):
    """prices.db minima en tmp con las tablas y filas dadas."""
    path = str(tmp_path / "prices.db")
    conn = sqlite3.connect(path)
    common.ensure_prices_table(conn)
    common.ensure_products_table(conn)
    conn.executemany("INSERT INTO prices VALUES (?,?,?,?,?,?)",
                     price_rows)
    conn.executemany("INSERT INTO products VALUES (?,?,?,?,?,?)",
                     meta_rows)
    conn.commit()
    conn.close()
    return path


def _rows(table):
    return list(table.values())


def _prices(conn_path):
    conn = sqlite3.connect(conn_path)
    try:
        return list(conn.execute(
            "SELECT * FROM prices ORDER BY date, sku"))
    finally:
        conn.close()


def _meta(conn_path):
    conn = sqlite3.connect(conn_path)
    try:
        return sorted(conn.execute("SELECT * FROM products"))
    finally:
        conn.close()


def _checkpoints(conn_path):
    """{date: digest} de history_sync_days; {} si no existe la tabla."""
    conn = sqlite3.connect(conn_path)
    try:
        try:
            return dict(conn.execute(
                "SELECT date, digest FROM history_sync_days"))
        except sqlite3.OperationalError:
            return {}
    finally:
        conn.close()


def _tables(conn_path):
    conn = sqlite3.connect(conn_path)
    try:
        return {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
    finally:
        conn.close()


def _no_snaps(monkeypatch, tmp_path):
    """Sin snapshots: sin fechas sinteticas explicitas; solo manda el
    piso fijo REAL_START."""
    monkeypatch.setattr(hs, "SNAP_DIR", str(tmp_path / "nosnaps"))


def R(sku, d, p, sp=None, sv=None, st=1):
    return (sku, d, p, sp, sv, st)


def M(sku, t="t", b="b", c="c", s="s", i="i"):
    return (sku, t, b, c, s, i)


# ---------- reconciliacion por dia (contenido, no solo conteo) ----------

def test_remoto_vacio_sube_todos_los_dias(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100), R("B", "2026-10-01", 200),
                        R("A", "2026-10-02", 90)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["uploaded_days"] == 2 and res["uploaded_rows"] == 3
    assert res["restored_days"] == 0
    assert {(r["sku"], r["date"]) for r in
            _rows(fake.tables["price_history"])} == {
        ("A", "2026-10-01"), ("B", "2026-10-01"), ("A", "2026-10-02")}
    posts = [p for p in fake.posts if p["table"] == "price_history"]
    assert all(p["prefer"] == "resolution=merge-duplicates,"
                             "return=minimal" for p in posts)
    assert all(p["params"]["on_conflict"] == "sku,date" for p in posts)


def test_local_vacio_restaura_todo(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 100), R("A", "2026-10-02", 90)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = str(tmp_path / "prices.db")     # ni el archivo existe
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["restored_days"] == 2 and res["restored_rows"] == 2
    assert res["uploaded_days"] == 0
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1),
                           ("A", "2026-10-02", 90, None, None, 1)]


def test_conteos_iguales_se_verifica_contenido_una_vez(
        tmp_path, monkeypatch):
    """Conteos iguales NO prueban contenido igual: la primera pasada
    baja las filas del dia cerrado para compararlas y queda
    checkpointeada; la SEGUNDA pasada ni siquiera hace GET."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 100), R("B", "2026-10-01", 200)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100), R("B", "2026-10-01", 200)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["uploaded_rows"] == 0 and res["restored_rows"] == 0
    assert not [p for p in fake.posts if p["table"] == "price_history"]
    # primera pasada: SI se verifico el contenido del dia cerrado
    assert [g for g in fake.gets if g["table"] == "price_history"]
    assert "2026-10-01" in _checkpoints(db)
    fake.gets.clear()
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["uploaded_rows"] == 0 and res["restored_rows"] == 0
    # segunda pasada: dia cerrado ya confirmado -> sin GET ni POST
    assert not [g for g in fake.gets if g["table"] == "price_history"]
    assert not [p for p in fake.posts if p["table"] == "price_history"]


def test_dias_parciales_en_ambos_sentidos(tmp_path, monkeypatch):
    """El mismo reconcile sube un dia y restaura otro."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 100), R("B", "2026-10-01", 200),
              R("C", "2026-10-03", 300)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    # local: 1 fila en 10-01 (remoto 2), 1 en 10-02 (remoto 0)
    db = _db(tmp_path, [R("A", "2026-10-01", 100), R("A", "2026-10-02", 90)])
    res = hs.reconcile(db, today="2026-10-03")
    assert res["error"] is None
    # restored_rows cuenta INSERTS, no filas descargadas:
    # 10-01 ya tenia A -> solo B se inserta; 10-03 inserta C
    assert (res["restored_days"], res["restored_rows"]) == (2, 2)
    assert (res["uploaded_days"], res["uploaded_rows"]) == (1, 1)  # 10-02
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1),
                           ("B", "2026-10-01", 200, None, None, 1),
                           ("A", "2026-10-02", 90, None, None, 1),
                           ("C", "2026-10-03", 300, None, None, 1)]
    assert ("A", "2026-10-02") in fake.tables["price_history"]


def test_lotes_de_1000_en_la_subida(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    _env(monkeypatch, fake)
    rows = [R(f"S{i:04d}", "2026-10-01", 100 + i) for i in range(2500)]
    db = _db(tmp_path, rows)
    res = hs.reconcile(db, today="2026-10-01")
    assert res["error"] is None and res["uploaded_rows"] == 2500
    posts = [p for p in fake.posts if p["table"] == "price_history"]
    assert [len(p["body"]) for p in posts] == [1000, 1000, 500]


def test_descarga_paginada_hasta_pagina_vacia(tmp_path, monkeypatch):
    """PostgREST recorta a 1000 por request: pagina corta NO es fin;
    el cursor sku=gt.<ultimo> sigue hasta pagina vacia."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for i in range(2100):
        r = R(f"S{i:04d}", "2026-10-01", 100)
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path)
    res = hs.reconcile(db, today="2026-10-01")
    assert res["error"] is None and res["restored_rows"] == 2100
    gets = [g["params"] for g in fake.gets
            if g["table"] == "price_history"]
    assert len(gets) == 4                       # 1000+1000+100+vacia
    assert all(g.get("limit") == "1000" for g in gets)
    assert all(g.get("date") == "eq.2026-10-01" for g in gets)
    assert gets[1]["sku"] == "gt.S0999" and gets[2]["sku"] == "gt.S1999"


def test_observacion_local_manda_sobre_remoto(tmp_path, monkeypatch):
    """La observacion local directa NUNCA se pisa: misma llave con
    otro precio -> la local queda y se SUBE (merge-duplicates); la
    fila remota ausente se inserta."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 999), R("B", "2026-10-01", 200)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-01")
    assert res["error"] is None
    assert res["restored_rows"] == 1       # solo B: A ya existia local
    assert res["uploaded_rows"] == 1       # A local (100) corrige remoto
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1),
                           ("B", "2026-10-01", 200, None, None, 1)]
    assert fake.tables["price_history"][("A", "2026-10-01")]["price"] == 100


def test_conteo_igual_llaves_distintas_termina_en_union(
        tmp_path, monkeypatch):
    """Mismo conteo, SKUs distintos: el dia queda con la union —
    baja la remota faltante y sube la local faltante."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 100), R("C", "2026-10-01", 300)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100), R("B", "2026-10-01", 200)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["restored_rows"] == 1 and res["uploaded_rows"] == 1
    esperado = {("A", "2026-10-01"), ("B", "2026-10-01"),
                ("C", "2026-10-01")}
    assert {(r[0], r[1]) for r in _prices(db)} == esperado
    assert {(r["sku"], r["date"]) for r in
            _rows(fake.tables["price_history"])} == esperado


def test_mismo_conteo_mismo_sku_stock_distinto_sube_diff(
        tmp_path, monkeypatch):
    """Conteo y SKUs iguales pero in_stock distinto: la comparacion de
    contenido detecta el cambio y sube solo esa fila; la segunda
    corrida (remoto ya corregido) no postea nada."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-01", 100, st=0)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100, st=1)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None and res["uploaded_rows"] == 1
    posts = [p for p in fake.posts if p["table"] == "price_history"]
    assert len(posts) == 1
    assert posts[0]["body"] == [dict(zip(
        hs.PRICE_COLS, R("A", "2026-10-01", 100, st=1)))]
    fake.posts.clear()
    fake.gets.clear()
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None and res["uploaded_rows"] == 0
    assert not [p for p in fake.posts if p["table"] == "price_history"]
    # dia cerrado confirmado: ni siquiera se relee el remoto
    assert not [g for g in fake.gets if g["table"] == "price_history"]


def test_hash_local_cambiado_dispara_reconciliacion(tmp_path, monkeypatch):
    """Contenido local de un dia cerrado editado tras el checkpoint:
    el digest ya no coincide -> se relee el remoto y se reconcilia."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-01", 100)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    assert hs.reconcile(db, today="2026-10-02")["error"] is None
    fake.gets.clear()
    assert hs.reconcile(db, today="2026-10-02")["error"] is None
    assert not [g for g in fake.gets
                if g["table"] == "price_history"]   # checkpoint salta
    conn = sqlite3.connect(db)
    conn.execute("UPDATE prices SET price = 555 WHERE sku = 'A'")
    conn.commit()
    conn.close()
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None and res["uploaded_rows"] == 1
    assert fake.tables["price_history"][("A", "2026-10-01")]["price"] == 555


def test_hoy_siempre_se_verifica_aunque_este_checkpointeado(
        tmp_path, monkeypatch):
    """`today` jamas se salta: sigue abierto a mas escrituras, asi que
    cada corrida baja y compara su contenido real."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-02")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-02", 100)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-02", 100)])
    assert hs.reconcile(db, today="2026-10-02")["error"] is None
    assert "2026-10-02" in _checkpoints(db)
    fake.gets.clear()
    # segunda corrida del MISMO dia: se vuelve a bajar y comparar
    assert hs.reconcile(db, today="2026-10-02")["error"] is None
    assert [g for g in fake.gets if g["table"] == "price_history"]
    assert not [p for p in fake.posts if p["table"] == "price_history"]


def test_error_en_un_dia_no_impide_los_demas(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.fail_post.add("price_history")
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100), R("A", "2026-10-02", 90)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is not None and "2026-10-01" in res["error"]
    assert res["uploaded_days"] == 0
    # ambos dias se intentaron (2+ POSTs), no se aborto en el primero
    assert len([p for p in fake.posts
                if p["table"] == "price_history"]) == 2


def test_get_incompleto_no_escribe_ni_checkpointea(tmp_path, monkeypatch):
    """La vista dice N pero la tabla devuelve menos filas: el dia se
    aborta ANTES de escribir y se reintenta en la proxima corrida."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-01", 100)))
    real_view = fake._view_days
    fake._view_days = lambda: [{"date": "2026-10-01", "n": 5}]
    _env(monkeypatch, fake)
    db = str(tmp_path / "prices.db")
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is not None and res["restored_rows"] == 0
    assert _prices(db) == [] and _checkpoints(db) == {}
    fake._view_days = real_view
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None and res["restored_rows"] == 1
    assert "2026-10-01" in _checkpoints(db)


def test_get_fallido_no_checkpointea_y_reintenta(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.fail_get.add("price_history")
    for r in [R("A", "2026-10-01", 100)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = str(tmp_path / "prices.db")
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is not None and res["restored_rows"] == 0
    assert _prices(db) == [] and _checkpoints(db) == {}
    fake.fail_get.discard("price_history")
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None and res["restored_rows"] == 1
    assert "2026-10-01" in _checkpoints(db)


def test_post_fallido_no_checkpointea_y_reintenta(tmp_path, monkeypatch):
    """POST caido: el dia no queda confirmado y el proximo reconcile
    lo reintenta completo (upsert idempotente)."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.fail_post.add("price_history")
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is not None and res["uploaded_rows"] == 0
    assert _checkpoints(db) == {}
    fake.fail_post.discard("price_history")
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None and res["uploaded_rows"] == 1
    assert "2026-10-01" in _checkpoints(db)


def test_lectura_remota_rota_reporta_error_sin_lanzar(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    def boom(*a, **k):
        raise ConnectionError("red caida")
    monkeypatch.setattr(common, "sb_env", lambda: ("u", "k"))
    monkeypatch.setattr(common, "sb_request", boom)
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-02")
    assert "ConnectionError" in res["error"]
    assert res["uploaded_rows"] == 0


def test_sin_credenciales_skipped_sin_tocar_nada(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    _env(monkeypatch, fake, creds=("", ""))
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res == {"uploaded_days": 0, "uploaded_rows": 0,
                   "restored_days": 0, "restored_rows": 0,
                   "meta_up": 0, "meta_down": 0,
                   "skipped": "sin credenciales", "error": None}
    assert fake.posts == [] and fake.gets == []


def test_excepcion_no_esperada_devuelve_error(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    monkeypatch.setattr(common, "sb_env", lambda: ("u", "k"))
    monkeypatch.setattr(common, "sb_request",
                        lambda *a, **k: {"no": "tuple"})
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is not None       # jamas lanza


# ---------- pase restore_only (antes de history_index) ----------

def test_restore_only_solo_repuebla_sin_subir_ni_meta(
        tmp_path, monkeypatch):
    """El pase previo a history_index: solo INSERT OR IGNORE de dias
    donde el remoto tiene mas filas. Cero POSTs, cero meta, cero
    checkpoints."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 100), R("B", "2026-10-01", 200)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100), R("A", "2026-10-02", 90)],
             meta_rows=[M("A")])
    res = hs.reconcile(db, today="2026-10-03", restore_only=True)
    assert res["error"] is None
    assert (res["restored_days"], res["restored_rows"]) == (1, 1)  # solo B
    assert res["uploaded_rows"] == 0
    assert res["meta_up"] == 0 and res["meta_down"] == 0
    assert fake.posts == []                        # nada se sube
    assert not [g for g in fake.gets if g["table"] == "product_meta"]
    # el dia solo-local NO se sube en este pase
    assert ("A", "2026-10-02") not in fake.tables["price_history"]
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1),
                           ("B", "2026-10-01", 200, None, None, 1),
                           ("A", "2026-10-02", 90, None, None, 1)]
    # el checkpoint de dias cerrados es solo del pase completo
    assert "history_sync_days" not in _tables(db)


def test_restore_only_no_restaura_si_conteo_empata(tmp_path, monkeypatch):
    """rn == ln: el repoblado no baja nada (la comparacion fina es
    del pase completo)."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-01", 999)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-02", restore_only=True)
    assert res["error"] is None and res["restored_rows"] == 0
    assert not [g for g in fake.gets if g["table"] == "price_history"]
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1)]


def test_restore_only_dia_incompleto_no_escribe_nada(
        tmp_path, monkeypatch):
    """La vista dice 2 pero la tabla devuelve 1: restore_only aborta
    el dia sin insertar NADA (misma validacion del pase completo) y
    el reintento con el dia correcto si restaura."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-01", 100)))
    real_view = fake._view_days
    fake._view_days = lambda: [{"date": "2026-10-01", "n": 2}]
    _env(monkeypatch, fake)
    db = str(tmp_path / "prices.db")
    res = hs.reconcile(db, today="2026-10-02", restore_only=True)
    assert res["error"] is not None and res["restored_rows"] == 0
    assert fake.posts == [] and not os.path.exists(db)
    fake._view_days = real_view
    res = hs.reconcile(db, today="2026-10-02", restore_only=True)
    assert res["error"] is None and res["restored_rows"] == 1
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1)]


def test_restore_only_fila_incompleta_no_escribe_nada(
        tmp_path, monkeypatch):
    """Fila remota sin todos los campos: restore_only la rechaza
    igual que el pase completo; corregida, el reintento restaura."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    row = dict(zip(hs.PRICE_COLS, R("A", "2026-10-01", 100)))
    del row["saving"]
    fake.tables["price_history"][("A", "2026-10-01")] = row
    _env(monkeypatch, fake)
    db = str(tmp_path / "prices.db")
    res = hs.reconcile(db, today="2026-10-02", restore_only=True)
    assert res["error"] is not None and res["restored_rows"] == 0
    assert fake.posts == [] and not os.path.exists(db)
    row["saving"] = None
    res = hs.reconcile(db, today="2026-10-02", restore_only=True)
    assert res["error"] is None and res["restored_rows"] == 1
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1)]


def test_restore_only_conteo_remoto_invalido_no_escribe_nada(
        tmp_path, monkeypatch):
    """La vista de conteos con fecha malformada/duplicada o n <= 0 /
    no-int aborta ANTES de cualquier escritura."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("A", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("A", "2026-10-01", 100)))
    _env(monkeypatch, fake)
    db = str(tmp_path / "prices.db")
    real_view = fake._view_days
    for bad in ([{"date": "2026-10-01", "n": 0}],
                [{"date": "2026-10-01"}],                  # sin n
                [{"date": "2026-10-01", "n": "1"}],        # n no int
                [{"date": "2026-13-01", "n": 1}],          # fecha mala
                [{"date": "2026-10-01", "n": 1},
                 {"date": "2026-10-01", "n": 1}]):         # duplicada
        fake._view_days = lambda b=bad: b
        res = hs.reconcile(db, today="2026-10-02", restore_only=True)
        assert res["error"] is not None, bad
        assert "price_history_days" in res["error"]
        assert res["restored_rows"] == 0 and fake.posts == []
    fake._view_days = real_view
    res = hs.reconcile(db, today="2026-10-02", restore_only=True)
    assert res["error"] is None and res["restored_rows"] == 1


# ---------- demo/sintetico: piso fijo REAL_START ----------

def _snap(dir_path, name, synthetic):
    os.makedirs(dir_path, exist_ok=True)
    with open(os.path.join(dir_path, name + ".json"), "w",
              encoding="utf-8") as f:
        json.dump({"synthetic": synthetic, "products": {}}, f)


def test_demo_anterior_a_real_start_no_sube(tmp_path, monkeypatch):
    """El piso REAL_START es FIJO (c2a3d54): fechas < 2026-09-19 son
    demo sembrado y jamas suben ni se restauran, haya snapshots o no."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["price_history"][("Z", "2026-09-15")] = dict(
        zip(hs.PRICE_COLS, R("Z", "2026-09-15", 500)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-09-15", 100),   # demo sembrado
                        R("A", "2026-09-19", 90)])    # primera fecha real
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["uploaded_rows"] == 1 and res["restored_rows"] == 0
    # el dia demo remoto queda intacto (excluido, nunca borrado)
    assert {r["date"] for r in _rows(fake.tables["price_history"])} == {
        "2026-09-15", "2026-09-19"}
    assert not [r for r in _prices(db) if r[0] == "Z"]


def test_snapshot_sintetico_excluye_su_fecha(tmp_path, monkeypatch):
    """Un snapshot marcado synthetic excluye su fecha aunque sea
    >= REAL_START (demo reciente): no sube ni se restaura."""
    snaps = tmp_path / "snaps"
    _snap(snaps, "2026-10-05", True)
    _snap(snaps, "2026-10-06", False)
    monkeypatch.setattr(hs, "SNAP_DIR", str(snaps))
    fake = FakePostgrest()
    fake.tables["price_history"][("Z", "2026-10-05")] = dict(
        zip(hs.PRICE_COLS, R("Z", "2026-10-05", 100)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-05", 100),   # fecha sintetica
                        R("A", "2026-10-06", 90)])
    res = hs.reconcile(db, today="2026-10-06")
    assert res["error"] is None
    assert res["uploaded_rows"] == 1                 # solo 10-06
    assert not [r for r in _prices(db) if r[0] == "Z"]
    assert {r["date"] for r in _rows(fake.tables["price_history"])} == {
        "2026-10-05", "2026-10-06"}


def test_corte_demo_se_mantiene_tras_rotacion(tmp_path, monkeypatch):
    """Rotados todos los snapshots, la fecha < REAL_START sigue sin
    subirse y un dia real remoto mas viejo que los snapshots retenidos
    SI se restaura: el piso no depende del archivo mas viejo."""
    snaps = tmp_path / "snaps"
    for i in range(1, 8):
        _snap(snaps, f"2026-11-{i:02d}", False)
    monkeypatch.setattr(hs, "SNAP_DIR", str(snaps))
    fake = FakePostgrest()
    # remoto: un dia real ANTERIOR al snapshot retenido mas viejo
    fake.tables["price_history"][("Z", "2026-10-01")] = dict(
        zip(hs.PRICE_COLS, R("Z", "2026-10-01", 500)))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-09-15", 100),   # demo sembrado
                        R("A", "2026-11-05", 90)])
    res = hs.reconcile(db, today="2026-11-07")
    assert res["error"] is None
    assert res["uploaded_rows"] == 1                 # solo 2026-11-05
    assert res["restored_rows"] == 1                 # 2026-10-01 vuelve
    assert {r["date"] for r in _rows(fake.tables["price_history"])} == {
        "2026-10-01", "2026-11-05"}
    assert ("Z", "2026-10-01", 500, None, None, 1) in _prices(db)


def test_run_demo_solo_sinteticos_no_sincroniza(tmp_path, monkeypatch):
    snaps = tmp_path / "snaps"
    _snap(snaps, "2026-09-01", True)
    _snap(snaps, "2026-09-02", True)
    monkeypatch.setattr(hs, "SNAP_DIR", str(snaps))
    fake = FakePostgrest()
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-09-15", 100)])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["skipped"] == "run demo"
    assert fake.posts == [] and fake.gets == []


# ---------- product_meta: delta por contenido ----------

def test_meta_delta_solo_cambios_y_faltantes(tmp_path, monkeypatch):
    """Una sola lectura de product_meta: baja lo remoto-faltante y
    sube SOLO lo local nuevo/cambiado — nunca una fila identica."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [M("A"), M("B"), M("C")]:
        fake.tables["product_meta"][(r[0],)] = dict(zip(hs.META_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, meta_rows=[M("A"), M("D")])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["meta_down"] == 2                       # B y C
    assert res["meta_up"] == 1                         # solo D, no A
    posts = [p for p in fake.posts if p["table"] == "product_meta"]
    assert [r["sku"] for p in posts for r in p["body"]] == ["D"]
    assert {r[0] for r in _meta(db)} == {"A", "B", "C", "D"}
    assert {r["sku"] for r in _rows(fake.tables["product_meta"])} == {
        "A", "B", "C", "D"}
    # cambio local posterior: solo esa fila se sube
    conn = sqlite3.connect(db)
    conn.execute("UPDATE products SET title = 'tt' WHERE sku = 'A'")
    conn.commit()
    conn.close()
    fake.posts.clear()
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["meta_up"] == 1 and res["meta_down"] == 0
    posts = [p for p in fake.posts if p["table"] == "product_meta"]
    assert [r["sku"] for p in posts for r in p["body"]] == ["A"]
    assert posts[0]["body"][0]["title"] == "tt"
    # tercera corrida sin cambios: nada se sube ni baja
    fake.posts.clear()
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["meta_up"] == 0 and res["meta_down"] == 0
    assert not [p for p in fake.posts if p["table"] == "product_meta"]


def test_meta_identica_no_se_republica(tmp_path, monkeypatch):
    """La fila identica no se vuelve a subir: solo el sku nuevo."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["product_meta"][("A",)] = dict(zip(hs.META_COLS, M("A")))
    _env(monkeypatch, fake)
    db = _db(tmp_path, meta_rows=[M("A"), M("B")])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["meta_down"] == 0 and res["meta_up"] == 1
    posts = [p for p in fake.posts if p["table"] == "product_meta"]
    assert [r["sku"] for p in posts for r in p["body"]] == ["B"]
    assert {r[0] for r in _meta(db)} == {"A", "B"}
    assert {r["sku"] for r in _rows(fake.tables["product_meta"])} == {
        "A", "B"}


def test_ahorro_serializado_no_se_reescribe(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    _env(monkeypatch, fake)
    day = '2026-12-09'
    exact = R('A', day, 1663, sv=2.7588000000000004)
    wire = R('A', day, 1663, sv=2.7588)
    fake.tables['price_history'][('A', day)] = dict(zip(hs.PRICE_COLS, wire))
    db = _db(tmp_path, [exact])
    res = hs.reconcile(db, today=day)
    assert res['error'] is None and not fake.posts
    assert _prices(db) == [exact]
    for changed in (R('A', day, 1663, sv=2.7589), R('A', day, 1663),
                    R('A', day, 1663, sv=2.7588, st=0)):
        assert not hs._same_price(exact, changed)
