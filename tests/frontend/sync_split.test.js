"use strict";
// sync_split.test.js — el split de sync.js en tres archivos que
// comparten el scope lexico global (sync_outbox -> sync_merge ->
// sync_account, en ese orden de carga). Verifica que los simbolos
// publicos esperados existen tras evaluar los tres y que NINGUN
// archivo redeclara un const/let/function top-level de otro (un
// duplicado seria SyntaxError silencioso en produccion).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeCtx, boot, DEMO_D, vm } = require("./harness.js");

const SPLIT = ["sync_outbox.js", "sync_merge.js", "sync_account.js"];
const SRC = f => fs.readFileSync(
  path.join(__dirname, "..", "..", "docs", "js", f), "utf8");

// declaraciones top-level: const/let/var/function/async function al
// margen izquierdo (sin indentacion = tope del archivo)
const topDecls = src => {
  const out = [];
  const re = /^(?:const|let|var|async function|function)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(src))) out.push(m[1]);
  return out;
};

test("los tres archivos no redeclaran simbolos top-level", () => {
  const seen = new Map();
  for (const f of SPLIT)
    for (const name of topDecls(SRC(f))) {
      assert.ok(!seen.has(name),
        `${name} declarado en ${seen.get(name)} y repetido en ${f}`);
      seen.set(name, f);
    }
});

test("los simbolos publicos existen tras cargar los tres en orden", () => {
  const ctx = makeCtx({ stored: { "pw-uid-hint": "u1" }, data: DEMO_D });
  boot(ctx, ["storage.js", "freshness.js", "state.js", "siman.js",
             "cloud_rows.js", "sb_auth.js",
             ...SPLIT, "render.js", "app.js"]);
  const pub = JSON.parse(vm.runInContext(`JSON.stringify({
    // transporte/config
    CLOUD: typeof CLOUD, CLOUD_ok: CLOUD.ok,
    SB_URL: typeof SB_URL,
    // ids + lectura
    rowIdValid: typeof rowIdValid, rowIdOf: typeof rowIdOf,
    favId: typeof favId, listAll: typeof listAll,
    ckey: typeof ckey, ridOf: typeof ridOf,
    // outbox
    snapJ: typeof snapJ, OUTBOX: typeof OUTBOX,
    SYNC: typeof SYNC, opEnqueue: typeof opEnqueue,
    opAck: typeof opAck, opVerify: typeof opVerify,
    opRun: typeof opRun, opFlush: typeof opFlush,
    dropBadRowIds: typeof dropBadRowIds,
    // dominio + merge
    favUp: typeof favUp, favDown: typeof favDown,
    compraUp: typeof compraUp, compraDown: typeof compraDown,
    tgtSet: typeof tgtSet, tgtDel: typeof tgtDel,
    mergeKeyed: typeof mergeKeyed, syncAll: typeof syncAll,
    // cuenta + UI
    hydrateNS: typeof hydrateNS, guestHasData: typeof guestHasData,
    importGuest: typeof importGuest, recoverNS: typeof recoverNS,
    syncLine: typeof syncLine, paintAcct: typeof paintAcct,
    doAuth: typeof doAuth,
  })`, ctx));
  for (const [k, v] of Object.entries(pub)) {
    if (k === "CLOUD_ok") {
      assert.equal(v, true, "CLOUD.ok tras evaluar el split");
      continue;
    }
    assert.notEqual(v, "undefined", `${k} no definido`);
  }
});

test("ningun archivo usa un simbolo declarado solo en un archivo posterior", () => {
  // todas las referencias cruzadas del split son call-time (cuerpos
  // de funcion): el orden de carga no lo rompe la VM, pero un simbolo
  // "de mas adelante" delataria un corte mal puesto. Se chequea
  // estaticamente: cada nombre declarado en el split que un archivo
  // usa debe estar declarado en el o en uno anterior.
  const stripComments = s => s.replace(/\/\/[^\n]*/g, "");
  // late-binding intencional: opFlush llama paintAcct() bajo guarda
  // `typeof paintAcct === "function"` — seguro aunque sea forward ref
  const LATE_BOUND = new Set(["paintAcct"]);
  const decls = SPLIT.map(f => new Set(topDecls(SRC(f))));
  const all = new Set(decls.flatMap(s => [...s]));
  const declaredBefore = new Set();
  SPLIT.forEach((f, i) => {
    const body = stripComments(SRC(f));
    for (const name of all) {
      if (LATE_BOUND.has(name)) continue;
      if (!new RegExp(`\\b${name}\\b`).test(body)) continue;
      const ok = decls[i].has(name) || declaredBefore.has(name);
      assert.ok(ok,
        `${f} usa ${name} declarado solo en un archivo posterior`);
    }
    for (const n of decls[i]) declaredBefore.add(n);
  });
});
