"use strict";
// sb_auth.test.js - PWSbAuth.gotrue: cliente GoTrue REST. Modulo
// aislado como cloud_rows.js: fetch y storage inyectados, jamas red
// real ni tokens reales. Cubre signIn, signUp, refresh (rotacion +
// single-flight + adopcion de sesion de otra pestana), getSession
// con skew <60s, signOut y restore.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const PWSbAuth = require("../../docs/js/sb_auth.js");

// ---- fakes ----
const recFetch = handler => {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { f, calls };
};
const okJson = (status, body) => ({ status, json: async () => body });
const httpErr = status => ({ status, json: async () => {
  throw new Error("el cuerpo de error nunca debe leerse");
} });
// storage in-memory con la interfaz localStorage
const memStore = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { _mem: m,
           getItem: k => (m.has(k) ? m.get(k) : null),
           setItem: (k, v) => { m.set(k, String(v)); },
           removeItem: k => { m.delete(k); } };
};
const SESSION_KEY = "pw-sb-session";
const SESS = (at = "at-1", rt = "rt-1", exp = 9999999999) =>
  ({ access_token: at, refresh_token: rt, expires_at: exp,
     user: { id: "u-1", email: "a@b.sv" } });
const stored = s => ({ [SESSION_KEY]: JSON.stringify(s) });
const mkAuth = ({ fetcher, storage, url = "https://sup.example.com",
                  publishableKey = "pk-test" } = {}) =>
  PWSbAuth.gotrue({ url, publishableKey, fetcher, storage });
// respuesta GoTrue de token (signIn/refresh/signup con autoconfirm)
const tokRes = (at, rt, exp = 9999999999) =>
  okJson(200, { access_token: at, refresh_token: rt,
                expires_at: exp, user: { id: "u-1", email: "a@b.sv" } });

// ---- construccion ----
test("construccion inerte: sin fetch ni storage IO", () => {
  assert.ok(Object.isFrozen(PWSbAuth));
  let n = 0;
  mkAuth({ fetcher: () => { n++; return Promise.resolve(null); },
           storage: memStore() });
  assert.equal(n, 0);
});

test("config invalida rechazada en construccion", () => {
  for (const cfg of [
    {}, { url: "no-es-url" }, { url: "ftp://h" },
    { url: "http://evil.com" },
    { url: "https://u:p@h.com" },
    { url: "https://h.com/path" },
    { url: "https://h.com/?x=1" },
    { url: "https://h.com/#f" },
    { url: "https://h.com", publishableKey: "" },
    { url: "https://h.com", publishableKey: "sb_secret_x" },
    { url: "https://h.com", publishableKey: "pk", fetcher: 5 },
    { url: "https://h.com", publishableKey: "pk", storage: {} },
    { url: "https://h.com", publishableKey: "pk",
      storage: { getItem() {}, setItem() {} } },
  ])
    assert.throws(() => PWSbAuth.gotrue(cfg), e => e.code === 400);
});

// ---- signIn ----
test("signIn ok: persiste sesion y devuelve forma publica", async () => {
  const { f, calls } = recFetch(() => tokRes("at-A", "rt-A"));
  const storage = memStore();
  const auth = mkAuth({ fetcher: f, storage });
  const s = await auth.signIn("a@b.sv", "pw");
  assert.deepEqual(s, { accessToken: "at-A", userId: "u-1",
                        email: "a@b.sv" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url,
    "https://sup.example.com/auth/v1/token?grant_type=password");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.apikey, "pk-test");
  assert.equal(calls[0].init.credentials, "omit");
  assert.deepEqual(JSON.parse(calls[0].init.body),
    { email: "a@b.sv", password: "pw" });
  // la sesion quedo guardada en GoTrue shape
  const saved = JSON.parse(storage._mem.get(SESSION_KEY));
  assert.equal(saved.access_token, "at-A");
  assert.equal(saved.refresh_token, "rt-A");
  assert.equal(saved.user.id, "u-1");
});

