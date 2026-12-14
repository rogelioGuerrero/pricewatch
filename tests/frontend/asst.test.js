"use strict";
// asst.test.js — el asistente personal de compras del pane Inicio:
// clasifica lo que sigues (★, objetivo o compras) en comprar/esperar
// segun veredicto, cadencia de reposicion y ofertas previsibles.
// Reloj congelado por contexto via Date.now ANTES de boot — la
// frescura y las cadencias se miden contra el reloj SV. Cada test
// verifica el veredicto con verdict() antes de asertar la seccion:
// la clasificacion cuelga del rank, no del fixture que lo inspira.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeCtx, boot, vm } = require("./harness.js");

const run = (ctx, js) => vm.runInContext(js, ctx);
const FREEZE = Date.parse("2026-11-12T14:00:00Z");   // 08:00 SV del 12
const OBS = "2026-11-12", OLD = "2026-11-04";

// fija el reloj ANTES de boot: freshness/state evaluan buyable,
// veredictos y cadencias con el Date.now del contexto
const startup = (opts = {}, now = FREEZE) => {
  const ctx = makeCtx(opts);
  vm.runInContext("Date.now = () => " + now, ctx);
  boot(ctx);
  return ctx;
};

// fixture multi-sku coherente: cada producto con su serie y su agg
// propios, observado en la fecha del sweep — un sku nunca hereda
// historia ni stats de otro
const fx = (skus, { gen = OBS, obs = OBS } = {}) => {
  const D = {
    schema_version: 3,
    generated: gen, built: "b-fx", n_products: Object.keys(skus).length,
    quality: { sources: { pricesmart: { observed_at: gen } } },
    products: {}, series: {}, agg: {},
    events: [], ofertas: [], clubs: {}, clubh: {},
    siman: { items: [], events: [], watches: [] },
    mis: [], demo: false,
  };
  for (const [sku, o] of Object.entries(skus)) {
    D.products[sku] = { title: o.title || "Prod " + sku, brand: "M",
                        category: "C", slug: "p" + sku, observed_at: obs };
    D.series[sku] = o.series;
    D.agg[sku] = o.agg;
  }
  return D;
};

// 5 lecturas validas en 21d de span cerrando en obs: histOK sin
// discusion. Precio plano — chg 0, el veredicto lo decide el agg
const flat = (p, obs = OBS) => [
  ["2026-10-22", p, 1, 0], ["2026-10-29", p, 1, 0],
  ["2026-11-02", p, 1, 0], ["2026-11-08", p, 1, 0],
  [obs, p, 1, 0]];
// misma historia pero el precio cae a `p` en la ultima lectura —
// base de los rangos "barato" (bajo lo habitual / buen momento)
const drop = (p, saving = 0, obs = OBS) => [
  ["2026-10-22", 2000, 1, 0], ["2026-10-29", 2000, 1, 0],
  ["2026-11-02", 2000, 1, 0], ["2026-11-08", 2000, 1, 0],
  [obs, p, 1, saving]];

// rank 5 "precio normal": serie plana, mediana igual al precio,
// nunca se movio — ningun camino de verdict() dispara antes
const normal = sku => ({ series: flat(1000),
  agg: { min: 1000, max: 1000, med: 1000, vs_med: 0, pct_min: 0,
         n_ch: 0, d_out: 0, n_out: 0, score: 0 } });

// cadencia de reposicion: compras el 17 ago, 16 sep y 16 oct — dos
// huecos de 30d, la ultima hace 27d del reloj congelado (12 nov).
// paid $8 < $10 del catalogo: jamas cae en "resurtir" por precio
const COMPRAS3 = JSON.stringify([
  { sku: "111", paid: 8, date: "2026-08-17", rid: "r1" },
  { sku: "111", paid: 8, date: "2026-09-16", rid: "r2" },
  { sku: "111", paid: 8, date: "2026-10-16", rid: "r3" }]);

