// sync_account.js - namespace de cuenta: hydrateNS, importGuest,
// recoverNS y la UI del dialogo de login (paintAcct, doAuth, lg-*).
// Parte del split de sync.js: usa los simbolos de sync_outbox.js y
// sync_merge.js, ambos cargados antes.

// ---- namespace de cuenta: rehidratar colecciones sin mezclas ----
// Relee TODO lo namespaced del usuario activo. Las colecciones son
// const vivas: se vacian y se repueblan en sitio (SWATCH es let y se
// reasigna) — jamas se sube ni fusiona data de otra cuenta
const hydrateNS = () => {
  // formularios abiertos del dueno anterior se cierran ANTES de
  // recargar colecciones: un submit tardio o un input retenido no
  // pueden escribir en este namespace con el draft de la otra cuenta
  const closed = typeof closeStaleForms === "function"
    ? closeStaleForms() : 0;
  // el estado visible y las colas de migracion pertenecen al
  // namespace anterior: resetear para que nada del dueno viejo
  // (errores, "sincronizando", reglas SUPG pendientes) contamine este
  SYNC.state = "local"; SYNC.err = "";
  const rd = (k, f, v) => PWStore.read(k, f, v);
  if (typeof FAV !== "undefined") {
    FAV.clear();
    rd("pw-favs", [], PWStore.valid.strList).forEach(x => FAV.add(x));
  }
  if (typeof COMPRAS !== "undefined") {
    COMPRAS.length = 0;
    rd("pw-compras", [], PWStore.valid.compras)
      .forEach(x => COMPRAS.push(x));
  }
  if (typeof TARGETS !== "undefined") {
    for (const k in TARGETS) delete TARGETS[k];
    Object.assign(TARGETS, rd("pw-targets", {}, PWStore.valid.numMap));
  }
  if (typeof CART !== "undefined") {
    CART.clear();
    rd("pw-cart", [], PWStore.valid.strList).forEach(x => CART.add(x));
  }
  if (typeof CART_LINES !== "undefined") {
    for (const k in CART_LINES) delete CART_LINES[k];
    Object.assign(CART_LINES,
      rd("pw-cart-lines", {}, PWStore.valid.cartLines));
    // linea huerfana (carrito sin sku): no puede existir — la
    // membresia es CART; la linea sin sku se descarta al rehidratar
    for (const k in CART_LINES)
      if (!CART.has(k)) delete CART_LINES[k];
  }
  if (typeof SMUTE !== "undefined") {
    SMUTE.clear();
    rd("pw-siman-mute", [], PWStore.valid.strList)
      .forEach(x => SMUTE.add(x));
  }
  if (typeof SSEEN !== "undefined") {
    for (const k in SSEEN) delete SSEEN[k];
    Object.assign(SSEEN, rd("pw-siman-seen", {}, PWStore.valid.numMap));
  }
  if (typeof SWATCH !== "undefined")
    // mismo criterio que el boot: el dataset publico no siembra —
    // la lista del namespace (legacy migrada incluida) o vacia
    SWATCH = rd("pw-siman-watch", [], PWStore.valid.watch);
  for (const k in snapJ) delete snapJ[k];
  Object.assign(snapJ, rd("pw-sync-snap", {}, PWStore.valid.snap));
  OUTBOX.length = 0;
  rd("pw-outbox", [], PWStore.valid.outbox).forEach(x => OUTBOX.push(x));
  if (dropBadRowIds()) saveOutbox();   // misma limpieza que el boot
  // re-migrar reglas legacy del namespace activo: vacia y repuebla
  // SUPG_* — jamas borra reglas viejas de OTRO uid con los ids de este
  if (typeof upgradeSimanRules === "function") upgradeSimanRules();
  if (typeof rebuildPaid === "function") rebuildPaid();
  if (typeof render === "function") render();
  // aviso honesto DESPUES de hidratar: el formulario reabierto ya
  // muestra la data de esta cuenta — aviso sin deshacer
  if (closed && typeof undoToast === "function")
    undoToast("La cuenta cambió; vuelve a abrir el formulario.", null);
};

// importacion EXPLICITA de datos guest a la cuenta: solo por accion
// del usuario, mergeando sin borrar lo guest (queda recuperable) ni
// pisar valores que el usuario ya tiene (targets/seen conservan lo suyo)
const guestHasData = () =>
  ["pw-favs", "pw-compras", "pw-targets", "pw-cart",
   "pw-siman-watch", "pw-siman-mute", "pw-siman-seen"].some(k => {
    const v = PWStore.readAs(null, k, null, () => true);
    return Array.isArray(v) ? v.length > 0
         : v && typeof v === "object" && Object.keys(v).length > 0;
  });
