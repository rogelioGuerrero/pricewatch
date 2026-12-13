// sync_merge.js - helpers de dominio del outbox (favUp..tgtDel),
// merge 3-vias (mergeKeyed) y syncAll/_syncBody. Parte del split de
// sync.js: comparte el scope lexico global con sync_outbox.js
// (cargado antes) y sync_account.js (despues).

// ---- helpers de dominio: encolan y disparan flush si hay sesion.
// Resuelven confirmado/pendiente; una falla NUNCA pierde la
// intencion — queda en OUTBOX para el proximo sync ----
// true solo si opAck marco ESTE op — no "ya no esta en el array" (un
// op ausente del OUTBOX de otra ns reportaba confirmacion falsa)
// opEnqueue puede devolver null (rowId invalido): "no rastreado" no
// es "confirmado" — el caller recibe false y la intencion no existio
const _opDone = op => !!(op && op.confirmed);
const favUp = sku => {
  if (!sku || !boundUid()) return Promise.resolve(false);
  const op = opEnqueue({ tableId: COL_F, rowId: favId(sku),
    kind: "create", key: sku, data: { sku } });
  return opFlush().then(() => _opDone(op)).catch(() => false);
};
const favDown = sku => {
  if (!boundUid()) return Promise.resolve(false);
  const op = opEnqueue({ tableId: COL_F, rowId: favId(sku),
    kind: "delete", key: sku });
  return opFlush().then(() => _opDone(op)).catch(() => false);
};
// la compra recibe rid ANTES del request y el rid ES su identidad
// (op.key, rowId, snap) — dos compras identicas de sku/precio/fecha
// son filas distintas; el tuple ckey solo migra data vieja. Si la
// respuesta se pierde, el reintento reusa la misma fila (409 se
// verifica y confirma) — jamas un segundo rid por reintento
const compraUp = c => {
  if (!c || c.sku == null || !(c.paid > 0))
    return Promise.resolve({ $id: null, pending: false });
  const key = flushKey();           // dueno+epoch al momento de encolar
  if (!c.rid) c.rid = ridOf();
  if (!boundUid())          // guest: solo local, sin intencion remota
    return Promise.resolve({ $id: c.rid, pending: true });
  const op = opEnqueue({ tableId: COL_C, rowId: c.rid,
    kind: "create", key: c.rid,
    data: { sku: c.sku, paid: c.paid, date: c.date || "1970-01-01" } });
  return opFlush().then(() => {
    const pend = !op || !op.confirmed;
    // callback tardio tras cambio de cuenta: no escribir el
    // namespace que ahora esta activo
    if (key === flushKey()) {
      pend ? c.pend = 1 : delete c.pend;
      if (typeof saveCompras === "function") saveCompras();
    }
    return { $id: c.rid, pending: pend };
  }).catch(() => ({ $id: c.rid, pending: true }));
};
const compraDown = rid => {
  if (!boundUid()) return Promise.resolve(false);
  const op = opEnqueue({ tableId: COL_C, rowId: rid,
    kind: "delete", key: rid });
  return opFlush().then(() => _opDone(op)).catch(() => false);
};
// precios objetivo: row id = <userId>-<sku>, un target por producto
const tgtSet = (sku, t) => {
  const uid = boundUid();
  if (!sku || !(t > 0) || !uid) return Promise.resolve(false);
  const op = opEnqueue({ tableId: "targets",
    rowId: rowIdOf(sku), kind: "upsert", key: sku,
    data: { sku, target: t } });
  return opFlush().then(() => _opDone(op)).catch(() => false);
};
const tgtDel = sku => {
  const uid = boundUid();
  if (!uid) return Promise.resolve(false);
  const op = opEnqueue({ tableId: "targets",
    rowId: rowIdOf(sku), kind: "delete", key: sku });
  return opFlush().then(() => _opDone(op)).catch(() => false);
};

