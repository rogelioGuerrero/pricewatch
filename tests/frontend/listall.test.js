"use strict";
// listall.test.js — listAll() de sync_outbox.js: adapta las filas del
// transporte Supabase {id,data} a objetos planos {id,...data}, propaga
// errores y devuelve null en lectura obsoleta (jamas lista vacia).
// La paginacion por cursor vive en el transporte (cloud_rows.test.js).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeCtx, boot, vm } = require("./harness.js");

// evalua solo sync_outbox.js (basta para listAll) con CLOUD.rows
// sustituido por el mock del test — Supabase real jamas se toca
function ctxSync(list) {
  const ctx = makeCtx();
  boot(ctx, ["storage.js", "sync_outbox.js"]);
  ctx.__list = list;
  vm.runInContext("CLOUD.rows = { list: (t, o) => __list(t, o) }", ctx);
  return ctx;
}

const row = (id, data) => ({ id, data });

test("filas {id,data} llegan planas {id,...data} al merge", async () => {
  const ctx = ctxSync(async () => [
    row("r0001", { sku: "s1" }),
    row("r0002", { sku: "s2", paid: 10, date: "2026-01-01" })]);
  // las filas vienen del realm vm: JSON las cruza para deepEqual
  const rows = JSON.parse(JSON.stringify(
    await vm.runInContext("listAll('favs')", ctx)));
  assert.deepEqual(rows, [
    { id: "r0001", sku: "s1" },
    { id: "r0002", sku: "s2", paid: 10, date: "2026-01-01" }]);
});

test("lista vacia es [] valido, no error ni null", async () => {
  const ctx = ctxSync(async () => []);
  const rows = JSON.parse(JSON.stringify(
    await vm.runInContext("listAll('favs')", ctx)));
  assert.deepEqual(rows, []);
});

test("una lectura que falla rechaza — nunca filas parciales", async () => {
  const ctx = ctxSync(async () => { throw new Error("boom-red"); });
  await assert.rejects(vm.runInContext("listAll('favs')", ctx),
    /boom-red/);
});

test("lectura obsoleta del transporte llega como null", async () => {
  // el transporte devuelve null cuando isCurrent() cae durante el
  // listado — listAll lo propaga: el merge lo lee como "sin lectura"
  // y jamas como "tabla vacia"
  const ctx = ctxSync(async () => null);
  const rows = await vm.runInContext("listAll('favs')", ctx);
  assert.equal(rows, null);
});

test("isCurrent del caller viaja al transporte", async () => {
  let seen;
  const ctx = ctxSync(async (t, o) => { seen = o; return []; });
  let live = true;
  ctx.__isCurrent = () => live;   // el flag vive del lado del test
  await vm.runInContext("listAll('favs', () => __isCurrent())", ctx);
  assert.equal(typeof seen.isCurrent, "function");
  assert.equal(seen.isCurrent(), true);
  live = false;
  assert.equal(seen.isCurrent(), false);
});

test("el id de la fila NO es dato: user_id del transporte queda fuera", async () => {
  // el transporte ya saco user_id de data; si una fila llegara con
  // claves de negocio intactas pasan tal cual — identidad = id
  const ctx = ctxSync(async () => [
    row("r1", { sku: "s", paid: 5 })]);
  const rows = await vm.runInContext("listAll('compras')", ctx);
  assert.equal(rows[0].id, "r1");
  assert.equal("user_id" in rows[0], false);
});
