// sb_auth.js - cliente GoTrue (Supabase Auth) por REST: sesion por
// correo+password, refresh transparente single-flight y persistencia
// local. Modulo aislado como cloud_rows.js: sin IO al importar ni al
// construir; el boot llama restore().
//
// La sesion vive en localStorage bajo "pw-sb-session" — GLOBAL, fuera
// del namespace PWStore: es credencial del dispositivo, no data del
// usuario (no debe rehidratarse ni exportarse por cuenta). Los tokens
// jamas se loguean ni se exponen fuera de getSession().
const PWSbAuth = (() => {
  "use strict";

  const SESSION_KEY = "pw-sb-session";
  const SKEW_S = 60;               // refrescar si expira en <60s
  const fault = (code, message) =>
    Object.assign(new Error(message), { code });

  // origen https limpio (sin userinfo/query/hash/path salvo "/"), o
  // http solo en loopback — mismo criterio que cloud_rows.js
  const checkUrl = u => {
    let base;
    try {
      if (typeof u !== "string") throw fault(400, "url requerida");
      base = new URL(u);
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
    return base;
  };

  const gotrue = (cfg = {}) => {
    const { url, publishableKey, fetcher, storage } = cfg;
    const base = checkUrl(url);
    // la llave publicable nunca es un secreto moderno sb_secret_*
    if (typeof publishableKey !== "string" || !publishableKey
        || publishableKey.startsWith("sb_secret_"))
      throw fault(400, "publishableKey invalida");
    if (fetcher !== undefined && typeof fetcher !== "function")
      throw fault(400, "fetcher debe ser funcion");
    if (storage !== undefined
        && (typeof storage !== "object" || storage === null
            || typeof storage.getItem !== "function"
            || typeof storage.setItem !== "function"
            || typeof storage.removeItem !== "function"))
      throw fault(400, "storage invalido");
    const fetchImpl = fetcher === undefined
      ? ((...a) => globalThis.fetch(...a)) : fetcher;
    const store = storage === undefined
      ? () => globalThis.localStorage : () => storage;

    // sesion persistida: {access_token, refresh_token, expires_at
    // (epoch s), user:{id,email}} — la forma de GoTrue; nunca otra
    // cosa y jamas se imprime
    const readSess = () => {
      try {
        const raw = store().getItem(SESSION_KEY);
        if (raw == null) return null;
        const s = JSON.parse(raw);
        if (!s || typeof s !== "object"
            || typeof s.access_token !== "string" || !s.access_token
            || typeof s.refresh_token !== "string" || !s.refresh_token
            || !s.user || typeof s.user.id !== "string" || !s.user.id)
          return null;
        return s;
      } catch (_) { return null; }
    };
    const writeSess = s => {
      try { store().setItem(SESSION_KEY, JSON.stringify(s)); }
      catch (_) {}
    };
    const clearSess = () => {
      try { store().removeItem(SESSION_KEY); } catch (_) {}
    };

    // request GoTrue. El cuerpo de un error NUNCA se lee ni copia al
    // mensaje: el status numerico viaja en .code (400/401/422 de
    // credenciales -> el caller decide el texto a mostrar)
    const req = async (path, body, token) => {
      const headers = { apikey: publishableKey,
                        "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchImpl(base.origin + "/auth/v1/" + path, {
        method: "POST", headers, credentials: "omit",
        cache: "no-store", redirect: "error",
        body: JSON.stringify(body) });
      if (!res || typeof res.status !== "number")
        throw fault(502, "respuesta GoTrue invalida");
      return res;
    };
    const json = async res => {
      try { return await res.json(); }
      catch (_) { return null; }
    };

    // access+refresh+user de una respuesta GoTrue (token, signup con
    // autoconfirm). expires_at en epoch segundos (GoTrue puede darlo
    // directo o via expires_in)
    const toSess = j => {
      if (!j || typeof j.access_token !== "string" || !j.access_token
          || typeof j.refresh_token !== "string" || !j.refresh_token
          || !j.user || typeof j.user.id !== "string" || !j.user.id)
        return null;
      const exp = typeof j.expires_at === "number"
        ? j.expires_at
        : Math.floor(Date.now() / 1000)
          + (Number.isFinite(j.expires_in) ? j.expires_in : 3600);
      return { access_token: j.access_token,
               refresh_token: j.refresh_token,
               expires_at: exp,
               user: { id: j.user.id,
                       email: typeof j.user.email === "string"
                         ? j.user.email : "" } };
    };
    const pub = s => s && ({ accessToken: s.access_token,
                             userId: s.user.id,
                             email: s.user.email });

    // refresh single-flight: pestanas y llamadas concurrentes dentro
    // de la misma comparten UNA rotacion. GoTrue rota el refresh
    // token: el nuevo se persiste ANTES de devolverse — si otra
    // pestana roto primero, el request con el token viejo falla 401
    // pero la sesion nueva ya esta en storage: se relee y se adopta
    // en vez de declarar la sesion muerta
    let _refreshing = null;
    const doRefresh = async rt => {
      const res = await req("token?grant_type=refresh_token",
                            { refresh_token: rt });
      if (res.status >= 200 && res.status < 300) {
        const s = toSess(await json(res));
        if (!s) throw fault(502, "refresh sin sesion");
        writeSess(s);        // persistir el token nuevo primero
        return s;
      }
      if (res.status === 400 || res.status === 401) {
        const cur = readSess();
        if (cur && cur.refresh_token !== rt) return cur;   // otra
                                                         // pestana roto
        clearSess();
        throw fault(res.status, "sesion expirada");
      }
      throw fault(res.status, "GoTrue HTTP " + res.status);
    };
    const refresh = rt => {
      if (!_refreshing)
        _refreshing = doRefresh(rt)
          .finally(() => { _refreshing = null; });
      return _refreshing;
    };

    // sesion vigente para el transporte de datos: null = no
    // autenticado; si expira en <60s refresca primero. Un error de
    // refresh propaga — fingir sesion vieja es peor que fallar
    const getSession = async () => {
      let s = readSess();
      if (!s) return null;
      if (s.expires_at - Math.floor(Date.now() / 1000) < SKEW_S)
        s = await refresh(s.refresh_token);
      return pub(s);
    };
    // boot: misma semantica — la sesion guardada vuelve (refrescada
    // si hace falta) o null. Los errores propagan: el caller decide
    // seguir en modo local sin perder la sesion persistida
    const restore = () => getSession();

    const signIn = async (email, password) => {
      const res = await req("token?grant_type=password",
                            { email, password });
      if (res.status < 200 || res.status >= 300)
        throw fault(res.status, "GoTrue HTTP " + res.status);
      const s = toSess(await json(res));
      if (!s) throw fault(502, "signin sin sesion");
      writeSess(s);
      return pub(s);
    };

    // signup: con confirmacion de correo GoTrue responde el user SIN
    // sesion -> {confirmEmail:true} (resultado distinguible para que
    // la UI pida revisar el correo); con autoconfirm trae sesion
    const signUp = async (email, password) => {
      const res = await req("signup", { email, password });
      if (res.status < 200 || res.status >= 300)
        throw fault(res.status, "GoTrue HTTP " + res.status);
      const j = await json(res);
      const s = toSess(j);
      if (s) { writeSess(s); return { session: pub(s) }; }
      if (j && typeof j.id === "string" && j.id)
        return { confirmEmail: true };
      throw fault(502, "signup sin usuario");
    };

    // logout: exito solo si el servidor confirma (2xx) o la sesion ya
    // era invalida (401/403 = ya murio alla); en ambos casos la local
    // se borra. Un error de red/5xx propaga SIN borrar nada — el
    // caller puede reintentar y la sesion sigue guardada
    const signOut = async () => {
      const s = readSess();
      if (!s) return;                      // ya estaba cerrada
      const res = await req("logout", {}, s.access_token);
      if ((res.status >= 200 && res.status < 300)
          || res.status === 401 || res.status === 403) {
        clearSess();
        return;
      }
      throw fault(res.status, "GoTrue HTTP " + res.status);
    };

    return Object.freeze({ signIn, signUp, signOut, getSession,
                           restore });
  };

  return Object.freeze({ gotrue });
})();
if (typeof module === "object" && module.exports)
  module.exports = PWSbAuth;