// ---- reconciliacion generica por coleccion contra la lectura
// remota + snap confirmado + outbox pendiente ----
// - remoto nuevo -> baja a local (excepto lo pendiente local)
// - remoto existente sin intento local -> applyRemote (updates del
//   otro dispositivo: targets/seen/filtros cambian)
// - snap presente y remoto ausente -> borrado remoto confirmado:
//   sale local, EXCEPTO si hay mutacion local pendiente — esa gana
//   (la llave sale del snap pero el valor local sobrevive el retry)
// - local nuevo (no remoto) -> op de alta, salvo que ya haya una
//   mutacion pendiente para esa llave (nada de ops duplicadas)
// - snap presente, remoto presente, local ausente -> borrado local
//   hecho offline -> op de borrado; la lectura vieja que aun lo trae
//   NO lo reimporta (pdel). Un delete confirmado en esta misma
//   corrida tampoco resucita por esa lectura anterior.
const mergeKeyed = (r, sk, A) => {
  const remote = new Set(r.map(A.remoteKey));
  // A.snap permite resolver llaves migradas (tuple->rid en compras)
  const snap = new Set(A.snap || snapJ[sk] || []);
  const pdel = opPending(A.table, "delete");
  const pany = opPending(A.table, null);   // cualquier intento local
  for (const k of snap)
    if (!A.localHas(k) && remote.has(k) && !pdel.has(k)) {
      pdel.add(k); A.delOp(k);
    }
  for (const k of snap)
    if (!remote.has(k)) {
      // protected: llave ambigua (tuple de compra sin distincion) —
      // jamas se borra local ni sale del baseline: se re-evalua cada
      // sync hasta que alguien resuelva la duplicidad
      if (A.protected && A.protected.has(k)) continue;
      if (!pany.has(k)) A.localDel(k);
      snap.delete(k);
    }
  for (const k of A.localKeys())
    if (!remote.has(k) && !pany.has(k)) A.upOp(k);
  for (const d of r) {
    const k = A.remoteKey(d);
    // skip: fila ambigua (tuple legacy sin distincion) — conservarla
    // remota y local sin tocar; jamas la confirmamos ni la borramos
    if (A.skip && A.skip.has(k)) continue;
    if (pdel.has(k) || pany.has(k)) continue;
    if (!A.localHas(k)) { A.importRow(d); snap.add(k); continue; }
    if (A.applyRemote) A.applyRemote(d);
  }
  snapJ[sk] = [...snap];
};

