"use strict";
// startup.test.js — el arranque completo de la app (los 5 módulos en
// orden, como el loader de index.html) contra el template real.
// Regresión: el auto-click del tab corría ANTES de `let cf/OF_F/...` —
// render() leía cf en TDZ y moria toda app.js. Tambien: tab invalido
// interpolado en selector (SyntaxError), generated vacio (Invalid
// Date en SCUT) y CDN de echarts caido con ficha abierta.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeCtx, boot, DEMO_D, vm } = require("./harness.js");

const panesOn = doc =>
  doc.querySelectorAll(".pane.on").map(e => e.id.slice(5));
const TABS_ALL = ["inicio", "favs", "cambios", "ofertas", "stock",
                  "nuevos", "siman", "explorar"];
const run = (ctx, js) => vm.runInContext(js, ctx);
const tick = () => new Promise(r => setImmediate(r));

function startup(opts) {
  const ctx = makeCtx(opts);
  boot(ctx);
  return ctx;
}

test("arranque default: Inicio activo, app cableada hasta el final", () => {
  // reloj congelado al dia del dataset: con el reloj real la lectura
  // de DEMO_D ya vencio y el asistente no clasifica nada comprable
  const ctx = makeCtx({ stored: { "pw-favs": '["111"]' } });
  vm.runInContext("Date.now = () => "
    + Date.parse("2026-09-29T18:00:00Z"), ctx);
  boot(ctx);
  const doc = ctx.__doc;
  assert.deepEqual(panesOn(doc), ["inicio"]);
  const tab = doc.querySelector('.tab[data-t="inicio"]');
  assert.ok(tab.classSet.has("on"));
  assert.equal(tab.getAttribute("aria-selected"), "true");
  // el click del tab persiste la eleccion y llega hasta el final de
  // app.js (setInterval del chequeo de version corre una sola vez)
  assert.equal(ctx.localStorage.getItem("pw-tab"), "inicio");
  assert.equal(ctx.__intervals.n, 1);
  assert.equal(doc.getElementById("gen").textContent, "29 sep 2026");
  // render lleno el pane: el favorito vigente en buen precio cae en
  // la seccion 'comprar' del asistente
  assert.ok(doc.querySelector("#g-ini-buy .card"));
  // nada de red: ni fetch ni Supabase se tocaron
  assert.equal(ctx.__netCalls.length, 0);
});

test("tabs marcados como role=tab dentro de tablist", () => {
  const ctx = startup();
  const doc = ctx.__doc;
  assert.equal(doc.getElementById("tabs").getAttribute("role"), "tablist");
  for (const t of doc.querySelectorAll(".tab")) {
    assert.equal(t.tagName, "BUTTON");
    assert.equal(t.getAttribute("role"), "tab");
    assert.equal(t.getAttribute("aria-controls"), "pane-" + t.dataset.t);
  }
  for (const p of doc.querySelectorAll(".pane"))
    assert.equal(p.getAttribute("role"), "tabpanel");
});

test("roving tabindex y vínculo tab↔panel", () => {
  const ctx = startup();
  const doc = ctx.__doc;
  const tabs = doc.querySelectorAll(".tab");
  for (const t of tabs) {
    assert.equal(t.id, "tab-" + t.dataset.t);
    // aria-labelledby conecta el panel con el tab que lo abre
    const pane = doc.getElementById("pane-" + t.dataset.t);
    assert.equal(pane.getAttribute("aria-labelledby"), t.id);
    const active = t.dataset.t === "inicio";
    assert.equal(t.tabIndex, active ? 0 : -1, `tabIndex de ${t.id}`);
  }
  // mover el foco mueve el tabindex activo
  doc.querySelector('.tab[data-t="stock"]').click();
  const activos = tabs.filter(t => t.tabIndex === 0);
  assert.deepEqual(activos.map(t => t.dataset.t), ["stock"]);
});