// cifra del tablero por etiqueta — null si el kpi no existe
const kpi = (ctx, label) => {
  const k = ctx.__doc.querySelectorAll("#ini-board .kpi")
    .find(el => el.textContent.includes(label));
  return k ? k.querySelector("b").textContent : null;
};
const buyHtml = ctx => ctx.__doc.getElementById("g-ini-buy").innerHTML;
const waitHtml = ctx => ctx.__doc.getElementById("g-ini-wait").innerHTML;
const buyCards = ctx =>
  ctx.__doc.querySelectorAll("#g-ini-buy .card").length;

test("asst: favorito rank<=3 comprable cae en comprar y cuenta en el tablero", () => {
  // oferta real en su minimo: ahorro con letrero + pct_min 0 => rank 0
  const data = fx({ "111": { series: drop(1500, 3),
    agg: { min: 1500, max: 2000, med: 2000, vs_med: -25, pct_min: 0,
           n_ch: 1, last_ch: OBS, d_out: 0, n_out: 0,
           at_min: true, score: 0.5 } } });
  const ctx = startup({ data, stored: { "pw-favs": '["111"]' } });
  const v = run(ctx, 'verdict("111")');
  assert.ok(v.rank <= 3, `rank <= 3 esperado, salio ${v.rank} (${v.label})`);
  assert.equal(buyCards(ctx), 1, "una card en comprar");
  assert.ok(buyHtml(ctx).includes("Prod 111"), buyHtml(ctx));
  assert.equal(kpi(ctx, "para comprar"), "1");
  assert.equal(kpi(ctx, "para esperar"), "0");
  // sin compras registradas no hay nada por resurtir
  assert.equal(kpi(ctx, "por resurtir"), "0");
});

test("asst: favorito rank 6 o 7 cae en esperar, nunca en comprar", () => {
  const data = fx({
    // arriba de lo habitual: precio plano pero +20% vs la mediana
    // con historia suficiente => rank 7
    "111": { series: flat(1200),
      agg: { min: 1000, max: 1200, med: 1000, vs_med: 20, pct_min: 20,
             n_ch: 1, last_ch: "2026-10-22", d_out: 0, n_out: 0, score: 0 } },
    // subio recientemente: ultimo movimiento +20% => rank 6
    "222": { series: [["2026-10-22", 1000, 1, 0], ["2026-10-29", 1000, 1, 0],
                      ["2026-11-02", 1000, 1, 0], ["2026-11-08", 1000, 1, 0],
                      [OBS, 1200, 1, 0]],
      agg: { min: 1000, max: 1200, med: 1100, vs_med: 9, pct_min: 20,
             n_ch: 1, last_ch: OBS, d_out: 0, n_out: 0, score: 0 } },
  });
  const ctx = startup({ data, stored: { "pw-favs": '["111","222"]' } });
  assert.equal(run(ctx, 'verdict("111")').rank, 7, "111 arriba de lo habitual");
  assert.equal(run(ctx, 'verdict("222")').rank, 6, "222 subio recientemente");
  const wh = waitHtml(ctx);
  assert.ok(wh.includes("Prod 111") && wh.includes("Prod 222"), wh);
  assert.ok(!buyHtml(ctx).includes("Prod 111")
    && !buyHtml(ctx).includes("Prod 222"), "nada de esto en comprar");
  assert.equal(kpi(ctx, "para esperar"), "2");
  assert.equal(kpi(ctx, "para comprar"), "0");
  // la seccion esperar esta visible y ordenada por rank ascendente:
  // el que subio (6) antes que el inflado sobre su habitual (7)
  assert.equal(ctx.__doc.getElementById("sec-esperar").style.display, "");
  assert.ok(wh.indexOf("Prod 222") < wh.indexOf("Prod 111"),
    "rank 6 antes que rank 7: " + wh);
});

test("asst: rank 5 precio normal sin cadencia no sale en ninguna seccion", () => {
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-favs": '["111"]' } });
  const v = run(ctx, 'verdict("111")');
  assert.equal(v.rank, 5, `rank 5 esperado, salio ${v.rank} (${v.label})`);
  assert.equal(buyCards(ctx), 0, "comprar sin cards");
  assert.ok(!buyHtml(ctx).includes("data-sku"), "ninguna card en comprar");
  // esperar no tiene nada que mostrar: la seccion entera se oculta
  assert.equal(ctx.__doc.getElementById("sec-esperar").style.display, "none");
  assert.equal(ctx.__doc.getElementById("g-ini-wait").style.display, "none");
  // el tablero existe (hay 1 seguido) pero con ceros
  assert.equal(kpi(ctx, "para comprar"), "0");
  assert.equal(kpi(ctx, "para esperar"), "0");
});

