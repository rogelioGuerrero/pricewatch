"""Tests de la logica de diff de sweep.py (PriceSmart).

Esta es la pieza mas delicada del proyecto: decide que cuenta como
evento (bajada, oferta, agotado, regreso). Un cambio silencioso aqui
corrompe el digest y el dashboard sin que nadie lo note.
"""

import json
import os
import sqlite3
from datetime import datetime, timedelta, timezone

import common
import sweep


def prod(price=None, inv="in stock", saving=0, title="X"):
    return {"title": title, "price_SV": price,
            "inventory_SV": inv, "saving_usd": saving}


def types(events):
    return [e["type"] for e in events]


# ---------- _move_type ----------

def test_move_type_bajada_con_letrero():
    assert sweep._move_type(800, 1000, 2.0) == "bajo"


def test_move_type_rebaja_sin_letrero():
    # rebaja silenciosa: precio cae sin letrero de ahorro (suele ser permanente)
    assert sweep._move_type(800, 1000, 0) == "rebaja"


def test_move_type_subio():
    assert sweep._move_type(1100, 1000, 0) == "subio"


# ---------- diff ----------

def test_diff_bajada_emite_bajo():
    # saving_usd viaja en DOLARES (la API lo reporta asi; se escala a
    # centavos solo al comparar contra precios)
    prev = {"A": prod(1000, saving=2.0)}
    cur = {"A": prod(800, saving=4.0)}
    ev = sweep.diff(prev, cur, "2026-10-14")
    assert ("bajo", -20.0) in [(e["type"], e.get("pct")) for e in ev]


def test_diff_rebaja_silenciosa():
    prev = {"A": prod(1000)}
    cur = {"A": prod(700)}
    ev = sweep.diff(prev, cur, "2026-10-14")
    assert types(ev) == ["rebaja"]
    assert ev[0]["pct"] == -30.0


def test_diff_jitter_menor_1pct_no_es_evento():
    prev = {"A": prod(1000)}
    cur = {"A": prod(995)}   # -0.5%
    assert sweep.diff(prev, cur, "2026-10-14") == []


def test_diff_agotado():
    prev = {"A": prod(1000)}
    cur = {"A": prod(1000, inv="out of stock")}
    assert types(sweep.diff(prev, cur, "2026-10-14")) == ["agotado"]


def test_diff_reaparecio_fusiona_precio():
    """Vuelta de stock + cambio de precio = UN solo evento."""
    prev = {"A": prod(1000, inv="out of stock")}
    cur = {"A": prod(800)}
    ev = sweep.diff(prev, cur, "2026-10-14",
                    last_in={"A": "2026-10-01"})
    assert types(ev) == ["reaparecio"]
    assert ev[0]["from"] == 1000 and ev[0]["to"] == 800
    assert ev[0]["pct"] == -20.0
    assert ev[0]["days_out"] == 13


def test_diff_nuevo_vs_regreso():
    """Un SKU conocido que vuelve al catalogo es 'regreso', no 'nuevo'."""
    cur = {"A": prod(500), "B": prod(300)}
    last = {"B": (400, "2026-10-01")}
    ev = sweep.diff({}, cur, "2026-10-14", known={"B"}, last=last)
    por_sku = {e["sku"]: e for e in ev}
    assert por_sku["A"]["type"] == "nuevo"
    assert por_sku["B"]["type"] == "regreso"
    assert por_sku["B"]["days_out"] == 13


def test_diff_regreso_con_cambio_precio():
    cur = {"B": prod(300)}
    last = {"B": (400, "2026-10-01")}
    ev = sweep.diff({}, cur, "2026-10-14", known={"B"}, last=last)
    assert ev[0]["type"] == "regreso"
    assert ev[0]["pct"] == -25.0


def test_diff_salio_del_catalogo():
    prev = {"A": prod(1000)}
    assert types(sweep.diff(prev, {}, "2026-10-14")) == ["salio_del_catalogo"]