test("cada tab guardado en localStorage abre su pane", () => {
  for (const id of TABS_ALL) {
    const ctx = startup({ stored: { "pw-tab": id } });
    assert.deepEqual(panesOn(ctx.__doc), [id],
      `pw-tab=${id} debio activar pane-${id}`);
  }
});

test("cada tab por URL (?tab=) abre su pane", () => {
  for (const id of TABS_ALL) {
    const ctx = startup({ search: "?tab=" + id });
    assert.deepEqual(panesOn(ctx.__doc), [id],
      `?tab=${id} debio activar pane-${id}`);
  }
});

test("?tab de URL gana sobre localStorage", () => {
  const ctx = startup({ stored: { "pw-tab": "stock" },
                        search: "?tab=nuevos" });
  assert.deepEqual(panesOn(ctx.__doc), ["nuevos"]);
  assert.equal(ctx.localStorage.getItem("pw-tab"), "nuevos");
});

test("tab invalido/malicioso cae a Inicio sin SyntaxError", () => {
  for (const bad of ['x"]', "foo[", "a.b", "*", '"]][data-t="',
                     "explorar,x"]) {
    const ctx = startup({ stored: { "pw-tab": bad } });
    assert.deepEqual(panesOn(ctx.__doc), ["inicio"],
      `pw-tab=${JSON.stringify(bad)} debio caer a inicio`);
  }
  const ctx = startup({ search: "?tab=" + encodeURIComponent('q"][') });
  assert.deepEqual(panesOn(ctx.__doc), ["inicio"]);
});

test("pantalla angosta: 'explorar' no existe y cae a inicio", () => {
  const ctx = startup({ mobile: true, stored: { "pw-tab": "explorar" } });
  assert.deepEqual(panesOn(ctx.__doc), ["inicio"]);
  // el tab tampoco esta en la barra, y el FAB rotula la seccion activa
  assert.ok(!ctx.__doc.querySelector('.tab[data-t="explorar"]'));
  assert.equal(ctx.__doc.getElementById("fab-label").textContent, "Inicio");
});

test("hora del build en GMT-6 junto a la fecha del dataset", () => {
  // D.built es UTC iso; El Salvador = UTC-6 fijo (sin DST)
  const ctx = startup({ data: { ...DEMO_D,
    built: "2026-09-29T12:05:00+00:00" } });
  assert.equal(ctx.__doc.getElementById("gen-time").textContent,
    " · 06:05");
  // built invalido o ausente: la hora queda vacia, la fecha sigue
  for (const bad of ["b-test", "", null]) {
    const c = startup({ data: { ...DEMO_D, built: bad } });
    assert.equal(c.__doc.getElementById("gen-time").textContent, "",
      `built=${JSON.stringify(bad)} no pinta hora`);
    assert.equal(c.__doc.getElementById("gen").textContent,
      "29 sep 2026");
  }
});

test("generated vacio: header 'sin datos' y el arranque no muere", () => {
  const D = { ...DEMO_D, generated: "" };
  const ctx = startup({ data: D, stored: { "pw-tab": "siman" } });
  const doc = ctx.__doc;
  assert.equal(doc.getElementById("gen").textContent, "sin datos");
  assert.deepEqual(panesOn(doc), ["siman"]);
  assert.equal(ctx.__intervals.n, 1);
});

test("sin echarts + deep link ?sku: ficha abre, graficas ocultas con aviso", () => {
  const ctx = startup({ search: "?sku=111" });
  const doc = ctx.__doc;
  assert.deepEqual(panesOn(doc), ["inicio"]);
  const dlg = doc.getElementById("dlg");
  assert.equal(dlg.open, true, "el deep link debio abrir la ficha");
  assert.equal(doc.getElementById("dtitle").textContent, "Prod Uno");
  // contenedores de grafica ocultos + aviso visible; tabla completa
  assert.equal(doc.getElementById("chart").style.display, "none");
  assert.equal(doc.getElementById("dcal-wrap").style.display, "none");
  assert.equal(doc.getElementById("dcal-wrap").open, false);
  assert.equal(doc.getElementById("dnograph").style.display, "");
  assert.match(doc.getElementById("dnograph").textContent,
    /gráficas no cargadas/);
  assert.ok(doc.getElementById("dtable").innerHTML.includes("2026-09-29"));
  assert.equal(ctx.__netCalls.length, 0);
});