test("asst: objetivo cruzado con rank 5 entra a comprar con la razon 🎯", () => {
  // rank 5 jamas entra por precio — pero el precio ya cruzo el
  // objetivo del usuario y eso si es razon de compra
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-targets": '{"111":1500}' } });
  assert.equal(run(ctx, 'verdict("111")').rank, 5);
  assert.equal(buyCards(ctx), 1, "el objetivo cruzado basta para comprar");
  assert.ok(buyHtml(ctx).includes("🎯 cruzó tu objetivo de $15.00"),
    "la card confiesa la razon: " + buyHtml(ctx));
  assert.equal(kpi(ctx, "para comprar"), "1");
});

test("asst: favorito vencido no aparece ni en comprar ni en esperar", () => {
  // gen/obs del 4 con reloj del 12: la lectura vencio hace dias —
  // ni siquiera con compra registrada el asistente opina de ella
  const data = fx({ "111": { series: [["2026-11-02", 1000, 1, 0],
                                      ["2026-11-03", 1000, 1, 0],
                                      ["2026-11-04", 1000, 1, 0]],
    agg: { min: 1000, max: 1000, med: 1000, vs_med: 0, pct_min: 0,
           n_ch: 0, d_out: 0, n_out: 0, score: 0 } } },
    { gen: OLD, obs: OLD });
  const ctx = startup({ data, stored: {
    "pw-favs": '["111"]',
    "pw-compras": '[{"sku":"111","paid":8,"date":"2026-10-16","rid":"r1"}]',
  } });
  assert.equal(run(ctx, 'PWData.buyable("111")'), false, "vencido no comprable");
  assert.ok(!buyHtml(ctx).includes("Prod 111"), "fuera de comprar");
  assert.ok(!waitHtml(ctx).includes("Prod 111"), "fuera de esperar");
  assert.equal(buyCards(ctx), 0);
  assert.equal(ctx.__doc.getElementById("sec-esperar").style.display, "none");
});

test("asst: cadencia vencida con rank 5 compra — 'lo compras cada ~'", () => {
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-compras": COMPRAS3 } });
  // la cadencia misma: dos huecos de 30d, 27d desde la ultima compra
  assert.equal(run(ctx, 'repone("111").every'), 30);
  assert.equal(run(ctx, 'repone("111").since'), 27);
  assert.equal(run(ctx, 'repone("111").due'), true, "27d >= 85% de 30d");
  assert.equal(run(ctx, 'verdict("111")').rank, 5);
  // sin ofertas previsibles en el agg: le toca y no hay nada que esperar
  assert.equal(run(ctx, 'ofertaPronto("111")'), false);
  assert.equal(buyCards(ctx), 1, "a comprar aunque el precio sea normal");
  assert.ok(buyHtml(ctx).includes("lo compras cada ~30d"), buyHtml(ctx));
  assert.ok(buyHtml(ctx).includes("hace 27d"), buyHtml(ctx));
  assert.equal(kpi(ctx, "por resurtir"), "1");
});

test("asst: cadencia vencida pero oferta previsible espera — no compra", () => {
  // mismo ritmo de reposicion, pero las ofertas vienen cada ~28d y la
  // ultima fue hace 24d: faltan 4 — dentro de la ventana de +-7d
  const sku = { series: flat(1000),
    agg: { min: 1000, max: 1000, med: 1000, vs_med: 0, pct_min: 0,
           n_ch: 0, d_out: 0, n_out: 0, score: 0,
           of_every: 28, n_of: 3, of_last: 24 } };
  const ctx = startup({ data: fx({ "111": sku }),
                        stored: { "pw-compras": COMPRAS3 } });
  assert.equal(run(ctx, 'ofertaPronto("111")'), true, "falta 4d, dentro de ventana");
  assert.equal(run(ctx, 'verdict("111")').rank, 5);
  assert.ok(waitHtml(ctx).includes("Prod 111"), "a esperar la oferta");
  assert.ok(!buyHtml(ctx).includes("Prod 111"), "NO en comprar");
  assert.ok(waitHtml(ctx).includes("↺ te toca reponerlo (cada ~30d)"),
    "la razon de la espera: " + waitHtml(ctx));
  // sigue contando por resurtir — el kpi reparte entre comprar y esperar
  assert.equal(kpi(ctx, "por resurtir"), "1");
  assert.equal(kpi(ctx, "para esperar"), "1");
});