def test_diff_oferta_termino_por_reversion():
    """El precio sube hasta el regular (lo que costaba sin letrero):
    no es 'subio', termino la oferta. Un solo evento."""
    prev = {"A": prod(800, saving=2.0)}   # regular 1000
    cur = {"A": prod(1000, saving=0)}
    ev = sweep.diff(prev, cur, "2026-10-14")
    assert types(ev) == ["oferta_termino"]


def test_diff_ahorro_mengua_no_es_termino():
    """El letrero baja de $2.00 a $0.50 con precio intacto: la oferta
    sigue activa, no 'termino' — antes se reportaba oferta_termino."""
    prev = {"A": prod(1000, saving=2.0)}
    cur = {"A": prod(1000, saving=0.5)}
    assert types(sweep.diff(prev, cur, "2026-10-14")) == []


def test_diff_letrero_desaparece_precio_igual():
    """Sin letrero y sin cambio de precio: la oferta termino igual."""
    prev = {"A": prod(800, saving=2.0)}
    cur = {"A": prod(800, saving=0)}
    ev = sweep.diff(prev, cur, "2026-10-14")
    assert types(ev) == ["oferta_termino"]


def test_diff_subida_parcial_no_es_reversion():
    """El precio sube pero NO llega al regular y el letrero cae: dos
    hechos ciertos — 'subio' + 'oferta_termino' (no es reversion)."""
    prev = {"A": prod(800, saving=2.0)}   # regular 1000
    cur = {"A": prod(950, saving=0)}
    ev = sweep.diff(prev, cur, "2026-10-14")
    assert types(ev) == ["subio", "oferta_termino"]


def test_diff_oferta_nueva_mismo_precio():
    prev = {"A": prod(1000, saving=0)}
    cur = {"A": prod(1000, saving=1.5)}
    ev = sweep.diff(prev, cur, "2026-10-14")
    assert types(ev) == ["oferta"]


# ---------- prune_log ----------

def _sv(days_ago=0):
    return (datetime.now(timezone(timedelta(hours=-6))).date()
            - timedelta(days=days_ago)).isoformat()


def test_prune_log_recorta_y_descarta_corruptos(tmp_path, monkeypatch):
    log = tmp_path / "events.jsonl"
    reciente = {"date": _sv(1), "sku": "A", "type": "bajo"}
    viejo = {"date": _sv(100), "sku": "B", "type": "bajo"}
    log.write_text(
        json.dumps(reciente) + "\n"
        + json.dumps(viejo) + "\n"
        + "linea corrupta {{{\n",
        encoding="utf-8")
    monkeypatch.setattr(sweep, "EVENTS_LOG", str(log))
    sweep.prune_log()
    lines = log.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    assert json.loads(lines[0])["sku"] == "A"


def test_prune_log_sin_archivo_no_falla(tmp_path, monkeypatch):
    monkeypatch.setattr(sweep, "EVENTS_LOG",
                        str(tmp_path / "inexistente.jsonl"))
    sweep.prune_log()   # no-op, sin excepcion


# ---------- club_stock_diff ----------

def _club_db(tmp_path, rows):
    """club_stock con rows = (sku, date, club, name, in_stock, qty)."""
    import sqlite3
    db = tmp_path / "prices.db"
    conn = sqlite3.connect(db)
    conn.execute("""CREATE TABLE club_stock (
        sku TEXT, date TEXT, club TEXT, club_name TEXT,
        in_stock INT, qty INT, PRIMARY KEY (sku, date, club))""")
    conn.executemany("INSERT INTO club_stock VALUES (?,?,?,?,?,?)", rows)
    conn.commit()
    conn.close()
    return str(db)


