"use strict";
// cloud_rows.test.js - transporte PWCloudRows.supabase + pushSubscribe.
// Modulo aislado: se require directo, sin harness ni runtime. Toda la IO
// es inyectada: fetch es un fake que graba llamadas; jamas hay red
// real, credenciales reales ni storage.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const PWCloudRows = require("../../docs/js/cloud_rows.js");

// ---- fakes ----
// fetch fake con cola: push(respuesta | {throw}) y graba {url, init}
const qfetch = () => {
  const calls = [];
  const queue = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const n = queue.shift();
    if (!n) throw new Error("fetch sin respuesta encolada");
    if (n && n.throw) throw n.throw;
    return n;
  };
  return { f, calls, push: r => queue.push(r) };
};
// fetch recorder generico con handler libre (echo de body, etc.)
const recFetch = handler => {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { f, calls };
};
const okJson = rows => ({ status: 200, json: async () => rows });
const httpErr = status => ({ status, json: async () => {
  throw new Error("el cuerpo de error nunca debe leerse");
} });
const sessOk = (uid = "u-1") =>
  async () => ({ accessToken: "tok-" + uid, userId: uid });
const mkSb = ({ fetcher, getSession, url = "https://sup.example.com",
                publishableKey = "pk-test", schema } = {}) => {
  const o = { url, publishableKey, getSession, fetcher };
  if (schema !== undefined) o.schema = schema;
  return PWCloudRows.supabase(o);
};
const isStale = e => e && e.stale === true && e.code === 0;
const bad = (code, m) => Object.assign(new Error(m || "x"), { code });

// ---- 1) construccion inerte + config invalida ----
test("construccion inerte: ninguna dependencia se invoca", () => {
  assert.ok(Object.isFrozen(PWCloudRows));
  const n = { sess: 0, fetch: 0 };
  PWCloudRows.supabase({
    url: "https://sup.example.com", publishableKey: "pk",
    getSession: () => { n.sess++; return null; },
    fetcher: () => { n.fetch++; return Promise.resolve(null); },
  });
  const sub = PWCloudRows.pushSubscribe({
    url: "https://sup.example.com", publishableKey: "pk",
    fetcher: () => { n.fetch++; return Promise.resolve(null); },
  });
  assert.equal(typeof sub, "function");
  assert.deepEqual(n, { sess: 0, fetch: 0 });
});

test("config invalida rechazada en construccion (ambas factorias)", () => {
  const gs = () => null;
  const cfgs = [
    {}, { url: "no-es-url" }, { url: "ftp://h" },
    { url: "http://evil.com" },                    // http no-loopback
    { url: "https://u:p@h.com" },                  // userinfo
    { url: "https://h.com/path" },                 // path
    { url: "https://h.com/?x=1" },                 // query
    { url: "https://h.com/#f" },                   // hash
    { url: "https://h.com", publishableKey: "" },
    { url: "https://h.com", publishableKey: "sb_secret_x" },
    { url: "https://h.com", publishableKey: "pk" },
    { url: "https://h.com", publishableKey: "pk", getSession: gs,
      fetcher: 5 },
    { url: "https://h.com", publishableKey: "pk", getSession: gs,
      schema: "bad-name" },
    { url: "https://h.com", publishableKey: "pk", getSession: gs,
      schema: "1abc" },
    { url: "https://h.com", publishableKey: "pk", getSession: gs,
      schema: null },
  ];
  for (const cfg of cfgs)
    assert.throws(() => PWCloudRows.supabase(cfg), e => e.code === 400);
  // pushSubscribe: misma validacion de origen/llave, sin getSession —
  // {url, publishableKey} solo YA es config valida para el push anon
  for (const cfg of cfgs.filter(c => c.getSession === undefined
      && !(c.url === "https://h.com" && c.publishableKey === "pk")))
    assert.throws(() => PWCloudRows.pushSubscribe(cfg),
                  e => e.code === 400);
  // origenes validos que SI construyen
  for (const url of ["https://h.com", "https://h.com/", "https://h.com:8443",
                     "http://localhost:54321", "http://127.0.0.1",
                     "http://[::1]:3000"]) {
    PWCloudRows.supabase({ url, publishableKey: "pk",
                           getSession: gs, fetcher: async () => null });
    PWCloudRows.pushSubscribe({ url, publishableKey: "pk",
                                fetcher: async () => null });
  }
});