test("asst: dos compras solas no hacen cadencia — rank 5 fuera de comprar", () => {
  const dos = JSON.stringify([
    { sku: "111", paid: 8, date: "2026-09-16", rid: "r2" },
    { sku: "111", paid: 8, date: "2026-10-16", rid: "r3" }]);
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-compras": dos } });
  assert.equal(run(ctx, 'repone("111")'), null,
    "un solo intervalo no es ritmo");
  assert.equal(run(ctx, 'verdict("111")').rank, 5);
  assert.equal(buyCards(ctx), 0);
  assert.ok(!buyHtml(ctx).includes("Prod 111"));
  assert.equal(kpi(ctx, "por resurtir"), "0");
});

test("asst: ahorro potencial usa la mediana confiable ($5.00)", () => {
  // mediana $20 con historia suficiente y sin ancla, hoy a $15 bajo
  // lo habitual => comprar con $5.00 de ahorro de referencia por unidad
  const data = fx({ "111": { series: drop(1500),
    agg: { min: 1500, max: 2000, med: 2000, vs_med: -25, pct_min: 0,
           n_ch: 1, last_ch: OBS, d_out: 0, n_out: 0, score: 0.3 } } });
  const ctx = startup({ data, stored: { "pw-favs": '["111"]' } });
  assert.equal(run(ctx, 'verdict("111")').rank, 3, "bajo lo habitual");
  assert.equal(run(ctx, "asstBoard().saveSum"), 500, "2000-1500 por unidad");
  assert.equal(run(ctx, "asstBoard().saveN"), 1);
  assert.equal(kpi(ctx, "ahorro potencial"), "$5.00");
});

test("asst: con ancla la mediana NO es referencia — pagado si, inventado no", () => {
  // oferta inflada maquillada: subio a $22 y bajo a $15 — rank 4,
  // entra a comprar solo porque cruzo el objetivo de $16. La mediana
  // ($20) esta secuestrada por el inflado: si se usara daria $5.00
  const mk = () => fx({ "111": { series: flat(1500),
    agg: { min: 1500, max: 2200, med: 2000, vs_med: -25, pct_min: 0,
           n_ch: 2, last_ch: OBS, d_out: 0, n_out: 0, score: 0,
           anch: { pre: 2200, pct: 10, rose: "2026-11-01", d: 5 } } } });
  // con compra pagada $18: la referencia honesta es lo pagado ($3.00)
  const ctx = startup({ data: mk(), stored: {
    "pw-targets": '{"111":1600}',
    "pw-compras": '[{"sku":"111","paid":18,"date":"2026-10-16","rid":"r1"}]',
  } });
  assert.equal(run(ctx, 'verdict("111")').rank, 4, "descuento exagerado");
  assert.equal(buyCards(ctx), 1, "entra por objetivo cruzado");
  assert.equal(run(ctx, "asstBoard().buy[0].save"), 300,
    "referencia = lo pagado, no la mediana");
  assert.equal(kpi(ctx, "ahorro potencial"), "$3.00");
  assert.ok(!ctx.__doc.getElementById("ini-board").innerHTML.includes("$5.00"),
    "la mediana con ancla jamas suma");
  // sin compra registrada no hay referencia: el kpi de ahorro no sale
  const ctx2 = startup({ data: mk(), stored: { "pw-targets": '{"111":1600}' } });
  assert.equal(buyCards(ctx2), 1, "sigue comprando por objetivo");
  assert.equal(run(ctx2, "asstBoard().saveN"), 0);
  assert.equal(kpi(ctx2, "ahorro potencial"), null,
    "sin referencia no se inventa ahorro");
});