const importGuest = () => {
  if (!CLOUD.user) return 0;
  let n = 0;
  const g = (k, f, v) => PWStore.readAs(null, k, f, v);
  g("pw-favs", [], PWStore.valid.strList)
    .forEach(s => { if (!FAV.has(s)) { FAV.add(s); n++; } });
  // compras: el rid guest es fila de OTRA cuenta — no se reusa.
  // Cada importada recibe rid propio estable y recuerda de donde
  // vino (_imported_from: rid origen o tuple#n) para que una
  // segunda importacion no duplique; el dato guest queda intacto
  const occ = {};
  g("pw-compras", [], PWStore.valid.compras).forEach(c => {
    const k = ckey(c);
    const i = occ[k] = (occ[k] || 0) + 1;
    const src = c.rid || `${k}#${i}`;
    if (c.rid && COMPRAS.some(x => x.rid === c.rid)) return;
    if (COMPRAS.some(x => x._imported_from === src)) return;
    COMPRAS.push({ sku: String(c.sku), paid: c.paid, date: c.date,
                   rid: ridOf(), _imported_from: src });
    n++;
  });
  const gt = g("pw-targets", {}, PWStore.valid.numMap);
  for (const s in gt) if (!(s in TARGETS)) { TARGETS[s] = gt[s]; n++; }
  g("pw-siman-mute", [], PWStore.valid.strList)
    .forEach(t => { if (!SMUTE.has(t)) { SMUTE.add(t); n++; } });
  const gs = g("pw-siman-seen", {}, PWStore.valid.numMap);
  for (const t in gs) if (!(t in SSEEN)) { SSEEN[t] = gs[t]; n++; }
  g("pw-siman-watch", [], PWStore.valid.watch).forEach(w => {
    if (!SWATCH.some(x => x.q === w.q
        && (x.talla || "") === (w.talla || ""))) {
      SWATCH.push(w); n++; }
  });
  g("pw-cart", [], PWStore.valid.strList)
    .forEach(s => { if (!CART.has(s)) { CART.add(s); n++; } });
  const gcl = g("pw-cart-lines", {}, PWStore.valid.cartLines);
  for (const s in gcl)
    if (CART.has(s) && !CART_LINES[s]) { CART_LINES[s] = gcl[s]; n++; }
  if (typeof saveFavs === "function") saveFavs();
  if (typeof saveCompras === "function") saveCompras();
  if (typeof saveTargets === "function") saveTargets();
  if (typeof saveCart === "function") saveCart();
  if (typeof saveCartLines === "function") saveCartLines();
  if (typeof saveSMute === "function") saveSMute();
  if (typeof saveSSeen === "function") saveSSeen();
  if (typeof saveSWatch === "function") saveSWatch();
  if (typeof rebuildPaid === "function") rebuildPaid();
  if (typeof render === "function") render();
  return n;
};

// recuperacion explicita de namespace corrupto (la unica salida del
// congelamiento): conserva los valores locales VALIDOS, repara solo
// las llaves corruptas a defaults parseados seguros (la cuarentena
// pw-corrupt-* queda para el export), y con cuenta ligada reconstruye
// los UPSERTS pendientes desde lo local con baseline vacio — jamas
// se infieren borrados remotos de un snap que no pudimos leer
const recoverNS = async () => {
  const fixed = PWStore.repairCorrupt({
    "pw-favs": [], "pw-compras": [], "pw-targets": {},
    "pw-cart": [], "pw-cart-lines": {},
    "pw-siman-watch": [], "pw-siman-mute": [],
    "pw-siman-seen": {}, "pw-sync-snap": {}, "pw-outbox": [] });
  if (!fixed.length) return { fixed, ok: true };
  hydrateNS();                 // re-lee los defaults reparados
  if (!PWStore.currentUser()) return { fixed, ok: true };
  // baseline vacio + upserts de todo lo valido: lo remoto ausente no
  // se interpreta como borrado y lo local se re-publica integro
  PWStore.write("pw-sync-snap", {});
  for (const k in snapJ) delete snapJ[k];
  [...FAV].forEach(s =>
    opEnqueue({ tableId: COL_F, rowId: rowIdOf(s),
      kind: "create", key: s, data: { sku: s } }));
  COMPRAS.forEach(c => {
    if (!c.rid) c.rid = ridOf();
    opEnqueue({ tableId: COL_C, rowId: c.rid, kind: "create",
      key: c.rid,
      data: { sku: c.sku, paid: c.paid, date: c.date || "1970-01-01" } });
  });
  for (const s in TARGETS)
    opEnqueue({ tableId: "targets", rowId: rowIdOf(s),
      kind: "upsert", key: s, data: { sku: s, target: TARGETS[s] } });
  SWATCH.forEach(w =>
    opEnqueue({ tableId: "siman_watch",
      rowId: rowIdOf(w.q + "|" + (w.talla || "")),
      kind: "upsert", key: w.q + "|" + (w.talla || ""),
      data: { q: w.q, talla: w.talla || "",
        filtro: (w.solo || []).join(",") } }));
  [...SMUTE].forEach(t =>
    opEnqueue({ tableId: "siman_muted",
      rowId: rowIdOf(t), kind: "create", key: t,
      data: { tkey: t } }));
  for (const r in SSEEN)
    opEnqueue({ tableId: "siman_seen",
      rowId: rowIdOf(r), kind: "upsert", key: r,
      data: { tkey: r, price: SSEEN[r] } });
  saveCompras();   // rids nuevos asignados arriba quedan persistidos
  const ok = await syncAll().catch(() => false);
  return { fixed, ok };
};