// ---- 2) allowlist + validacion de id/data, siempre antes de IO ----
test("tablas fuera de las seis se rechazan con 400 y cero IO", async () => {
  const fx = qfetch();
  let gsCalls = 0;
  const sb = mkSb({ fetcher: fx.f,
    getSession: async () => { gsCalls++; return null; } });
  for (const table of ["push_subs", "terrasat", "terrasat_prices",
                       "../favs", "favs;drop", "FAVS", " favs", "", 7,
                       null, undefined]) {
    await assert.rejects(sb.list(table), e => e.code === 400);
    await assert.rejects(sb.get(table, "r1"), e => e.code === 400);
    await assert.rejects(sb.create(table, "r1", {}),
                         e => e.code === 400);
    await assert.rejects(sb.update(table, "r1", {}),
                         e => e.code === 400);
    await assert.rejects(sb.remove(table, "r1"), e => e.code === 400);
  }
  assert.equal(fx.calls.length, 0);
  assert.equal(gsCalls, 0);
});

test("ids invalidos y campos reservados: 400 sin IO ni mutacion", async () => {
  const fx = qfetch();
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  for (const id of ["", " x", "-x", ".x", "x y", "x/y", "x:y", "x@y",
                    5, null]) {
    await assert.rejects(sb.get("favs", id), e => e.code === 400);
    await assert.rejects(sb.create("favs", id, {}),
                         e => e.code === 400);
    await assert.rejects(sb.remove("favs", id), e => e.code === 400);
  }
  for (const data of [{ id: "x" }, { user_id: "x" }, { $id: "x" },
                      { $createdAt: 1 }, null, [1, 2], "str", 9]) {
    await assert.rejects(sb.create("favs", "r1", data),
                         e => e.code === 400);
    await assert.rejects(sb.update("favs", "r1", data),
                         e => e.code === 400);
  }
  const intact = { $id: "yo", sku: "1" };
  await assert.rejects(sb.create("favs", "r1", intact),
                       e => e.code === 400);
  assert.deepEqual(intact, { $id: "yo", sku: "1" }, "data no se muta");
  assert.equal(fx.calls.length, 0);
});

// ---- 3) Supabase CRUD contract ----
test("supabase get: filtros, headers y flags exactos", async () => {
  const fx = qfetch();
  fx.push(okJson([{ id: "r-1", user_id: "u-1", sku: "111" }]));
  let gsCalls = 0;
  const sb = mkSb({ fetcher: fx.f, getSession: async () => {
    gsCalls++; return { accessToken: "tok-1", userId: "u-1" };
  } });
  const row = await sb.get("favs", "r-1");
  assert.deepEqual(row, { id: "r-1", data: { sku: "111" } });
  assert.equal(fx.calls.length, 1);
  const { url, init } = fx.calls[0];
  const u = new URL(url);
  assert.equal(u.origin, "https://sup.example.com");
  assert.equal(u.pathname, "/rest/v1/favs");
  assert.equal(u.searchParams.get("select"), "*");
  assert.equal(u.searchParams.get("user_id"), "eq.u-1");
  assert.equal(u.searchParams.get("id"), "eq.r-1");
  assert.equal(u.searchParams.get("limit"), "1");
  assert.equal(init.method, "GET");
  assert.equal(init.credentials, "omit");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.apikey, "pk-test");
  assert.equal(init.headers.Authorization, "Bearer tok-1");
  assert.equal(init.headers["Accept-Profile"], "public");
  assert.equal(init.headers["Content-Profile"], "public");
  assert.equal(gsCalls, 1, "una sesion por operacion");
});

