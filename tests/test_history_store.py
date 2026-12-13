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


def _no_snaps(monkeypatch, tmp_path):
    """Sin snapshots: piso real vacio, nada se excluye como demo."""
    monkeypatch.setattr(hs, "SNAP_DIR", str(tmp_path / "nosnaps"))


def R(sku, d, p, sp=None, sv=None, st=1):
    return (sku, d, p, sp, sv, st)


def M(sku, t="t", b="b", c="c", s="s", i="i"):
    return (sku, t, b, c, s, i)


# ---------- reconciliacion por dia ----------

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


def test_conteos_iguales_cero_escrituras(tmp_path, monkeypatch):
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
    assert not [g for g in fake.gets if g["table"] == "price_history"]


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
    assert (res["restored_days"], res["restored_rows"]) == (2, 3)  # 10-01 + 10-03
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


def test_insert_or_ignore_no_pisa_fila_local(tmp_path, monkeypatch):
    """La observacion local directa NUNCA se pisa: si el remoto trae
    el mismo sku/dia con otro precio, gana lo local."""
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [R("A", "2026-10-01", 999), R("B", "2026-10-01", 200)]:
        fake.tables["price_history"][(r[0], r[1])] = dict(
            zip(hs.PRICE_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-10-01", 100)])
    res = hs.reconcile(db, today="2026-10-01")
    assert res["restored_rows"] == 2       # bajaron ambas filas remotas
    assert _prices(db) == [("A", "2026-10-01", 100, None, None, 1),
                           ("B", "2026-10-01", 200, None, None, 1)]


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


# ---------- demo/sintetico ----------

def _snap(dir_path, name, synthetic):
    os.makedirs(dir_path, exist_ok=True)
    with open(os.path.join(dir_path, name + ".json"), "w",
              encoding="utf-8") as f:
        json.dump({"synthetic": synthetic, "products": {}}, f)


def test_demo_anterior_al_primer_snap_real_no_sube(tmp_path, monkeypatch):
    snaps = tmp_path / "snaps"
    _snap(snaps, "2026-09-01", True)
    _snap(snaps, "2026-10-01", False)
    monkeypatch.setattr(hs, "SNAP_DIR", str(snaps))
    fake = FakePostgrest()
    _env(monkeypatch, fake)
    db = _db(tmp_path, [R("A", "2026-09-15", 100),      # demo (< primer real)
                        R("A", "2026-10-01", 90)])       # real
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["uploaded_rows"] == 1
    assert {(r["sku"], r["date"]) for r in
            _rows(fake.tables["price_history"])} == {("A", "2026-10-01")}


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


# ---------- product_meta ----------

def test_meta_sube_todo_y_baja_faltantes(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    for r in [M("A"), M("B"), M("C")]:
        fake.tables["product_meta"][(r[0],)] = dict(zip(hs.META_COLS, r))
    _env(monkeypatch, fake)
    db = _db(tmp_path, meta_rows=[M("A"), M("D")])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["error"] is None
    assert res["meta_up"] == 2          # subio todo lo local
    assert res["meta_down"] == 2        # faltaban B y C
    assert {r[0] for r in _meta(db)} == {"A", "B", "C", "D"}
    assert {r["sku"] for r in
            _rows(fake.tables["product_meta"])} == {"A", "B", "C", "D"}


def test_meta_remota_sin_faltantes_no_descarga_filas(tmp_path, monkeypatch):
    _no_snaps(monkeypatch, tmp_path)
    fake = FakePostgrest()
    fake.tables["product_meta"][("A",)] = dict(zip(hs.META_COLS, M("A")))
    _env(monkeypatch, fake)
    db = _db(tmp_path, meta_rows=[M("A"), M("B")])
    res = hs.reconcile(db, today="2026-10-02")
    assert res["meta_down"] == 0
    assert {r[0] for r in _meta(db)} == {"A", "B"}