test("signIn 400/401: .code numerico, nada se persiste", async () => {
  for (const status of [400, 401, 422]) {
    const { f, calls } = recFetch(() => httpErr(status));
    const storage = memStore();
    const auth = mkAuth({ fetcher: f, storage });
    const e = await auth.signIn("a@b.sv", "mal").then(
      () => { throw new Error("no lanzo"); }, x => x);
    assert.equal(e.code, status, `status ${status} viaja en .code`);
    assert.equal(storage._mem.has(SESSION_KEY), false);
    // el mensaje jamas lleva cuerpo de error ni credenciales
    assert.equal(e.message.includes("mal"), false);
    assert.equal(calls.length, 1);
  }
});

test("signIn: respuesta sin sesion completa es 502", async () => {
  const { f } = recFetch(() => okJson(200, { access_token: "at" }));
  const auth = mkAuth({ fetcher: f, storage: memStore() });
  const e = await auth.signIn("a@b.sv", "pw").then(
    () => { throw new Error("no lanzo"); }, x => x);
  assert.equal(e.code, 502);
});

// ---- signUp ----
test("signUp con confirmacion de correo: {confirmEmail:true}", async () => {
  const { f } = recFetch(() => okJson(200, { id: "u-9" }));
  const storage = memStore();
  const auth = mkAuth({ fetcher: f, storage });
  const r = await auth.signUp("n@b.sv", "pw");
  assert.deepEqual(r, { confirmEmail: true });
  assert.equal(storage._mem.has(SESSION_KEY), false,
    "sin sesion que persistir aun");
});

test("signUp con autoconfirm: sesion persistida", async () => {
  const { f } = recFetch(() => tokRes("at-S", "rt-S"));
  const storage = memStore();
  const auth = mkAuth({ fetcher: f, storage });
  const r = await auth.signUp("n@b.sv", "pw");
  assert.deepEqual(r.session, { accessToken: "at-S", userId: "u-1",
                              email: "a@b.sv" });
  assert.equal(storage._mem.has(SESSION_KEY), true);
});

// ---- refresh / getSession ----
test("getSession sin sesion -> null, cero IO", async () => {
  const { f, calls } = recFetch(() => { throw new Error("no"); });
  const auth = mkAuth({ fetcher: f, storage: memStore() });
  assert.equal(await auth.getSession(), null);
  assert.equal(calls.length, 0);
});

test("getSession con sesion vigente: no refresca", async () => {
  const { f, calls } = recFetch(() => { throw new Error("no"); });
  const auth = mkAuth({ fetcher: f,
                        storage: memStore(stored(SESS())) });
  const s = await auth.getSession();
  assert.deepEqual(s, { accessToken: "at-1", userId: "u-1",
                        email: "a@b.sv" });
  assert.equal(calls.length, 0);
});