test("supabase create/update/remove: body, Prefer y dueno forzado", async () => {
  const fx = qfetch();
  fx.push(okJson([{ id: "r-9", user_id: "u-1", sku: "222" }]));
  fx.push(okJson([{ id: "r-9", user_id: "u-1", sku: "999" }]));
  fx.push({ status: 204, json: async () => {
    throw new Error("DELETE nunca decodifica cuerpo");
  } });
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });

  const data = { sku: "222" };
  const c = await sb.create("favs", "r-9", data);
  assert.deepEqual(c, { id: "r-9", data: { sku: "222" } });
  let { url, init } = fx.calls[0];
  let u = new URL(url);
  assert.equal(init.method, "POST");
  assert.equal(u.pathname, "/rest/v1/favs");
  assert.equal(u.search, "", "POST no lleva filtros");
  assert.deepEqual(JSON.parse(init.body),
                   { sku: "222", id: "r-9", user_id: "u-1" });
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.headers.Prefer, "return=representation");
  assert.deepEqual(data, { sku: "222" }, "caller data intacta");

  const udata = { sku: "999" };
  const up = await sb.update("favs", "r-9", udata);
  assert.deepEqual(up, { id: "r-9", data: { sku: "999" } });
  ({ url, init } = fx.calls[1]);
  u = new URL(url);
  assert.equal(init.method, "PATCH");
  assert.equal(u.searchParams.get("user_id"), "eq.u-1");
  assert.equal(u.searchParams.get("id"), "eq.r-9");
  assert.equal(u.searchParams.get("select"), null);
  assert.deepEqual(JSON.parse(init.body), { sku: "999" },
    "PATCH body solo negocio - identidad jamas en el cuerpo");
  assert.equal(init.headers.Prefer, "return=representation");
  assert.deepEqual(udata, { sku: "999" });

  assert.equal(await sb.remove("favs", "r-9"), undefined);
  ({ url, init } = fx.calls[2]);
  u = new URL(url);
  assert.equal(init.method, "DELETE");
  assert.equal(u.searchParams.get("user_id"), "eq.u-1");
  assert.equal(u.searchParams.get("id"), "eq.r-9");
  assert.equal(init.headers.Prefer, "return=minimal");
  assert.equal(init.body, undefined);
});

test("supabase errores preservados; 409 sin reintento ni id nuevo", async () => {
  // propagacion exacta por codigo
  const fx403 = qfetch();
  fx403.push(httpErr(403));
  const sb403 = mkSb({ fetcher: fx403.f, getSession: sessOk() });
  await assert.rejects(sb403.remove("favs", "r1"),
                       e => e.code === 403);
  const net = new TypeError("fetch failed");
  const fxNet = qfetch();
  fxNet.push({ throw: net });
  const sbNet = mkSb({ fetcher: fxNet.f, getSession: sessOk() });
  await assert.rejects(sbNet.remove("favs", "r1"), e => e === net);
  // 404 en remove: el DELETE no traga cuerpo ni filtra por id?
  // -> PostgREST DELETE sobre fila ausente igual da 204: resuelve
  const fx204 = qfetch();
  fx204.push({ status: 204 });
  const sb204 = mkSb({ fetcher: fx204.f, getSession: sessOk() });
  assert.equal(await sb204.remove("favs", "r1"), undefined);
  // 409 en create: un solo intento, mismo rowId, el error sale intacto
  const fx409 = qfetch();
  fx409.push(httpErr(409));
  const sb409 = mkSb({ fetcher: fx409.f, getSession: sessOk() });
  await assert.rejects(sb409.create("favs", "r9", { sku: "1" }),
                       e => e.code === 409);
  assert.equal(fx409.calls.length, 1, "sin reintento");
  // respuesta de fila con id distinto = 502
  const fxMis = qfetch();
  fxMis.push(okJson([{ id: "otro", user_id: "u-1", sku: "1" }]));
  const sbMis = mkSb({ fetcher: fxMis.f, getSession: sessOk("u-1") });
  await assert.rejects(sbMis.get("favs", "r1"), e => e.code === 502);
  const fxMis2 = qfetch();
  fxMis2.push(okJson([{ id: "otro", user_id: "u-1" }]));
  const sbMis2 = mkSb({ fetcher: fxMis2.f, getSession: sessOk("u-1") });
  await assert.rejects(sbMis2.create("favs", "r1", { s: 1 }),
                       e => e.code === 502);
});

// ---- 4) sesion ----
test("supabase sin sesion valida: 401 antes de cualquier fetch", async () => {
  for (const s of [null, undefined, {}, { accessToken: "t" },
                   { userId: "u" }, { accessToken: "", userId: "u" },
                   { accessToken: "t", userId: "" },
                   { accessToken: 1, userId: "u" }]) {
    const fx = qfetch();
    const sb = mkSb({ fetcher: fx.f, getSession: async () => s });
    await assert.rejects(sb.get("favs", "r1"), e => e.code === 401);
    await assert.rejects(sb.list("favs"), e => e.code === 401);
    assert.equal(fx.calls.length, 0, "sin fetch sin sesion");
  }
});