def test_club_stock_diff_transiciones(tmp_path, monkeypatch):
    monkeypatch.setattr(sweep, "DB_PATH", _club_db(tmp_path, [
        ("A", "2026-10-13", "sa", "Santa Ana", 1, 10),
        ("A", "2026-10-14", "sa", "Santa Ana", 0, 0),   # club_agotado
        ("B", "2026-10-13", "sa", "Santa Ana", 0, 0),
        ("B", "2026-10-14", "sa", "Santa Ana", 1, 4),   # club_volvio
        ("C", "2026-10-13", "sa", "Santa Ana", 1, 10),
        ("C", "2026-10-14", "sa", "Santa Ana", 1, 5),   # se_agota (-50%)
        ("D", "2026-10-13", "sa", "Santa Ana", 1, 10),
        ("D", "2026-10-14", "sa", "Santa Ana", 1, 9),   # -10%: nada
    ]))
    products = {s: {"title": s, "price_SV": 100} for s in "ABCD"}
    ev = sweep.club_stock_diff("2026-10-14", {"A", "B", "C", "D"},
                               products)
    por_sku = {e["sku"]: e["type"] for e in ev}
    assert por_sku == {"A": "club_agotado", "B": "club_volvio",
                       "C": "se_agota"}
    assert ev[2]["qty_from"] == 10 and ev[2]["qty_to"] == 5


def test_club_stock_diff_solo_candidatos(tmp_path, monkeypatch):
    monkeypatch.setattr(sweep, "DB_PATH", _club_db(tmp_path, [
        ("A", "2026-10-13", "sa", "Santa Ana", 1, 10),
        ("A", "2026-10-14", "sa", "Santa Ana", 0, 0),
        ("Z", "2026-10-13", "sa", "Santa Ana", 1, 10),
        ("Z", "2026-10-14", "sa", "Santa Ana", 0, 0),
    ]))
    ev = sweep.club_stock_diff("2026-10-14", {"A"}, {})
    assert [e["sku"] for e in ev] == ["A"]   # Z no es candidato


def test_club_stock_diff_sin_dia_previo(tmp_path, monkeypatch):
    monkeypatch.setattr(sweep, "DB_PATH", _club_db(tmp_path, [
        ("A", "2026-10-14", "sa", "Santa Ana", 0, 0)]))
    assert sweep.club_stock_diff("2026-10-14", {"A"}, {}) == []


def test_club_stock_diff_sin_db(tmp_path, monkeypatch):
    monkeypatch.setattr(sweep, "DB_PATH", str(tmp_path / "nada.db"))
    assert sweep.club_stock_diff("2026-10-14", {"A"}, {}) == []


# ---------- stock_candidates ----------

def test_stock_candidates_prioriza_ofertas_y_favs(tmp_path, monkeypatch):
    """Con >400 eventos recientes, ofertas activas y favoritos nunca
    quedan fuera del cap."""
    log = tmp_path / "events.jsonl"
    log.write_text(
        "\n".join(json.dumps({"date": "2026-10-10", "sku": f"E{i:04d}",
                              "type": "bajo"})
                  for i in range(500)),
        encoding="utf-8")
    monkeypatch.setattr(sweep, "EVENTS_LOG", str(log))
    products = {"OF1": prod(1000, saving=2.0), "X1": prod(500)}
    cands = sweep.stock_candidates("2026-10-14", products, favs={"FV1"})
    assert "OF1" in cands and "FV1" in cands
    assert len(cands - {"OF1", "FV1"}) <= 400


def test_stock_candidates_ignora_eventos_viejos(tmp_path, monkeypatch):
    log = tmp_path / "events.jsonl"
    log.write_text(json.dumps({"date": "2026-01-01", "sku": "OLD",
                               "type": "bajo"}),
                   encoding="utf-8")
    monkeypatch.setattr(sweep, "EVENTS_LOG", str(log))
    cands = sweep.stock_candidates("2026-10-14", {}, favs=set())
    assert "OLD" not in cands


def test_stock_candidates_acepta_eventos_ya_leidos(tmp_path, monkeypatch):
    """events=<lista> evita releer el log; main() la pasa post-append
    para que los eventos de HOY cuenten como candidatos."""
    log = tmp_path / "events.jsonl"
    monkeypatch.setattr(sweep, "EVENTS_LOG", str(log))
    # la fecha del evento es fija pero la poda usa el reloj real
    monkeypatch.setattr(sweep, "prune_jsonl", lambda *a, **kw: 0)
    sweep.append_events([{"sku": "H1", "type": "bajo", "title": "X"}],
                        "2026-10-14")
    cands = sweep.stock_candidates(
        "2026-10-14", {}, events=sweep.read_events(str(log)))
    assert "H1" in cands
    # y con la lectura por defecto tambien (mismo archivo)
    assert "H1" in sweep.stock_candidates("2026-10-14", {})