const lgDlg = document.getElementById("dlg-login");
const acctBtn = document.getElementById("acct");
const lgMsg = t => document.getElementById("lg-msg").textContent = t;
// solo estados excepcionales: cuando todo va bien devuelve "" — el
// "sincronizado" y el "cuenta ligada" normales no ocupan el strip
const syncLine = () => {
  if (!PWStore.status().persisted)
    return "Tus datos no se guardarán al cerrar la app";
  if (!CLOUD.user)
    return CLOUD.ok && (FAV.size || SWATCH.length)
      ? "Sin sesión: tus datos solo están en este teléfono" : "";
  const p = OUTBOX.length;
  if (SYNC.state === "syncing") return "sincronizando…";
  if (p) return `${p} cambio${p > 1 ? "s" : ""} pendiente${p > 1 ? "s" : ""}`
    + (SYNC.err ? " — " + SYNC.err : "");
  if (SYNC.state === "error") return "sincronización con errores";
  return "";
};
function paintAcct(){
  if (!CLOUD.ok) return;
  acctBtn.style.display = "";
  acctBtn.textContent = CLOUD.user ? "☁ " + CLOUD.user.email : "cuenta";
  document.getElementById("lg-form").style.display = CLOUD.user ? "none" : "";
  document.getElementById("lg-out").style.display = CLOUD.user ? "" : "none";
  if (CLOUD.user)
    document.getElementById("lg-who").textContent = CLOUD.user.email;
  const ss = document.getElementById("sync-status");
  if (ss) ss.textContent = syncLine();
  const imp = document.getElementById("lg-import");
  if (imp)
    imp.style.display = (CLOUD.user && guestHasData()) ? "" : "none";
}
acctBtn.onclick = () => {
  lgMsg(""); paintAcct(); lgDlg.showModal();
  // los inputs de login solo existen para Chrome mientras el dialogo esta
  // abierto: con el password disabled el parser no detecta contexto de
  // login y no sugiere correos en el buscador
  lgDlg.querySelectorAll("input").forEach(i => i.disabled = false);
};
lgDlg.addEventListener("close", () =>
  lgDlg.querySelectorAll("input").forEach(i => i.disabled = true));
document.getElementById("lg-in").onclick = () => doAuth(false);
document.getElementById("lg-up").onclick = () => doAuth(true);
document.getElementById("lg-off").onclick = async () => {
  // solo reportar exito si la sesion remota quedo cerrada de verdad
  // (2xx del servidor, o 401/403 = ya era invalida alla)
  try { await CLOUD.auth.signOut(); }
  catch (e) { return lgMsg("no se pudo cerrar la sesión — reintenta"); }
  CLOUD.user = null;
  PWStore.activate(null);   // a guest: sus datos quedan intactos
  hydrateNS(); paintAcct();
  lgMsg("sesión cerrada — los datos quedan en este dispositivo");
};
const lgImp = document.getElementById("lg-import");
if (lgImp) lgImp.onclick = () => {
  const n = importGuest();
  paintAcct();
  if (!n) return lgMsg("no había datos locales que importar");
  lgMsg("datos importados — sincronizando…");
  syncAll().then(ok => {
    lgMsg(ok ? `${n} dato${n > 1 ? "s" : ""} de este dispositivo agregado${n > 1 ? "s" : ""} y sincronizado${n > 1 ? "s" : ""}`
             : `${n} dato${n > 1 ? "s" : ""} de este dispositivo agregado${n > 1 ? "s" : ""} — pendiente${n > 1 ? "s" : ""} de sincronizar`);
    paintAcct();
  }).catch(() => {});
};
async function doAuth(reg){
  const em = document.getElementById("lg-email").value.trim(),
        pw = document.getElementById("lg-pass").value;
  if (!em || !pw) return lgMsg("falta correo o contraseña");
  lgMsg("…");
  try {
    let s;
    if (reg) {
      const up = await CLOUD.auth.signUp(em, pw);
      // signup sin sesion = GoTrue pide confirmar el correo antes
      // de entrar: confesarlo en vez de fingir un login
      if (up.confirmEmail)
        return lgMsg("revisa tu correo para confirmar la cuenta");
      s = up.session;
    }
    if (!s) s = await CLOUD.auth.signIn(em, pw);
    CLOUD.user = { id: s.userId, email: s.email || em };
    // ligar el namespace de la cuenta ANTES de cualquier merge — la
    // data guest jamas se sube sola; solo por 'Importar datos…'
    PWStore.activate(s.userId);
    hydrateNS();
    lgMsg("sincronizando…");
    await syncAll();
    lgDlg.close();
  } catch(e) {
    lgMsg(e.code === 400 || e.code === 401 || e.code === 422
      ? "correo o contraseña incorrectos"
      : String(e.message||"error").slice(0,140));
  }
}