test("supabase: una sesion capturada gobierna todas las paginas", async () => {
  const fx = qfetch();
  const p1 = Array.from({ length: 500 }, (_, i) =>
    ({ id: "r" + String(i).padStart(4, "0"), user_id: "u-1", v: i }));
  fx.push(okJson(p1));
  fx.push(okJson([{ id: "r0500", user_id: "u-1", v: 500 }]));
  fx.push(okJson([]));                       // pagina vacia = EOF real
  let n = 0;
  // la sesion cambia tras la primera adquisicion - el listado NO debe
  // re-adquirir: las paginas siguen con la identidad capturada
  const sb = mkSb({ fetcher: fx.f, getSession: async () => {
    n++; return { accessToken: "tok-" + n, userId: "u-" + n };
  } });
  const out = await sb.list("favs");
  assert.equal(out.length, 501);
  assert.equal(n, 1, "una sola adquisicion de sesion");
  assert.equal(fx.calls.length, 3);
  for (const c of fx.calls) {
    assert.equal(c.init.headers.Authorization, "Bearer tok-1");
    assert.equal(new URL(c.url).searchParams.get("user_id"), "eq.u-1");
  }
});

// ---- 5) paginacion limit=500 ----
const mkRows = (n, uid, base = 0) => Array.from({ length: n }, (_, i) =>
  ({ id: "r" + String(base + i).padStart(4, "0"), user_id: uid, v: base + i }));

test("list 501 filas = 2 datos + confirmacion vacia", async () => {
  const fx = qfetch();
  fx.push(okJson(mkRows(500, "u-1")));
  fx.push(okJson([{ id: "r0500", user_id: "u-1", v: 500 }]));
  fx.push(okJson([]));
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  const out = await sb.list("compras");
  assert.equal(out.length, 501);
  assert.equal(fx.calls.length, 3,
    "pagina corta NO es EOF: se pide confirmacion vacia");
  const u1 = new URL(fx.calls[0].url);
  const u2 = new URL(fx.calls[1].url);
  const u3 = new URL(fx.calls[2].url);
  assert.equal(u1.searchParams.get("order"), "id.asc");
  assert.equal(u1.searchParams.get("limit"), "500");
  assert.equal(u1.searchParams.get("id"), null);
  assert.equal(u2.searchParams.get("id"), "gt.r0499");
  assert.equal(u3.searchParams.get("id"), "gt.r0500");
});

test("supabase: server recorta a 100 - pagina corta NO es fin", async () => {
  const fx = qfetch();
  fx.push(okJson(mkRows(100, "u-1")));            // r0000-r0099
  fx.push(okJson(mkRows(100, "u-1", 100)));       // r0100-r0199
  fx.push(okJson(mkRows(1, "u-1", 200)));         // r0200
  fx.push(okJson([]));                            // EOF real
  let n = 0;
  const sb = mkSb({ fetcher: fx.f, getSession: async () => {
    n++; return { accessToken: "tok-1", userId: "u-1" };
  } });
  const out = await sb.list("favs");
  assert.equal(out.length, 201);
  assert.equal(fx.calls.length, 4);
  for (const [i, cursor] of [[1, "gt.r0099"], [2, "gt.r0199"],
                             [3, "gt.r0200"]])
    assert.equal(new URL(fx.calls[i].url).searchParams.get("id"), cursor);
  assert.equal(n, 1, "una sola sesion para todo el listado");
  for (const c of fx.calls) {
    assert.equal(c.init.headers.Authorization, "Bearer tok-1");
    assert.equal(new URL(c.url).searchParams.get("user_id"), "eq.u-1");
  }
});

test("supabase: pagina corta seguida de fallo rechaza, nunca parcial", async () => {
  // 3 < 500 ya no es EOF: el siguiente request puede fallar y debe
  // propagar - jamas devolver la pagina corta como dataset completo
  const fx = qfetch();
  fx.push(okJson(mkRows(3, "u-1")));
  fx.push({ throw: new TypeError("socket") });
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  await assert.rejects(sb.list("favs"), e => e instanceof TypeError);
  assert.equal(fx.calls.length, 2);
  const fx2 = qfetch();
  fx2.push(okJson(mkRows(3, "u-1")));
  fx2.push(httpErr(500));
  const sb2 = mkSb({ fetcher: fx2.f, getSession: sessOk("u-1") });
  await assert.rejects(sb2.list("favs"), e => e.code === 500);
  assert.equal(fx2.calls.length, 2);
});