# ---------- record_history: skip de categorias heredadas ----------

def test_record_history_respeta_skip_inherited(tmp_path, monkeypatch):
    """SKUs en 'skip' (categorias caidas heredadas del snapshot
    anterior) no fabrican filas falsas en prices.db."""
    db = tmp_path / "prices.db"
    monkeypatch.setattr(sweep, "DB_PATH", str(db))
    sweep.record_history({"A": prod(1000), "B": prod(500)},
                         "2026-10-14", skip={"B"})
    import sqlite3
    con = sqlite3.connect(str(db))
    skus = {r[0] for r in con.execute("select sku from prices")}
    prods = {r[0] for r in con.execute("select sku from products")}
    con.close()
    assert skus == {"A"} and prods == {"A"}


# ---------- main(): orden atomico del run (no --dry) ----------

def _main_env(tmp_path, monkeypatch, cur_products, prev_products=None):
    """Aísla main() en dirs temporales: snapshots/events/db falsos,
    sweep() y la red mockeados. Devuelve las rutas relevantes."""
    snap_dir = tmp_path / "snapshots"
    snap_dir.mkdir()
    log = tmp_path / "events.jsonl"
    db = tmp_path / "prices.db"
    if prev_products is not None:
        (snap_dir / "2026-10-13.json").write_text(json.dumps(
            {"date": "2026-10-13", "synthetic": False,
             "failed_categories": [], "inherited_count": 0,
             "products": prev_products}), encoding="utf-8")
    monkeypatch.setattr(sweep, "SNAP_DIR", str(snap_dir))
    monkeypatch.setattr(sweep, "EVENTS_LOG", str(log))
    monkeypatch.setattr(sweep, "DB_PATH", str(db))
    monkeypatch.setattr(sweep, "today_sv", lambda: "2026-10-14")
    # prune_jsonl usa datetime.now real, no el today_sv mockeado:
    # congelado aqui, los eventos de "hoy" (fecha fija 2026-10-14)
    # quedarian fuera de la ventana de retencion segun pasa el tiempo
    monkeypatch.setattr(sweep, "prune_jsonl", lambda *a, **kw: 0)
    monkeypatch.setattr(sweep, "sweep", lambda: (dict(cur_products), set()))
    monkeypatch.setattr(sweep, "favs_remote", lambda: set())
    monkeypatch.setattr(sweep, "fetch_club_stock", lambda *a, **kw: 0)
    # sin credenciales: si un test no stubea reconcile, el real salta
    # de inmediato (skipped) sin tocar la red ni el entorno del dev
    monkeypatch.setattr(common, "sb_env", lambda: ("", ""))
    monkeypatch.setattr(sweep.sys, "argv", ["sweep.py"])
    return {"snap": snap_dir / "2026-10-14.json", "log": log, "db": db}


def _log_events(log):
    return [json.loads(line)
            for line in log.read_text(encoding="utf-8").splitlines()]


def test_main_eventos_anexados_antes_de_historia(tmp_path, monkeypatch):
    """Si record_history falla, los eventos YA quedaron en el log y
    NO existe snapshot de hoy (su existencia = corrida completa)."""
    env = _main_env(tmp_path, monkeypatch,
                    {"A": prod(800)},
                    prev_products={"A": prod(1000)})
    def boom(*a, **kw):
        raise RuntimeError("db rota")
    monkeypatch.setattr(sweep, "record_history", boom)
    import pytest
    with pytest.raises(RuntimeError):
        sweep.main()
    ev = _log_events(env["log"])
    assert [e["type"] for e in ev] == ["rebaja"]
    assert not env["snap"].exists(), "sin snapshot: el run quedo incompleto"