test("con echarts el deep link inicializa la grafica de la ficha", () => {
  const ctx = makeCtx({ search: "?sku=111", echarts: true });
  boot(ctx);
  const doc = ctx.__doc;
  assert.ok(ctx.echarts.inits >= 1, "echarts.init debio correr");
  assert.equal(doc.getElementById("chart").style.display, "block");
  assert.equal(doc.getElementById("dnograph").style.display, "none");
  assert.equal(doc.getElementById("dcal-wrap").style.display, "block");
  assert.equal(doc.getElementById("dcal-wrap").open, false);
});

test("calendario colapsable: no instancia cerrado; al abrir pinta con leyenda real", () => {
  const data = JSON.parse(JSON.stringify(DEMO_D));
  data.series["111"][1][2] = 0;
  const inits = [], options = [], resizes = [];
  const ech = {
    init(el) {
      inits.push(el.id);
      return {
        setOption(opt) { options.push([el.id, opt]); },
        resize() { resizes.push(el.id); },
        on() {}, off() {},
      };
    },
  };
  const ctx = makeCtx({ data, echarts: ech });
  boot(ctx);
  const doc = ctx.__doc;
  run(ctx, 'openProd("111")');
  const wrap = doc.getElementById("dcal-wrap");
  assert.equal(wrap.style.display, "block");
  assert.equal(wrap.open, false);
  assert.deepEqual(inits, ["chart"]);
  wrap.open = true;
  wrap._fire("toggle");
  assert.deepEqual(inits, ["chart", "dcal"]);
  assert.ok(resizes.includes("dcal"));
  const cal = options.find(([id]) => id === "dcal")[1];
  const rows = cal.series[0].data;
  assert.equal(rows[0].itemStyle.color, "#263147",
    "lectura sin oferta queda gris, no verde");
  assert.equal(rows[1].itemStyle.color, "#f8717140",
    "agotado manda aunque haya ahorro declarado");
  assert.equal(rows[2].itemStyle, undefined,
    "ahorro positivo usa la escala verde del visualMap");
});

test("teclado: ArrowRight/Home/End mueven foco Y activan", () => {
  const ctx = startup();
  const doc = ctx.__doc;
  const tabsEl = doc.getElementById("tabs");
  const tabs = doc.querySelectorAll(".tab");
  const fire = (key, i) => tabsEl._fire("keydown",
    { key, target: tabs[i], preventDefault() {} });
  fire("ArrowRight", 0);
  assert.deepEqual(panesOn(doc), ["favs"]);
  assert.equal(doc.activeElement, tabs[1]);
  fire("End", 1);
  assert.equal(doc.activeElement, tabs[tabs.length - 1]);
  fire("Home", tabs.length - 1);
  assert.deepEqual(panesOn(doc), ["inicio"]);
  assert.equal(doc.activeElement, tabs[0]);
  fire("ArrowLeft", 0);   // wrap-around al ultimo
  assert.equal(doc.activeElement, tabs[tabs.length - 1]);
});