test("misma data con distinto id NO se deduplica", async () => {
  const fx = qfetch();
  fx.push(okJson([
    { id: "a1", user_id: "u-1", sku: "s", paid: 5 },
    { id: "a2", user_id: "u-1", sku: "s", paid: 5 }]));
  fx.push(okJson([]));                            // EOF
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  const b = await sb.list("compras");
  assert.equal(b.length, 2);
  assert.deepEqual(b.map(r => r.id), ["a1", "a2"]);
});

// ---- 6) fallos de paginacion: nunca parcial ----
test("segunda pagina fallida rechaza, jamas parcial", async () => {
  const fx = qfetch();
  fx.push(okJson(mkRows(500, "u-1")));
  fx.push({ throw: new TypeError("socket") });
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  await assert.rejects(sb.list("favs"), e => e instanceof TypeError);

  const fx2 = qfetch();
  fx2.push(okJson(mkRows(500, "u-1")));
  fx2.push(httpErr(500));
  const sb2 = mkSb({ fetcher: fx2.f, getSession: sessOk("u-1") });
  await assert.rejects(sb2.list("favs"), e => e.code === 500);
});

test("cursor repetido, id duplicado y pagina malformada -> 502", async () => {
  // pagina 2 repite el ultimo id (cursor sin avance/dup)
  const fx = qfetch();
  fx.push(okJson(mkRows(500, "u-1")));
  fx.push(okJson([{ id: "r0499", user_id: "u-1", v: 1 },
                  { id: "r0600", user_id: "u-1", v: 2 }]));
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  await assert.rejects(sb.list("favs"), e => e.code === 502);
  // solape: pagina 2 trae un id ya visto que no es el ultimo
  const fxOv = qfetch();
  fxOv.push(okJson(mkRows(500, "u-1")));
  fxOv.push(okJson([{ id: "r0007", user_id: "u-1", v: 1 },
                    { id: "r0600", user_id: "u-1", v: 2 }]));
  const sbOv = mkSb({ fetcher: fxOv.f, getSession: sessOk("u-1") });
  await assert.rejects(sbOv.list("favs"), e => e.code === 502);
  // pagina malformada + fila sin id
  const fxB = qfetch();
  fxB.push({ status: 200, json: async () => ({ rows: [] }) });
  const sbB = mkSb({ fetcher: fxB.f, getSession: sessOk("u-1") });
  await assert.rejects(sbB.list("favs"), e => e.code === 502);
  const fxC = qfetch();
  fxC.push(okJson([{ user_id: "u-1", sku: "x" }]));         // sin id
  const sbC = mkSb({ fetcher: fxC.f, getSession: sessOk("u-1") });
  await assert.rejects(sbC.list("favs"), e => e.code === 502);
});

test("lista vacia es [] valido, no error", async () => {
  const fx = qfetch();
  fx.push(okJson([]));
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  assert.deepEqual(await sb.list("favs"), []);
  assert.equal(fx.calls.length, 1, "primera pagina vacia = EOF directo");
});

// ---- 7) semantica Supabase ----
test("supabase: fila de otro dueno -> 502", async () => {
  const fx = qfetch();
  fx.push(okJson([{ id: "r1", user_id: "u-2", sku: "x" }]));
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  await assert.rejects(sb.list("favs"), e => e.code === 502);
  const fx2 = qfetch();
  fx2.push(okJson([{ id: "r1", user_id: "u-2", sku: "x" }]));
  const sb2 = mkSb({ fetcher: fx2.f, getSession: sessOk("u-1") });
  await assert.rejects(sb2.get("favs", "r1"), e => e.code === 502);
});

test("supabase conteos invalidos: 404 vacio / 502 multiple", async () => {
  // get: [] = 404, >1 = 502
  let fx = qfetch(); fx.push(okJson([]));
  let sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  await assert.rejects(sb.get("favs", "r1"), e => e.code === 404);
  fx = qfetch();
  fx.push(okJson([{ id: "r1", user_id: "u-1" },
                  { id: "r2", user_id: "u-1" }]));
  sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  await assert.rejects(sb.get("favs", "r1"), e => e.code === 502);
  // update: [] = 404, >1 = 502
  fx = qfetch(); fx.push(okJson([]));
  sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  await assert.rejects(sb.update("favs", "r1", { s: 1 }),
                       e => e.code === 404);
  fx = qfetch();
  fx.push(okJson([{ id: "r1", user_id: "u-1" },
                  { id: "r2", user_id: "u-1" }]));
  sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  await assert.rejects(sb.update("favs", "r1", { s: 1 }),
                       e => e.code === 502);
  // create: [] o >1 = 502 (nunca inventar exito)
  fx = qfetch(); fx.push(okJson([]));
  sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  await assert.rejects(sb.create("favs", "r1", { s: 1 }),
                       e => e.code === 502);
  fx = qfetch();
  fx.push(okJson([{ id: "r1", user_id: "u-1" },
                  { id: "r2", user_id: "u-1" }]));
  sb = mkSb({ fetcher: fx.f, getSession: sessOk() });
  await assert.rejects(sb.create("favs", "r1", { s: 1 }),
                       e => e.code === 502);
});