def test_main_reintento_no_duplica_eventos(tmp_path, monkeypatch):
    """Segundo intento tras la caida: append_events dedupea, la
    corrida termina con snapshot y la historia queda grabada."""
    env = _main_env(tmp_path, monkeypatch,
                    {"A": prod(800)},
                    prev_products={"A": prod(1000)})
    calls = {"n": 0}
    real_rh = sweep.record_history
    def flaky(*a, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("db rota")
        return real_rh(*a, **kw)
    monkeypatch.setattr(sweep, "record_history", flaky)
    import pytest
    with pytest.raises(RuntimeError):
        sweep.main()
    sweep.main()   # reintento con el mismo prev
    ev = _log_events(env["log"])
    assert [(e["date"], e["sku"], e["type"]) for e in ev] == [
        ("2026-10-14", "A", "rebaja")], "sin duplicados tras reintento"
    assert env["snap"].exists()
    snap = json.loads(env["snap"].read_text(encoding="utf-8"))
    assert list(snap)[:4] == ["date", "synthetic",
                              "failed_categories", "inherited_count"]
    import sqlite3
    con = sqlite3.connect(str(env["db"]))
    assert con.execute("select count(*) from prices "
                       "where date='2026-10-14'").fetchone()[0] == 1
    con.close()


def test_main_corrida_normal_mismos_eventos_que_diff(tmp_path, monkeypatch):
    """El reorden no cambia lo que termina en el log: mismos eventos
    que sweep.diff(prev, cur) directo, con date de hoy."""
    prev = {"A": prod(1000), "B": prod(500, inv="in stock")}
    cur = {"A": prod(700), "B": prod(500, inv="out of stock")}
    env = _main_env(tmp_path, monkeypatch, cur, prev_products=prev)
    sweep.main()
    esperado = sweep.diff(prev, cur, "2026-10-14")
    got = [(e["type"], e["sku"]) for e in _log_events(env["log"])]
    want = [(e["type"], e["sku"]) for e in esperado]
    assert sorted(got) == sorted(want) and got
    assert all(e["date"] == "2026-10-14" for e in _log_events(env["log"]))
    assert env["snap"].exists()


# ---------- favs_remote: la falla queda en anotacion publica ----------

def test_favs_remote_sin_credenciales_avisa(capsys, monkeypatch):
    monkeypatch.setattr(sweep, "sb_env", lambda: ("", ""))
    assert sweep.favs_remote() == set()
    out = capsys.readouterr().out
    assert "::warning title=favs::" in out
    assert "Supabase no configurado" in out


def test_favs_remote_lectura_falla_avisa(capsys, monkeypatch):
    monkeypatch.setattr(sweep, "sb_env", lambda: ("e", "k"))

    def boom(table, **kw):
        raise common.CloudReadError("favs: HTTP 500")
    monkeypatch.setattr(sweep, "sb_rows", boom)
    assert sweep.favs_remote() == set()
    out = capsys.readouterr().out
    assert "::warning title=favs::" in out
    assert "lectura de Supabase fallo" in out
    assert "CloudReadError" in out


def test_favs_remote_tabla_vacia_avisa(capsys, monkeypatch):
    monkeypatch.setattr(sweep, "sb_env", lambda: ("e", "k"))
    monkeypatch.setattr(sweep, "sb_rows",
                        lambda t, **kw: [{"id": "1"}, {"sku": None}])
    assert sweep.favs_remote() == set()
    out = capsys.readouterr().out
    assert "::warning title=favs::" in out
    assert "0 favoritos" in out


def test_favs_remote_ok_sin_anotacion(capsys, monkeypatch):
    monkeypatch.setattr(sweep, "sb_env", lambda: ("e", "k"))
    monkeypatch.setattr(sweep, "sb_rows",
                        lambda t, **kw: [{"sku": 123}, {"sku": "ABC"}])
    assert sweep.favs_remote() == {"123", "ABC"}
    assert "::warning title=favs::" not in capsys.readouterr().out


# ---------- history_store: reconcile en main() ----------

def _rec_stub(calls):
    """reconcile stub: graba la llamada como ("reconcile",
    restore_only, conn_path); devuelve resumen en cero."""
    def rec(**kw):
        calls.append(("reconcile", kw.get("restore_only"),
                      kw.get("conn_path")))
        return {"uploaded_days": 0, "uploaded_rows": 0,
                "restored_days": 0, "restored_rows": 0,
                "meta_up": 0, "meta_down": 0,
                "skipped": None, "error": None}
    return rec


def test_main_reconcile_antes_y_despues_de_historia(tmp_path, monkeypatch):
    """main() reconcilia en dos pases: restore_only ANTES de
    history_index (un cache frio se repuebla sin subir nada) y
    completo DESPUES de record_history/stock (sube el dia de hoy)."""
    import history_store
    env = _main_env(tmp_path, monkeypatch,
                    {"A": prod(800)},
                    prev_products={"A": prod(1000)})
    calls = []
    monkeypatch.setattr(history_store, "reconcile", _rec_stub(calls))
    real_hi = sweep.history_index
    monkeypatch.setattr(sweep, "history_index",
                        lambda: (calls.append("history_index"),
                                 real_hi())[1])
    real_rh = sweep.record_history
    monkeypatch.setattr(sweep, "record_history",
                        lambda *a, **k: (calls.append("record_history"),
                                         real_rh(*a, **k)))
    sweep.main()
    recs = [c for c in calls if isinstance(c, tuple)]
    assert [r[1] for r in recs] == [True, False]  # flags antes/despues
    assert all(r[2] == str(env["db"]) for r in recs)
    assert calls[0][0] == "reconcile" and calls[0][1] is True
    assert calls.index("history_index") > 0
    assert calls.index("record_history") < calls.index(
        recs[1], calls.index("record_history"))
    assert len(recs) == 2


def test_main_dry_no_sincroniza_historia(tmp_path, monkeypatch):
    """--dry jamas sincroniza: reconcile no se invoca."""
    import history_store
    snap_dir = tmp_path / "snapshots"
    snap_dir.mkdir()
    for name, price in (("2026-10-13.json", 1000),
                        ("2026-10-14.json", 800)):
        (snap_dir / name).write_text(json.dumps(
            {"date": name[:-5], "synthetic": False,
             "failed_categories": [], "inherited_count": 0,
             "products": {"A": prod(price)}}), encoding="utf-8")
    monkeypatch.setattr(sweep, "SNAP_DIR", str(snap_dir))
    monkeypatch.setattr(sweep, "EVENTS_LOG", str(tmp_path / "e.jsonl"))
    monkeypatch.setattr(sweep, "DB_PATH", str(tmp_path / "prices.db"))
    monkeypatch.setattr(sweep.sys, "argv", ["sweep.py", "--dry"])
    calls = []
    monkeypatch.setattr(history_store, "reconcile", _rec_stub(calls))
    sweep.main()
    assert calls == []


def test_rotacion_snapshots_no_pierde_historia(tmp_path, monkeypatch):
    """35 corridas diarias via main(): solo quedan 7 archivos de
    snapshot y prices.db conserva las 35 fechas — la rotacion JAMAS
    borra historia (no existe ningun DELETE de prices)."""
    env = _main_env(tmp_path, monkeypatch, {"A": prod(1000)})
    base = datetime(2026, 9, 19)
    for i in range(35):
        day = (base + timedelta(days=i)).strftime("%Y-%m-%d")
        monkeypatch.setattr(sweep, "today_sv", lambda d=day: d)
        sweep.main()
    snaps = sorted(os.listdir(env["snap"].parent))
    assert len(snaps) == 7                       # solo archivos se podan
    assert snaps[0][:-5] == (base + timedelta(days=28)
                             ).strftime("%Y-%m-%d")
    assert snaps[-1][:-5] == (base + timedelta(days=34)
                              ).strftime("%Y-%m-%d")
    con = sqlite3.connect(str(env["db"]))
    fechas = {r[0] for r in con.execute("SELECT DISTINCT date FROM prices")}
    total = con.execute("SELECT COUNT(*) FROM prices").fetchone()[0]
    con.close()
    assert total == 35 and len(fechas) == 35     # ninguna fecha perdida
    assert base.strftime("%Y-%m-%d") in fechas
    assert (base + timedelta(days=34)).strftime("%Y-%m-%d") in fechas