test("controllerchange re-verifica version: solo un build mas nuevo avisa", async () => {
  const listeners = {};
  const ctx = makeCtx({ data: { ...DEMO_D,
    built: "2026-11-01T00:00:00Z" } });
  ctx.navigator.serviceWorker = {
    register: () => Promise.resolve({}),
    addEventListener: (t, f) => { (listeners[t] ||= []).push(f); },
    ready: Promise.resolve({}),
  };
  let version = { built: "2026-11-01T00:00:00Z" };
  ctx.fetch = u => {
    ctx.__netCalls.push(String(u));
    if (String(u).startsWith("version.json"))
      return Promise.resolve({ ok: true,
        json: () => Promise.resolve(version) });
    return Promise.reject(new Error("sin red en tests"));
  };
  boot(ctx);
  const upd = doc => doc.getElementById("upd");
  assert.equal(listeners.controllerchange.length, 1,
    "el SW nuevo dispara el chequeo, no una recarga");
  assert.equal(upd(ctx.__doc).style.display, "none");
  // misma version: el primer controller NO muestra el boton
  listeners.controllerchange[0]();
  await tick();
  assert.equal(upd(ctx.__doc).style.display, "none",
    "build vigente: sin boton");
  // build mas nuevo: ahi si ofrece recargar (manual, nunca auto)
  version = { built: "2026-12-01T00:00:00Z" };
  listeners.controllerchange[0]();
  await tick();
  assert.equal(upd(ctx.__doc).style.display, "block");
  // build VIEJO (rollback) tampoco avisa: estrictamente mas nuevo
  version = { built: "2026-10-01T00:00:00Z" };
  upd(ctx.__doc).style.display = "none";
  listeners.controllerchange[0]();
  await tick();
  assert.equal(upd(ctx.__doc).style.display, "none");
});

test("echarts perezoso: nada al arrancar; la ficha lo pide y repinta", async () => {
  const ctx = makeCtx();
  const doc = ctx.__doc;
  // el meta del head real no lo parsea el harness — se siembra igual
  const meta = doc.createElement("meta");
  meta.setAttribute("name", "pw-charts");
  meta.setAttribute("content", "vendor/echarts.min.js?v=t1");
  doc.head.appendChild(meta);
  boot(ctx);
  // al arrancar ni se pide ni se inyecta el vendor
  assert.equal(doc.head.querySelectorAll("script").length, 0,
    "sin script de echarts en el boot");
  assert.equal(ctx.__netCalls.length, 0);
  // abrir una ficha dispara la descarga perezosa
  run(ctx, 'openProd("111")');
  const scripts = doc.head.querySelectorAll("script");
  assert.equal(scripts.length, 1, "un solo <script> inyectado");
  assert.match(scripts[0].src, /echarts\.min\.js\?v=t1/);
  // mientras carga, la ficha conserva el fallback completo
  assert.equal(doc.getElementById("chart").style.display, "none");
  assert.equal(doc.getElementById("dnograph").style.display, "");
  // una reapertura antes de que cargue comparte el mismo pending y
  // DEJA OBSOLETA la apertura anterior (owner vencido)
  run(ctx, 'document.getElementById("dlg").close(); openProd("111")');
  assert.equal(doc.head.querySelectorAll("script").length, 1,
    "single-flight: la reapertura no duplica el <script>");
  // llega el vendor: repinta SOLO la apertura viva
  vm.runInContext(
    "setOpt = 0; echarts = { init(){ return { setOption(){ setOpt++ },"
    + " resize(){}, on(){}, off(){} }; } }", ctx);
  scripts[0].onload();
  await tick();
  assert.equal(doc.getElementById("chart").style.display, "block");
  assert.equal(doc.getElementById("dnograph").style.display, "none");
  // la apertura vieja NO repinto: 1 setOption = chart de la ficha
  // vigente; el calendario colapsado queda pendiente de abrirse
  assert.equal(run(ctx, "setOpt"), 1);
  const calWrap = doc.getElementById("dcal-wrap");
  assert.equal(calWrap.open, false);
  calWrap.open = true;
  calWrap._fire("toggle");
  assert.equal(run(ctx, "setOpt"), 2,
    "abrir el details pinta el calendario una sola vez");
});

test("los módulos evalúan completos: funciones clave quedan definidas", () => {
  const ctx = startup();
  for (const f of ["openProd", "render", "syncAll", "verdict",
                   "paintBar", "loadExplorer"])
    assert.equal(vm.runInContext(`typeof ${f}`, ctx), "function",
      `${f} debio quedar definida tras el eval completo`);
});