test("supabase: JSON malformado propaga; HTTP conserva codigo sin cuerpo", async () => {
  const fxJ = qfetch();
  fxJ.push({ status: 200, json: async () => {
    throw new SyntaxError("Unexpected token");
  } });
  const sbJ = mkSb({ fetcher: fxJ.f, getSession: sessOk() });
  await assert.rejects(sbJ.list("favs"), e => e instanceof SyntaxError);

  for (const status of [401, 403, 409, 500]) {
    const fx = qfetch();
    fx.push(httpErr(status));
    const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
    await assert.rejects(sb.get("favs", "r1"), e =>
      e.code === status && !e.message.includes("tok-1")
        && !e.message.includes("cuerpo"));
  }
  const fxN = qfetch();
  const net = new TypeError("fetch failed");
  fxN.push({ throw: net });
  const sbN = mkSb({ fetcher: fxN.f, getSession: sessOk() });
  await assert.rejects(sbN.list("favs"), e => e === net);
  const fxN2 = qfetch();
  fxN2.push({ throw: net });
  const sbN2 = mkSb({ fetcher: fxN2.f, getSession: sessOk() });
  await assert.rejects(sbN2.get("favs", "r1"), e => e === net);
});

// ---- 8) snapshot de payload antes del primer await ----
test("snapshot: mutacion tardia no se cuela en el request", async () => {
  for (const op of ["create", "update"]) {
    let release;
    const gate = new Promise(r => release = r);
    const fx = recFetch(async (url, init) =>
      okJson([{ id: "r-1", user_id: "u-1", ...JSON.parse(init.body) }]));
    const sb = mkSb({ fetcher: fx.f, getSession: () =>
      gate.then(() => ({ accessToken: "tok-1", userId: "u-1" })) });
    const data = { sku: "original", nested: { value: "before" } };
    const p = op === "create"
      ? sb.create("favs", "r-1", data)
      : sb.update("favs", "r-1", data);
    // el caller muta TODO mientras la sesion sigue pendiente
    data.sku = "MUTADO";
    data.nested.value = "after";
    data.id = "hack";
    data.user_id = "u-2";
    release();
    const row = await p;
    const body = JSON.parse(fx.calls[0].init.body);
    if (op === "create") {
      // POST: identidad del caller + dueno capturado pisan toda clave
      // reservada que el caller hubiera intentado colar tras validar
      assert.equal(body.id, "r-1");
      assert.equal(body.user_id, "u-1");
      assert.equal(body.sku, "original");
      assert.equal(body.nested.value, "before");
      assert.deepEqual(row.data,
        { sku: "original", nested: { value: "before" } });
    } else {
      // PATCH: SOLO negocio - jamas id/user_id aunque el caller muto
      assert.deepEqual(body,
        { sku: "original", nested: { value: "before" } });
      assert.deepEqual(row.data,
        { sku: "original", nested: { value: "before" } });
    }
  }
});

test("snapshotData: circular y toJSON tramposo -> 400 sin IO", async () => {
  const fx = qfetch();
  let gs = 0;
  const sb = mkSb({ fetcher: fx.f, getSession: async () => {
    gs++; return { accessToken: "t", userId: "u-1" };
  } });
  const circ = {};
  circ.self = circ;
  const cases = [
    circ,                                            // circular
    { sku: "x", toJSON: () => ({ id: "h", sku: "x" }) },
    { sku: "x", toJSON: () => ({ user_id: "u-2" }) },
    { sku: "x", toJSON: () => ({ $id: "h" }) },
    { sku: "x", toJSON: () => "str" },               // no-objeto
    { sku: "x", toJSON: () => null },
    { sku: "x", toJSON: () => [1, 2] },
  ];
  for (const d of cases) {
    await assert.rejects(sb.create("favs", "r1", d),
                         e => e.code === 400);
    await assert.rejects(sb.update("favs", "r1", d),
                         e => e.code === 400);
  }
  assert.equal(fx.calls.length, 0);
  assert.equal(gs, 0, "rechazo antes de pedir sesion");
});

