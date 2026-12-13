"""Tests de common.sb_rows / sb_request / sb_delete — cliente
PostgREST con service key y paginacion por cursor sobre id.

Todo con sb_env/sb_request stubeados: ningun test toca la red ni
necesita credenciales reales."""

from unittest.mock import patch

import common
import pytest


def _pages(pages):
    """sb_request fake: cada llamada devuelve la pagina siguiente."""
    it = iter(pages)
    def fake(method, table, params=None, body=None, prefer=None,
             timeout=20):
        return next(it)
    return fake


def _env():
    return ("https://fixture.supabase.co", "service-key")


def test_paginacion_cursor_hasta_pagina_vacia():
    """Pagina CORTA no es el fin (max-rows puede recortar): se sigue
    con id.gt.<ultimo> hasta una pagina realmente VACIA."""
    rows = [{"id": str(i)} for i in range(5)]
    pages = [(rows[:2], 200), (rows[2:4], 200), (rows[4:], 200),
             ([], 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        out = common.sb_rows("favs", limit=2, strict=True)
    assert [r["id"] for r in out] == ["0", "1", "2", "3", "4"]


def test_mas_de_500_filas_paginadas_devuelve_todas():
    """>500 filas con el limit por defecto: cursor real, todo vuelve."""
    rows = [{"id": f"{i:04d}"} for i in range(650)]
    pages = [(rows[:500], 200), (rows[500:], 200), ([], 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        out = common.sb_rows("favs", strict=True)
    assert len(out) == 650
    assert out[0]["id"] == "0000" and out[-1]["id"] == "0649"


def test_pagina2_falla_strict_lanza_y_nunca_parcial(capsys):
    pages = [([{"id": "1"}, {"id": "2"}], 200), (None, 503)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        with pytest.raises(common.CloudReadError):
            common.sb_rows("favs", limit=2, strict=True)
    pages = [([{"id": "1"}, {"id": "2"}], 200), (None, 503)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        # no-strict: [] siempre — jamas devuelve la mitad de la tabla
        assert common.sb_rows("favs", limit=2) == []
    assert "no partial rows" in capsys.readouterr().out


def test_cursor_estancado_lanza():
    """id.gt que no avanza (pagina repetida) es error, no loop."""
    page = [{"id": "1"}, {"id": "2"}]
    pages = [(page, 200), (page, 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        with pytest.raises(common.CloudReadError):
            common.sb_rows("favs", limit=2, strict=True)


def test_ids_duplicados_lanzan():
    pages = [([{"id": "1"}, {"id": "1"}], 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        with pytest.raises(common.CloudReadError):
            common.sb_rows("favs", strict=True)


def test_fila_no_dict_lanza():
    pages = [([{"id": "1"}, "no-dict"], 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        with pytest.raises(common.CloudReadError):
            common.sb_rows("favs", strict=True)


def test_respuesta_no_lista_lanza():
    """PostgREST responde array; un objeto de error con 200 no cuela."""
    pages = [({"message": "x"}, 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        with pytest.raises(common.CloudReadError):
            common.sb_rows("favs", strict=True)


def test_vacio_valido_devuelve_lista_vacia():
    pages = [([], 200)]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", _pages(pages)):
        assert common.sb_rows("favs", strict=True) == []


def test_params_orden_limit_y_cursor():
    """order=id.asc + limit siempre; id=gt.<ultimo> desde la pagina 2."""
    seen = []
    it = iter([([{"id": "9"}], 200), ([], 200)])
    def fake2(method, table, params=None, body=None, prefer=None,
              timeout=20):
        seen.append((method, table, dict(params)))
        return next(it)
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", fake2):
        common.sb_rows("favs", limit=1, strict=True)
    assert len(seen) == 2
    assert seen[0][0] == "GET" and seen[0][1] == "favs"
    assert seen[0][2] == {"order": "id.asc", "limit": "1"}
    assert "id" not in seen[0][2]
    assert seen[1][2] == {"order": "id.asc", "limit": "1",
                          "id": "gt.9"}


def test_sin_config_non_strict_vacio_y_strict_lanza():
    with patch.object(common, "sb_env", return_value=("", "")):
        assert common.sb_rows("favs") == []
        with pytest.raises(common.CloudReadError):
            common.sb_rows("favs", strict=True)


def test_sb_delete_204_y_404_ok_sin_creds_false():
    seen = []
    def fake(method, table, params=None, body=None, prefer=None,
             timeout=20):
        seen.append((method, params, prefer))
        return None, 204
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request", fake):
        assert common.sb_delete("push_subs", "sub-1") is True
    assert seen == [("DELETE", {"id": "eq.sub-1"}, "return=minimal")]
    with patch.object(common, "sb_env", _env), \
            patch.object(common, "sb_request",
                         lambda *a, **k: (None, 404)):
        assert common.sb_delete("push_subs", "sub-1") is True
    with patch.object(common, "sb_env", return_value=("", "")):
        assert common.sb_delete("push_subs", "sub-1") is False


# ---------- gh_* annotations / step summary ----------

def test_gh_niveles_mismo_escape(capsys):
    """error/warning/notice comparten escape y recorte via _gh_cmd."""
    msg = "100%" + chr(10) + "x"
    common.gh_error("T", msg)
    common.gh_warning("T", msg)
    common.gh_notice("T", msg)
    esc = "100%25%0Ax"
    assert capsys.readouterr().out.splitlines() == [
        f"::error title=T::{esc}",
        f"::warning title=T::{esc}",
        f"::notice title=T::{esc}"]


def test_gh_error_trunca_a_300(capsys):
    common.gh_error("T", "x" * 400)
    assert capsys.readouterr().out.strip() == \
        "::error title=T::" + "x" * 300


def test_gh_summary_escribe_solo_con_env(monkeypatch, tmp_path):
    f = tmp_path / "summary.md"
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    common.gh_summary("no-op fuera de CI")  # sin env: no explota ni crea
    assert not f.exists()
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(f))
    common.gh_summary("### Titulo\n- linea")
    common.gh_summary("- otra")
    assert f.read_text(encoding="utf-8") == \
        "### Titulo\n- linea\n- otra\n"
