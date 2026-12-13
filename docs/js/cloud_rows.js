// cloud_rows.js - transporte de filas personales sobre Supabase
// PostgREST + registro anonimo de suscripciones push (pushSubscribe:
// push_subs queda FUERA del allowlist — RLS solo le permite INSERT a
// anon). Modulo deliberadamente aislado: sin IO al importar ni al
// construir, sin reintentos ni ids generados — sync/outbox sigue
// siendo dueno de eso.
const PWCloudRows = (() => {
  "use strict";

  // las seis tablas personales; push_subs (registro anonimo via
  // pushSubscribe) y TerraSAT quedan fuera por decision
  const TABLES = new Set(["favs", "compras", "targets",
    "siman_watch", "siman_muted", "siman_seen"]);
  const PAGE = 500;
  const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
  const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/i;

  const fault = (code, message) => Object.assign(new Error(message), { code });
  const current = options => options?.isCurrent || (() => true);
  const requireCurrent = live => {
    if (!live()) throw Object.assign(fault(0, "stale request"), { stale: true });
  };

  // ---- validacion previa a cualquier IO (code 400, errores del caller) ----
  const checkTable = table => {
    if (!TABLES.has(table))
      throw fault(400, "tabla fuera del allowlist: " + String(table));
  };
  const idShape = v => typeof v === "string" && ID_RE.test(v);
  const checkId = id => {
    if (!idShape(id)) throw fault(400, "row id invalido");
  };
  // data: objeto no nulo ni array; jamas claves reservadas PROPIAS (id,
  // user_id, $*). No muta el objeto del caller.
  const checkData = data => {
    if (typeof data !== "object" || data === null || Array.isArray(data))
      throw fault(400, "data debe ser un objeto");
    for (const k of Object.getOwnPropertyNames(data))
      if (k === "id" || k === "user_id" || k.startsWith("$"))
        throw fault(400, "campo reservado en data: " + k);
  };
  // copia inmutable del payload ANTES de cualquier await: el caller
  // puede mutar su objeto mientras la sesion/request estan pendientes y
  // un toJSON() tramposo tampoco logra colar claves reservadas
  const snapshotData = data => {
    checkData(data);
    let copy;
    try { copy = JSON.parse(JSON.stringify(data)); }
    catch (_) { throw fault(400, "data no es JSON serializable"); }
    checkData(copy);
    return copy;
  };

  // origen https limpio (sin userinfo/query/hash/path salvo '/'), o
  // HTTP unicamente en loopback para desarrollo local; publishable key
  // nunca un secreto moderno sb_secret_*. Devuelve {base, key, fetch}
  const checkConfig = cfg => {
    const { url, publishableKey, fetcher } = cfg || {};
    let base;
    try {
      if (typeof url !== "string") throw fault(400, "url requerida");
      base = new URL(url);
    } catch (e) {
      if (e && e.code === 400) throw e;
      throw fault(400, "url Supabase invalida");
    }
    const loopback = base.hostname === "localhost"
      || base.hostname === "127.0.0.1" || base.hostname === "[::1]";
    if (base.username || base.password || base.search || base.hash
        || base.pathname !== "/"
        || (base.protocol !== "https:"
            && !(base.protocol === "http:" && loopback)))
      throw fault(400, "url Supabase debe ser origen https limpio");
    if (typeof publishableKey !== "string" || !publishableKey
        || publishableKey.startsWith("sb_secret_"))
      throw fault(400, "publishableKey invalida");
    if (fetcher !== undefined && typeof fetcher !== "function")
      throw fault(400, "fetcher debe ser funcion");
    return { base,
             fetchImpl: fetcher === undefined
               ? ((...a) => globalThis.fetch(...a)) : fetcher };
  };

  // fila PostgREST: id + user_id + negocio plano. user_id debe ser el de
  // la sesion capturada - una fila de otro dueno es error (502), no dato
  const sbNorm = (row, userId) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)
        || !idShape(row.id) || row.user_id !== userId)
      throw fault(502, "fila Supabase invalida o de otro dueno");
    const data = Object.fromEntries(
      Object.entries(row).filter(([k]) => k !== "id" && k !== "user_id"));
    return { id: row.id, data };
  };
  const sbNormAt = (row, id, userId) => {
    const n = sbNorm(row, userId);
    if (n.id !== id) throw fault(502, "id de respuesta no coincide");
    return n;
  };

  // acumulador de listado: ids unicos en TODA la lista, cursor que
  // siempre avanza, pagina invalida jamas equivale a dataset vacio
  const pushPage = (out, seen, page, norm) => {
    for (const r of page) {
      const n = norm(r);
      if (seen.has(n.id)) throw fault(502, "id duplicado en listado");
      seen.add(n.id);
      out.push(n);
    }
  };
  const nextCursor = (last, cursor, table) => {
    if (last === cursor) throw fault(502, "cursor sin avance en " + table);
    return last;
  };

  // ---- Supabase PostgREST (tablas autenticadas, RLS por dueno) ----
  const supabase = (cfg = {}) => {
    const { getSession, schema = "public" } = cfg;
    const { base, fetchImpl } = checkConfig(cfg);
    if (typeof getSession !== "function")
      throw fault(400, "getSession debe ser funcion");
    if (typeof schema !== "string" || !SCHEMA_RE.test(schema))
      throw fault(400, "schema invalido");

    // UNA adquisicion de sesion por operacion publica: token+uid
    // capturados gobiernan todos los requests del llamado - re-adquirir
    // a mitad de un listado podria traer ya la sesion de otra cuenta
    const sess = async live => {
      requireCurrent(live);
      let s;
      try {
        s = await getSession();
      } catch (e) {
        requireCurrent(live);
        throw e;
      }
      requireCurrent(live);
      if (!s || typeof s.accessToken !== "string" || !s.accessToken
          || typeof s.userId !== "string" || !s.userId)
        throw fault(401, "Supabase: sin sesion autenticada");
      return { accessToken: s.accessToken, userId: s.userId };
    };

    // request PostgREST con perfil en headers, sin credenciales, sin
    // cache y sin redirects. El cuerpo de un error HTTP NUNCA se lee ni
    // se copia al mensaje (puede traer detalles/datos del backend)
    const req = async (live, s, method, table, params, body, prefer) => {
      const u = new URL("/rest/v1/" + encodeURIComponent(table), base);
      for (const [k, v] of params) u.searchParams.set(k, v);
      const headers = {
        apikey: cfg.publishableKey,
        Authorization: `Bearer ${s.accessToken}`,
        "Accept-Profile": schema,
        "Content-Profile": schema,
      };
      if (prefer) headers["Prefer"] = prefer;
      const init = { method, headers, credentials: "omit",
                     cache: "no-store", redirect: "error" };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      requireCurrent(live);
      let res;
      try {
        res = await fetchImpl(u.href, init);
      } catch (e) {
        requireCurrent(live);
        throw e;   // errores de red propagan tal cual
      }
      requireCurrent(live);
      if (!res || typeof res.status !== "number")
        throw fault(502, "respuesta Supabase invalida");
      if (res.status < 200 || res.status >= 300)
        throw fault(res.status, "Supabase HTTP " + res.status);
      return res;
    };

    // toda respuesta JSON exitosa de lectura/escritura es un array
    const rows = async (live, res) => {
      requireCurrent(live);
      let r;
      try {
        r = await res.json();
      } catch (e) {
        requireCurrent(live);
        throw e;   // JSON malformado propaga
      }
      requireCurrent(live);
      if (!Array.isArray(r))
        throw fault(502, "respuesta Supabase no es lista");
      return r;
    };

    // PostgREST puede recortar por debajo del limit pedido: una pagina
    // corta NO es fin de lista - solo una pagina vacia confirma el EOF.
    // Devolver la pagina corta como final fabricaria un parcial que el
    // merge leeria como borrados remotos
    const list = async (table, options) => {
      checkTable(table);
      const live = current(options);
      try {
        const s = await sess(live);
        const out = [];
        const seen = new Set();
        let cursor = null;
        for (;;) {
          const params = [["select", "*"],
                          ["user_id", "eq." + s.userId],
                          ["order", "id.asc"],
                          ["limit", String(PAGE)]];
          if (cursor) params.push(["id", "gt." + cursor]);
          const res = await req(live, s, "GET", table, params);
          const page = await rows(live, res);
          pushPage(out, seen, page, r => sbNorm(r, s.userId));
          if (!page.length) return out;
          cursor = nextCursor(page[page.length - 1].id, cursor, table);
        }
      } catch (e) {
        if (e && e.stale) return null;
        if (!live()) return null;
        throw e;
      }
    };

    const get = async (table, id, options) => {
      checkTable(table);
      checkId(id);
      const live = current(options);
      const s = await sess(live);
      const res = await req(live, s, "GET", table,
        [["select", "*"], ["user_id", "eq." + s.userId],
         ["id", "eq." + id], ["limit", "1"]]);
      const page = await rows(live, res);
      if (!page.length) throw fault(404, "fila ausente");
      if (page.length > 1) throw fault(502, "respuesta multiple");
      return sbNormAt(page[0], id, s.userId);
    };

    // id y user_id salen del caller/sesion capturada - jamas del body.
    // payload es la copia tomada antes del primer await
    const create = async (table, id, data, options) => {
      checkTable(table);
      checkId(id);
      const payload = snapshotData(data);
      const live = current(options);
      const s = await sess(live);
      const res = await req(live, s, "POST", table, [],
        { ...payload, id, user_id: s.userId }, "return=representation");
      const page = await rows(live, res);
      if (page.length !== 1) throw fault(502, "create sin fila unica");
      return sbNormAt(page[0], id, s.userId);
    };

    // PATCH lleva SOLO negocio en el body - la identidad nunca se muta
    const update = async (table, id, data, options) => {
      checkTable(table);
      checkId(id);
      const payload = snapshotData(data);
      const live = current(options);
      const s = await sess(live);
      const res = await req(live, s, "PATCH", table,
        [["user_id", "eq." + s.userId], ["id", "eq." + id]],
        payload, "return=representation");
      const page = await rows(live, res);
      if (!page.length) throw fault(404, "fila ausente");
      if (page.length > 1) throw fault(502, "respuesta multiple");
      return sbNormAt(page[0], id, s.userId);
    };

    // DELETE con return=minimal: ausente tambien resuelve (204) - no se
    // decodifica ningun cuerpo en el exito
    const remove = async (table, id, options) => {
      checkTable(table);
      checkId(id);
      const live = current(options);
      const s = await sess(live);
      await req(live, s, "DELETE", table,
        [["user_id", "eq." + s.userId], ["id", "eq." + id]],
        undefined, "return=minimal");
      requireCurrent(live);
      return undefined;
    };

    return Object.freeze({ list, get, create, update, remove });
  };

  // ---- push_subs: registro ANONIMO (sin sesion de usuario) ----
  // RLS permite solo INSERT a anon: se manda apikey publishable SIN
  // Authorization de usuario y Prefer:return=minimal (la politica
  // niega SELECT — pedir representacion seria 403). Duplicado = 409:
  // el endpoint ya estaba registrado y cuenta como exito. La fila
  // pasa intacta al body — el caller es dueno de su contenido
  const pushSubscribe = (cfg = {}) => {
    const { base, fetchImpl } = checkConfig(cfg);
    return async row => {
      if (typeof row !== "object" || row === null || Array.isArray(row)
          || !idShape(row.id)
          || typeof row.endpoint !== "string" || !row.endpoint
          || typeof row.keys !== "string"
          || (row.ua != null && typeof row.ua !== "string"))
        throw fault(400, "suscripcion invalida");
      const res = await fetchImpl(base.origin + "/rest/v1/push_subs", {
        method: "POST",
        headers: { apikey: cfg.publishableKey,
                   "Content-Type": "application/json",
                   Prefer: "return=minimal" },
        credentials: "omit", cache: "no-store", redirect: "error",
        body: JSON.stringify(row) });
      if (!res || typeof res.status !== "number")
        throw fault(502, "respuesta Supabase invalida");
      if (res.status === 409) return;        // ya existia: registrada
      if (res.status < 200 || res.status >= 300)
        throw fault(res.status, "Supabase HTTP " + res.status);
    };
  };

  return Object.freeze({ supabase, pushSubscribe });
})();
if (typeof module === "object" && module.exports)
  module.exports = PWCloudRows;