// ---- 9) normalizacion segura ----
test("__proto__ propio no muta el prototipo ni se pierde", async () => {
  const poison = JSON.parse(
    '{"id":"r1","user_id":"u-1","__proto__":{"polluted":1},"sku":"x"}');
  const fx = qfetch();
  fx.push(okJson([poison]));
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  const r = await sb.get("favs", "r1");
  assert.equal(Object.getPrototypeOf(r.data), Object.prototype);
  assert.ok(Object.prototype.hasOwnProperty.call(r.data, "__proto__"));
  assert.deepEqual(r.data.__proto__, { polluted: 1 });
  assert.equal({}.polluted, undefined, "sin contaminacion global");
  assert.equal(r.data.sku, "x");
});

// ---- 10) staleness ----
test("stale antes de operar: cero llamadas remotas", async () => {
  const dead = { isCurrent: () => false };
  const fx = qfetch();
  let gs = 0;
  const sb = mkSb({ fetcher: fx.f, getSession: async () => {
    gs++; return { accessToken: "t", userId: "u" };
  } });
  assert.equal(await sb.list("favs", dead), null);
  await assert.rejects(sb.get("favs", "r1", dead), isStale);
  await assert.rejects(sb.create("favs", "r1", {}, dead), isStale);
  await assert.rejects(sb.update("favs", "r1", {}, dead), isStale);
  await assert.rejects(sb.remove("favs", "r1", dead), isStale);
  assert.equal(fx.calls.length, 0);
  assert.equal(gs, 0, "ni siquiera se pide sesion estando obsoleto");
});

test("stale durante la sesion: ningun fetch", async () => {
  for (const op of ["list", "get", "create", "update", "remove"]) {
    let live = true;
    const fx = qfetch();
    const sb = mkSb({ fetcher: fx.f, getSession: async () => {
      live = false;                    // vuelo obsoleto en pleno await
      return { accessToken: "t", userId: "u-1" };
    } });
    const p = op === "list" ? sb.list("favs", { isCurrent: () => live })
      : op === "get" ? sb.get("favs", "r1", { isCurrent: () => live })
      : op === "create"
        ? sb.create("favs", "r1", {}, { isCurrent: () => live })
      : op === "update"
        ? sb.update("favs", "r1", {}, { isCurrent: () => live })
      : sb.remove("favs", "r1", { isCurrent: () => live });
    if (op === "list") assert.equal(await p, null);
    else await assert.rejects(p, isStale);
    assert.equal(fx.calls.length, 0, op + " sin fetch obsoleto");
  }
});

test("stale tras pagina 1: list devuelve null sin pedir la 2", async () => {
  let live = true;
  const fx = qfetch();
  fx.push(okJson(mkRows(500, "u-1")));
  const fxWrap = async (u, i) => {
    const r = await fx.f(u, i);
    live = false;
    return r;
  };
  const sb = mkSb({ fetcher: fxWrap, getSession: sessOk("u-1") });
  assert.equal(await sb.list("favs", { isCurrent: () => live }), null);
  assert.equal(fx.calls.length, 1, "no se pidio la siguiente pagina");
});

test("stale durante ops sueltas: centinela; remove no traga 404 obsoleto", async () => {
  let live;
  const o = () => ({ isCurrent: () => live });
  for (const [m, run] of [
    ["get", (b, p) => b.get("favs", "r1", p)],
    ["create", (b, p) => b.create("favs", "r1", { s: 1 }, p)],
    ["update", (b, p) => b.update("favs", "r1", { s: 1 }, p)],
    ["remove", (b, p) => b.remove("favs", "r1", p)],
  ]) {
    live = true;
    const fx = qfetch();
    const fxWrap = async (u, i) => {
      const r = await fx.f(u, i);
      live = false;
      return r;
    };
    fx.push(m === "remove" ? { status: 204 }
      : okJson([{ id: "r1", user_id: "u-1" }]));
    const sb = mkSb({ fetcher: fxWrap, getSession: sessOk("u-1") });
    await assert.rejects(run(sb, o()), isStale, m);
    assert.equal(fx.calls.length, 1, m);
  }
});