test("getSession expirando en <60s: refresh rota y persiste primero",
     async () => {
  const soon = Math.floor(Date.now() / 1000) + 30;   // dentro del skew
  const { f, calls } = recFetch(() => tokRes("at-2", "rt-2"));
  const storage = memStore(stored(SESS("at-1", "rt-1", soon)));
  const auth = mkAuth({ fetcher: f, storage });
  const s = await auth.getSession();
  assert.deepEqual(s, { accessToken: "at-2", userId: "u-1",
                        email: "a@b.sv" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url,
    "https://sup.example.com/auth/v1/token?grant_type=refresh_token");
  assert.deepEqual(JSON.parse(calls[0].init.body),
    { refresh_token: "rt-1" });
  // rotacion persistida: el token nuevo ya esta en storage
  const saved = JSON.parse(storage._mem.get(SESSION_KEY));
  assert.equal(saved.refresh_token, "rt-2");
});

test("refresh single-flight: dos getSession = un solo request",
     async () => {
  const soon = Math.floor(Date.now() / 1000) + 30;
  const { f, calls } = recFetch(async () => tokRes("at-2", "rt-2"));
  const auth = mkAuth({ fetcher: f,
                        storage: memStore(stored(SESS("at-1", "rt-1",
                                                      soon))) });
  const [a, b] = await Promise.all([auth.getSession(),
                                    auth.getSession()]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 1, "una sola rotacion compartida");
});

test("refresh 401 con token ya rotado por otra pestana: se adopta",
     async () => {
  const soon = Math.floor(Date.now() / 1000) + 30;
  // storage arranca con rt-1 pero cuando el request cae ya hay rt-9
  // (otra pestana roto primero y persistio)
  const storage = memStore(stored(SESS("at-1", "rt-1", soon)));
  const { f } = recFetch(() => {
    storage.setItem(SESSION_KEY,
                    JSON.stringify(SESS("at-9", "rt-9", 9999999999)));
    return httpErr(401);
  });
  const auth = mkAuth({ fetcher: f, storage });
  const s = await auth.getSession();
  assert.deepEqual(s, { accessToken: "at-9", userId: "u-1",
                        email: "a@b.sv" },
    "la sesion de la otra pestana se adopta, no se pierde");
  assert.equal(storage._mem.has(SESSION_KEY), true);
});

test("refresh 401 sin otra rotacion: sesion muerta, se borra",
     async () => {
  const soon = Math.floor(Date.now() / 1000) + 30;
  const storage = memStore(stored(SESS("at-1", "rt-1", soon)));
  const { f } = recFetch(() => httpErr(401));
  const auth = mkAuth({ fetcher: f, storage });
  const e = await auth.getSession().then(
    () => { throw new Error("no lanzo"); }, x => x);
  assert.equal(e.code, 401);
  assert.equal(storage._mem.has(SESSION_KEY), false,
    "la sesion muerta no se conserva");
});

test("refresh 5xx: propaga sin borrar la sesion", async () => {
  const soon = Math.floor(Date.now() / 1000) + 30;
  const storage = memStore(stored(SESS("at-1", "rt-1", soon)));
  const { f } = recFetch(() => httpErr(500));
  const auth = mkAuth({ fetcher: f, storage });
  const e = await auth.getSession().then(
    () => { throw new Error("no lanzo"); }, x => x);
  assert.equal(e.code, 500);
  assert.equal(storage._mem.has(SESSION_KEY), true,
    "un error transitorio no mata la sesion guardada");
});

// ---- signOut ----
test("signOut 2xx: borra la sesion local", async () => {
  const { f, calls } = recFetch(() => ({ status: 204,
                                        json: async () => null }));
  const storage = memStore(stored(SESS()));
  const auth = mkAuth({ fetcher: f, storage });
  await auth.signOut();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url,
    "https://sup.example.com/auth/v1/logout");
  assert.equal(calls[0].init.headers.Authorization, "Bearer at-1");
  assert.equal(storage._mem.has(SESSION_KEY), false);
});

test("signOut sin sesion: no pega a la red", async () => {
  const { f, calls } = recFetch(() => { throw new Error("no"); });
  const auth = mkAuth({ fetcher: f, storage: memStore() });
  await auth.signOut();
  assert.equal(calls.length, 0);
});

test("signOut 401/403: la sesion ya murio alla -> borrar local",
     async () => {
  for (const status of [401, 403]) {
    const { f } = recFetch(() => httpErr(status));
    const storage = memStore(stored(SESS()));
    const auth = mkAuth({ fetcher: f, storage });
    await auth.signOut();
    assert.equal(storage._mem.has(SESSION_KEY), false);
  }
});

test("signOut 500/red: propaga y conserva la sesion", async () => {
  const storage = memStore(stored(SESS()));
  const { f } = recFetch(() => httpErr(500));
  const auth = mkAuth({ fetcher: f, storage });
  const e = await auth.signOut().then(
    () => { throw new Error("no lanzo"); }, x => x);
  assert.equal(e.code, 500);
  assert.equal(storage._mem.has(SESSION_KEY), true);
});

// ---- restore ----
test("restore sin sesion -> null", async () => {
  const { f, calls } = recFetch(() => { throw new Error("no"); });
  const auth = mkAuth({ fetcher: f, storage: memStore() });
  assert.equal(await auth.restore(), null);
  assert.equal(calls.length, 0);
});

test("restore con sesion vigente devuelve la forma publica", async () => {
  const auth = mkAuth({ fetcher: recFetch(() => { throw 0; }).f,
                        storage: memStore(stored(SESS())) });
  const s = await auth.restore();
  assert.deepEqual(s, { accessToken: "at-1", userId: "u-1",
                        email: "a@b.sv" });
});

test("sesion persistida corrupta -> null (no tira)", async () => {
  for (const raw of ["no-json", '{"access_token":1}',
                     '{"access_token":"a","refresh_token":"r"}']) {
    const auth = mkAuth({ fetcher: () => { throw 0; },
                          storage: memStore({ [SESSION_KEY]: raw }) });
    assert.equal(await auth.restore(), null, `raw=${raw}`);
  }
});