test("asst: sin nada seguido el tablero queda vacio y manda el onboarding", () => {
  const ctx = startup({ data: fx({ "111": normal() }), stored: {} });
  assert.equal(run(ctx, "asstBoard().nTracked"), 0);
  assert.equal(ctx.__doc.getElementById("ini-board").innerHTML, "",
    "sin kpis cuando no sigues nada");
  assert.ok(buyHtml(ctx).includes("Marca productos con ☆"),
    "onboarding visible en comprar: " + buyHtml(ctx));
  // comprar queda visible con la invitacion; esperar se oculta entera
  assert.equal(ctx.__doc.getElementById("sec-comprar").style.display, "");
  assert.equal(ctx.__doc.getElementById("sec-esperar").style.display, "none");
  assert.equal(ctx.__doc.getElementById("g-ini-wait").style.display, "none");
});

test("asst: seguido pero nada barato — el vacio de comprar lo confiesa", () => {
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-favs": '["111"]' } });
  assert.ok(run(ctx, "asstBoard().nTracked") > 0);
  assert.equal(buyCards(ctx), 0);
  assert.ok(buyHtml(ctx)
    .includes("Nada de lo que sigues está especialmente barato hoy."),
    buyHtml(ctx));
});

test("asst: los conteos accionables hacen scroll a su seccion", () => {
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-favs": '["111"]' } });
  const doc = ctx.__doc;
  // el harness no implementa scrollIntoView: se siembra el spy en el
  // elemento destino y se verifica que el click delegado lo alcanza
  let calls = 0;
  doc.getElementById("sec-comprar").scrollIntoView = () => calls++;
  const btn = doc.querySelector('#ini-board [data-sec="sec-comprar"]');
  assert.ok(btn, "el kpi de comprar es boton accionable");
  // el click cae en el <b> interno: closest() sube hasta el boton
  doc._fire("click", { target: btn.querySelector("b") });
  assert.equal(calls, 1, "scroll suave a la seccion de comprar");
  // click en el kpi de esperar: su seccion existe pero esta oculta y
  // sin spy — el guard opcional evita el crash del harness
  const btnW = doc.querySelector('#ini-board [data-sec="sec-esperar"]');
  doc._fire("click", { target: btnW.querySelector("b") });
  assert.equal(calls, 1, "sin scrollIntoView no pasa nada malo");
});

test("asst: map(favCard) no inyecta el indice como razon espuria", () => {
  // regresion: Array.map pasa (sku, indice, array) — las gangas de
  // Inicio y las listas de otros panes pintan con map(favCard) y el
  // indice numerico jamas debe verse como linea meta en la card
  const ctx = startup({ data: fx({ "111": normal() }),
                        stored: { "pw-favs": '["111"]' } });
  const html = run(ctx, '["111","111","111"].map(favCard).join("")');
  assert.ok(!/<div class="meta">\d+<\/div>/.test(html),
    "el indice de map no es linea de razon: " + html.slice(0, 400));
  // la razon legitima si aparece cuando llega como cadena
  const one = run(ctx, 'favCard("111", "↺ lo compras cada ~30d — hace 27d")');
  assert.ok(one.includes('<div class="meta">↺ lo compras cada ~30d'),
    "xtra de texto si se pinta");
});

test("asst: mas de 6 en comprar corta en 6 con nota '+N más'", () => {
  const many = {};
  const favs = [];
  for (let i = 1; i <= 7; i++) {
    const sku = "s" + i;
    favs.push(sku);
    many[sku] = { title: "Ganga " + i, series: drop(1500, 3),
      agg: { min: 1500, max: 2000, med: 2000, vs_med: -25, pct_min: 0,
             n_ch: 1, last_ch: OBS, d_out: 0, n_out: 0,
             at_min: true, score: 0.5 } };
  }
  const ctx = startup({ data: fx(many),
                        stored: { "pw-favs": JSON.stringify(favs) } });
  assert.equal(run(ctx, "asstBoard().buy.length"), 7);
  assert.equal(buyCards(ctx), 6, "comprar muestra de a 6");
  assert.ok(buyHtml(ctx).includes("+1 más — revisa"), buyHtml(ctx));
  assert.ok(buyHtml(ctx).includes("Mi lista"), "la nota manda a Mi lista");
});