// sync single-flight por dueno/epoch igual que opFlush: una sync del
// nuevo dueno se encadena tras la vieja — nunca se confunden
let _syncing = null;         // {key, promise}
async function syncAll(){
  if (!CLOUD.user) return false;
  // congelado por corrupcion local: el estado de este namespace no
  // se leyo completo — reportar en vez de fingir una corrida
  if (PWStore.corruptBlocking()) {
    SYNC.state = "error";
    SYNC.err = "datos locales dañados — usa 'recuperar datos'";
    if (typeof paintAcct === "function") paintAcct();
    return false;
  }
  const key = flushKey();
  if (_syncing) {
    if (_syncing.key === key) return _syncing.promise;
    return _syncing.promise.then(() => syncAll(), () => syncAll());
  }
  SYNC.state = "syncing"; SYNC.err = ""; paintAcct();
  _syncing = { key, promise: _syncBody(key) };
  const p = _syncing.promise;
  const done = () => {
    if (_syncing && _syncing.promise === p) _syncing = null;
    if (typeof paintAcct === "function") paintAcct();
  };
  p.then(done, done);
  return p;
}
// en cada await se re-verifica que el dueno/epoch siga vigente: una
// lectura que aterriza tras cambio de cuenta se descarta entera —
// nada importa filas del dueno viejo al namespace nuevo
async function _syncBody(key) {
    const live = () => ownedKey(key);
    try {
      await opFlush();                 // intenciones previas primero
      if (!live()) return false;
      const rd = t => listAll(t, live)
        .then(r => r === null ? { r: [], ok: false, stale: true }
                              : { r, ok: true })
        .catch(e => ({ r: [], ok: false, e }));
      const [Rf, Rc, Rw, Rm, Rs, Rt] = await Promise.all(
        [rd(COL_F), rd(COL_C), rd("siman_watch"),
         rd("siman_muted"), rd("siman_seen"), rd("targets")]);
      if (!live() || [Rf, Rc, Rw, Rm, Rs, Rt].some(x => x.stale))
        return false;            // lecturas del dueno viejo: fuera
      const wKey = w => w.q + "|" + (w.talla || "");
      // una coleccion ilegible conserva su estado local y marca
      // error — "sin lectura" jamas se interpreta como "todo borrado"
      const bad = (n, R) => {
        if (!R.ok)
          SYNC.err = `${n}: ${R.e && R.e.message || "sin lectura"}`
            .slice(0, 80);
      };
      if (Rf.ok) mergeKeyed(Rf.r, "favs", {
        table: COL_F, remoteKey: d => d.sku,
        localKeys: () => [...FAV],
        localHas: k => FAV.has(k),
        localDel: k => FAV.delete(k),
        delOp: k => favDown(k),
        upOp: k => favUp(k),
        importRow: d => FAV.add(d.sku),
      }); else bad("favs", Rf);
      if (Rc.ok) {
        // identidad primaria = rid/$id de fila. El tuple viejo del
        // snap se resuelve contra la lectura remota: 1 fila -> ese
        // rid; 2+ -> AMBIGUO: el tuple no distingue las candidatas —
        // se conservan remotas y locales sin borrar ni importar, la
        // llave queda protegida en el baseline y el sync se marca
        // para revision (nunca "sincronizado"); 0 -> tuple muerto:
        // las compras con rid de ese tuple son ESA fila borrada, las
        // sin rid conservan la llave tuple
        const rids = new Set(Rc.r.map(d => d.id));
        const snapIds = new Set(), skipRows = new Set(),
              protectedKeys = new Set();
        let ambiguous = false;
        for (const k of new Set(snapJ.compras || [])) {
          if (rids.has(k)) { snapIds.add(k); continue; }
          const m = Rc.r.filter(d => ckey(d) === k);
          if (m.length === 1) snapIds.add(m[0].id);
          else if (m.length > 1) {
            snapIds.add(k); protectedKeys.add(k); ambiguous = true;
            m.forEach(d => skipRows.add(d.id));
          } else {
            const l = COMPRAS.filter(c => ckey(c) === k && c.rid);
            l.length ? l.forEach(c => snapIds.add(c.rid))
                     : snapIds.add(k);
          }
        }
        if (ambiguous)
          SYNC.err = "compras heredadas ambiguas: revisar antes de sincronizar";
        // adopcion sin ambiguedad: UNA fila remota y UNA compra
        // local sin rid con el mismo tuple son la misma compra —
        // la local hereda el rid; con multiples candidatos todo se
        // conserva como filas separadas (dos unidades reales)
        for (const d of Rc.r) {
          const ck2 = ckey(d);
          if (Rc.r.filter(x => ckey(x) === ck2).length !== 1) continue;
          const loc = COMPRAS.filter(c => !c.rid && ckey(c) === ck2);
          if (loc.length === 1) loc[0].rid = d.id;
        }
        const cid = c => c.rid || ckey(c);
        mergeKeyed(Rc.r, "compras", {
          table: COL_C, snap: snapIds, skip: skipRows,
          protected: protectedKeys,
          remoteKey: d => d.id,
          localKeys: () => COMPRAS.map(cid),
          localHas: k => COMPRAS.some(c => cid(c) === k),
          // borrar UNA copia: con unidades identicas una baja remota
          // tumba solo la fila confirmada — la otra unidad se conserva
          localDel: k => {
            const i = COMPRAS.findIndex(c => cid(c) === k);
            if (i >= 0) COMPRAS.splice(i, 1);
          },
          delOp: k => compraDown(k),
          upOp: k => { const c = COMPRAS.find(x => cid(x) === k);
                       if (c) compraUp(c); },
          importRow: d => COMPRAS.push({ sku: d.sku, paid: d.paid,
            date: d.date, rid: d.id }),
        });
      } else bad("compras", Rc);
      if (Rw.ok) mergeKeyed(Rw.r, "watch", {
        table: "siman_watch", remoteKey: wKey,
        localKeys: () => SWATCH.map(wKey),
        localHas: k => SWATCH.some(w => wKey(w) === k),
        localDel: k => { SWATCH = SWATCH.filter(w => wKey(w) !== k); },
        delOp: k => { const i = k.lastIndexOf("|");
          return watchDown(k.slice(0, i), k.slice(i + 1)); },
        upOp: k => { const w = SWATCH.find(x => wKey(x) === k);
                     if (w) watchUp(w); },
        importRow: d => SWATCH.push({ q: d.q,
          talla: d.talla || undefined,
          solo: d.filtro ? d.filtro.split(",").filter(Boolean)
                         : undefined }),
        // la vigilancia existe: actualizar filtros del otro
        // dispositivo en vez de ignorar la fila remota
        applyRemote: d => {
          const w = SWATCH.find(x => wKey(x) === wKey(d));
          if (w) {
            w.talla = d.talla || undefined;
            w.solo = d.filtro ? d.filtro.split(",").filter(Boolean)
                              : undefined;
          }
        },
      }); else bad("watch", Rw);
      if (Rm.ok) {
        mergeKeyed(Rm.r, "mute", {
          table: "siman_muted", remoteKey: d => d.tkey,
          localKeys: () => [...SMUTE],
          localHas: k => SMUTE.has(k),
          localDel: k => SMUTE.delete(k),
          delOp: k => muteDown(k),
          upOp: k => muteUp(k),
          importRow: d => SMUTE.add(d.tkey),
        });
        // reglas migradas (tkey plano -> pid|tkey|ihs): borrar las
        // filas viejas para no acumular basura hacia el cap de 500
        if (typeof SUPG_MUTE !== "undefined") {
          SUPG_MUTE.forEach(muteDown); SUPG_MUTE.length = 0;
        }
      } else bad("mute", Rm);
      if (Rs.ok) {
        mergeKeyed(Rs.r, "seen", {
          table: "siman_seen", remoteKey: d => d.tkey,
          localKeys: () => Object.keys(SSEEN),
          localHas: k => k in SSEEN,
          localDel: k => { delete SSEEN[k]; },
          delOp: k => seenDown(k),
          upOp: k => seenUp(k, SSEEN[k]),
          // la nube baja reglas nuevas; si el precio difiere gana el
          // MAYOR — reavisa solo si baja de lo ya reconocido
          importRow: d => {
            if (d.tkey != null)
              SSEEN[d.tkey] = Math.max(SSEEN[d.tkey] ?? 0, d.price);
          },
          applyRemote: d => {
            if (d.tkey != null)
              SSEEN[d.tkey] = Math.max(SSEEN[d.tkey] ?? 0, d.price);
          },
        });
        if (typeof SUPG_SEEN !== "undefined") {
          SUPG_SEEN.forEach(seenDown); SUPG_SEEN.length = 0;
        }
      } else bad("seen", Rs);
      if (Rt.ok) mergeKeyed(Rt.r, "targets", {
        table: "targets", remoteKey: d => d.sku,
        localKeys: () => Object.keys(TARGETS),
        localHas: k => k in TARGETS,
        localDel: k => { delete TARGETS[k]; },
        delOp: k => tgtDel(k),
        upOp: k => tgtSet(k, TARGETS[k]),
        importRow: d => { if (d.sku && d.target)
          TARGETS[d.sku] = d.target; },
        applyRemote: d => { if (d.sku && d.target)
          TARGETS[d.sku] = d.target; },
      }); else bad("targets", Rt);

      await opFlush();       // intenciones inferidas en este merge
      if (!live()) return false;   // persistir solo si sigue este dueno
      const allOk = Rf.ok && Rc.ok && Rw.ok && Rm.ok && Rs.ok && Rt.ok;
      // "sincronizado" solo cuando TODO se leyo, no queda nada
      // pendiente y el estado local realmente persiste — una lectura
      // caida, un op retenido o storage roto no es exito
      SYNC.state = !allOk ? "error"
        : SYNC.err ? "error"     // p.ej. compras ambiguas: revisar
        : OUTBOX.length ? "pending"
        : !PWStore.status().persisted ? "pending" : "ok";
      saveSyncSnap();
      if (typeof saveFavs === "function") saveFavs();
      if (typeof saveCompras === "function") saveCompras();
      if (typeof saveTargets === "function") saveTargets();
      if (typeof saveCartLines === "function") saveCartLines();
      if (typeof saveSMute === "function") saveSMute();
      if (typeof saveSSeen === "function") saveSSeen();
      if (typeof saveSWatch === "function") saveSWatch();
      if (typeof rebuildPaid === "function") rebuildPaid();
      if (typeof render === "function") render();
      return SYNC.state === "ok";
    } catch (e) {
      if (!live()) return false;   // error de un dueno que ya salio:
                                   // no marcar el namespace nuevo
      SYNC.state = "error";
      SYNC.err = String(e && e.message || e).slice(0, 140);
      return false;
    }
}