// ---- 11) disciplina de metodos + inercia del modulo ----
test("lecturas jamas emiten escritura; get ausente no crea nada", async () => {
  const fx = qfetch();
  fx.push(okJson([]));   // list: primera pagina vacia = EOF
  fx.push(okJson([]));   // get -> 404
  const sb = mkSb({ fetcher: fx.f, getSession: sessOk("u-1") });
  await sb.list("favs");
  await assert.rejects(sb.get("favs", "r1"), e => e.code === 404);
  assert.equal(fx.calls.length, 2);
  for (const c of fx.calls)
    assert.equal(c.init.method, "GET", "lectura solo GET");
});

// ---- 12) pushSubscribe: registro anonimo de suscripciones ----
const mkSub = (fetcher, url = "https://sup.example.com") =>
  PWCloudRows.pushSubscribe({ url, publishableKey: "pk-test",
                              fetcher });
const SUB = { id: "sub-abc123", endpoint: "https://push.example/x",
              keys: '{"p256dh":"k","auth":"a"}', ua: "node-test" };

test("pushSubscribe: POST anonimo a push_subs, 201 = exito", async () => {
  const fx = qfetch();
  fx.push({ status: 201 });
  const sub = mkSub(fx.f);
  await sub(SUB);
  assert.equal(fx.calls.length, 1);
  const { url, init } = fx.calls[0];
  const u = new URL(url);
  assert.equal(u.origin + u.pathname,
    "https://sup.example.com/rest/v1/push_subs");
  assert.equal(u.search, "", "sin filtros ni select");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.apikey, "pk-test");
  assert.equal(init.headers.Authorization, undefined,
    "JAMAS Authorization: el INSERT es anonimo por RLS");
  assert.equal(init.headers.Prefer, "return=minimal",
    "sin select: la politica niega SELECT a anon");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.credentials, "omit");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.deepEqual(JSON.parse(init.body), SUB,
    "la fila pasa intacta al body");
});

test("pushSubscribe: 409 = ya registrada, exito", async () => {
  const fx = qfetch();
  fx.push(httpErr(409));
  const sub = mkSub(fx.f);
  await assert.doesNotReject(sub(SUB));
  assert.equal(fx.calls.length, 1);
});

test("pushSubscribe: 500/403 propagan con codigo; red propaga", async () => {
  for (const status of [500, 403, 400]) {
    const fx = qfetch();
    fx.push(httpErr(status));
    await assert.rejects(mkSub(fx.f)(SUB), e => e.code === status);
  }
  const net = new TypeError("fetch failed");
  const fxN = qfetch();
  fxN.push({ throw: net });
  await assert.rejects(mkSub(fxN.f)(SUB), e => e === net);
});

test("pushSubscribe: fila invalida = 400 sin fetch", async () => {
  const fx = qfetch();
  const sub = mkSub(fx.f);
  for (const row of [null, [SUB], "x",
                     { ...SUB, id: "sub malo" },
                     { ...SUB, id: "" },
                     { ...SUB, endpoint: "" },
                     { ...SUB, endpoint: 5 },
                     { ...SUB, keys: 7 },
                     { ...SUB, ua: 3 }])
    await assert.rejects(sub(row), e => e.code === 400);
  assert.equal(fx.calls.length, 0);
});

// ---- 13) inercia del modulo ----
test("requerir el modulo no toca storage, fetch ni globals", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "..", "docs", "js", "cloud_rows.js"),
    "utf8");
  const hits = [];
  const sandbox = { module: { exports: {} }, URL };
  for (const g of ["fetch", "localStorage", "Appwrite",
                   "XMLHttpRequest", "indexedDB", "supabase"])
    Object.defineProperty(sandbox, g, {
      configurable: true,
      get() { hits.push(g); throw new Error("global tocado: " + g); },
    });
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);            // import: cero IO
  const M = sandbox.module.exports;
  assert.equal(hits.length, 0, "import no toca ningun global");
  assert.equal(typeof M.supabase, "function");
  assert.equal(typeof M.pushSubscribe, "function");
  // construir sin fetcher tampoco resuelve globals ni pide sesion
  const sb = M.supabase({ url: "https://h.com", publishableKey: "pk",
                          getSession: () => null });
  assert.equal(typeof sb.list, "function");
  const sub = M.pushSubscribe({ url: "https://h.com",
                              publishableKey: "pk" });
  assert.equal(typeof sub, "function");
  assert.equal(hits.length, 0, "construccion inerte");
});
