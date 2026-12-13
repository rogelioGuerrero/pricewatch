// sync_outbox.js - config Supabase (CLOUD), ids de fila, baseline
// snapJ y outbox durable de mutaciones (opEnqueue/opFlush/opRun).
// Parte del split de sync.js: sync_merge.js y sync_account.js se
// cargan despues y comparten este scope lexico global.

// ---- sync Supabase: favs + compras entre dispositivos (opcional) ----
// La publishable key es publica por diseno (la seguridad la hace RLS,
// no la llave); el service key JAMAS va en el cliente
const SB_URL = "https://quqjslcvqkdqgkazkixv.supabase.co";
const SB_KEY = "sb_publishable_eM0N9hvFn4eQv-AaWpVtIQ_gCMcOx5f";
const CLOUD = { ok: false, user: null, auth: null, rows: null };
try {
  if (typeof PWSbAuth !== "undefined"
      && typeof PWCloudRows !== "undefined") {
    CLOUD.auth = PWSbAuth.gotrue({ url: SB_URL, publishableKey: SB_KEY });
    CLOUD.rows = PWCloudRows.supabase({
      url: SB_URL, publishableKey: SB_KEY,
      getSession: () => CLOUD.auth.getSession() });
    CLOUD.ok = true;
  }
} catch (e) {}
const COL_F = "favs", COL_C = "compras";
// el dueno de una mutacion local es el namespace ligado, no la sesion
// viva: offline con hint del ultimo uid, la intencion se encola para
// ESA cuenta y espera a que vuelva a autenticarse
const boundUid = () => PWStore.currentUser();
// regla de id de fila Postgres: TEXT, primer caracter alfanumerico,
// luego [a-zA-Z0-9._-], tope 64 en cliente (la migracion no pone cap
// de longitud salvo push_subs). Un id que no la cumple jamas puede
// existir remoto — tampoco puede ejecutarse la intencion que lo apunta
const rowIdValid = r => typeof r === "string" && r.length <= 64
  && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(r);
// rowId canonico: la llave misma si cabe en la regla (favs/targets
// = sku, compras = rid), si no h16(key) — determinista, sin prefijo
// de uid: el dueno vive en la columna user_id de la fila, no en el id
const rowIdOf = key => rowIdValid(key) ? key : h16(key);
const favId = sku => rowIdOf(sku);
// el namespace PWStore usa el UUID del usuario Supabase — distinto del
// uid Appwrite viejo: la data local de la cuenta anterior NO se migra;
// el primer login re-hidrata desde la nube (decision, no accidente)
// filas remotas del transporte: {id, data} -> objeto plano {id, ...data}
// como espera el merge. null = lectura obsoleta, jamas lista vacia
const listAll = (tableId, live) =>
  CLOUD.rows.list(tableId, { isCurrent: live })
    .then(r => r === null ? null
      : r.map(d => ({ id: d.id, ...d.data })));
const ckey = c => `${c.sku}|${c.date||""}|${c.paid}`;

// ---- baseline confirmado + outbox durable ----
// snapJ[coll] = llaves que la nube CONFIRMO tener: local - snap =
// agregado aqui (subir); snap - remoto = borrado alla (bajar, no
// resucitar). Nunca registra exitos supuestos: una op solo entra al
// snap cuando su request se confirmo (o era un 404/409 equivalente).
const snapJ = PWStore.read("pw-sync-snap", {}, PWStore.valid.snap);
const saveSyncSnap = () => PWStore.write("pw-sync-snap", snapJ);
// OUTBOX = intenciones locales no confirmadas. Sobrevive recargas y
// cambios de pagina; cada op lleva {id,uid,tableId,rowId,kind,data,
// permissions,key,createdAt,attempts} — el id es estable entre
// reintentos y el uid fija el dueno de la intencion.
const OUTBOX = PWStore.read("pw-outbox", [], PWStore.valid.outbox);
const saveOutbox = () => PWStore.write("pw-outbox", OUTBOX);
// ops con rowId que Postgres jamas aceptara (p.ej. >64 chars de un
// formato viejo): la forma es valida — no es corrupcion — pero la
// intencion nunca puede ejecutarse ni existir remota; descartarla al
// leer no pierde nada. Devuelve cuantas salieron
const dropBadRowIds = () => {
  const n = OUTBOX.length;
  for (let i = n - 1; i >= 0; i--)
    if (!rowIdValid(OUTBOX[i].rowId)) OUTBOX.splice(i, 1);
  return n - OUTBOX.length;
};
if (dropBadRowIds()) saveOutbox();
const SYNC = { state: "local", err: "" };
let _opSeq = 0;
const opId = () => "op-" + Date.now().toString(36) + "-" + (++_opSeq);
const SNAP_COLL = { favs: "favs", compras: "compras",
  siman_watch: "watch", siman_muted: "mute",
  siman_seen: "seen", targets: "targets" };
// ops pendientes por tabla (kind opcional) — el merge los usa para no
// reimportar lo que ya esta muerto en intencion y no pisar updates.
// Incluye key Y rowId: ops viejas de compras llevaron el tuple en
// key mientras la llave remota es el rid — por rowId tambien matchean
const opPending = (tableId, kind) => {
  const s = new Set();
  for (const o of OUTBOX)
    if (o.tableId === tableId && (!kind || o.kind === kind)) {
      if (o.key != null) s.add(o.key);
      if (o.rowId != null) s.add(o.rowId);
    }
  return s;
};
// coalesce por fila logica (tableId+rowId): la ultima intencion local
// gana, pero conserva el id del op original para que un reintento sea
// el mismo request ante el servidor
function opEnqueue(op) {
  // defensa extra: un rowId invalido seria un 400 eterno — el caller
  // recibe null ("no rastreado") y la intencion jamas entra a la cola
  if (!rowIdValid(op.rowId)) return null;
  const i = OUTBOX.findIndex(o => o.tableId === op.tableId
    && o.rowId === op.rowId);
  if (i >= 0) {
    op.id = OUTBOX[i].id;
    op.attempts = OUTBOX[i].attempts || 0;
    OUTBOX.splice(i, 1);
  }
  op.id = op.id || opId();
  op.uid = op.uid || boundUid() || null;
  op.attempts = op.attempts || 0;
  op.createdAt = op.createdAt
    || (typeof todaySV === "function" ? todaySV()
        : new Date().toISOString().slice(0, 10));
  OUTBOX.push(op); saveOutbox();
  return op;
}
// un op confirmado: sale de la cola y la baseline avanza — creates/
// upserts suman la llave confirmada, deletes la quitan. Solo se
// confirma el op EXACTO (mismo objeto en la cola vigente): un op
// coalescido/reemplazado durante el request jamas se marca logrado
// por un request viejo que pudo haber llegado o no
const opAck = op => {
  const i = OUTBOX.indexOf(op);
  if (i < 0) return;                // obsoleto: coalescido u otra ns
  // marcador EFIMERO en el objeto op (no persiste): "confirmado" solo
  // lo sabe este op exacto — un op coalescido/reemplazado/obsoleto o
  // uno ausente del array de OTRO namespace jamas reporta exito
  op.confirmed = true;
  OUTBOX.splice(i, 1);
  saveOutbox();
  const coll = SNAP_COLL[op.tableId];
  if (coll && op.key != null) {
    const s = new Set(snapJ[coll] || []);
    if (op.kind === "delete") s.delete(op.key); else s.add(op.key);
    snapJ[coll] = [...s];
    saveSyncSnap();
  }
  // una compra confirmada deja de marcarse pendiente en local —
  // "rid sin confirmar" es distinto de "borrada remotamente"
  if (op.tableId === COL_C && op.kind !== "delete"
      && typeof COMPRAS !== "undefined") {
    let ch = false;
    for (const c of COMPRAS)
      if (c.rid === op.rowId && c.pend) { delete c.pend; ch = true; }
    if (ch && typeof saveCompras === "function") saveCompras();
  }
};
// la fila remota actual matchea lo que este op espera? Un 409 sobre
// una fila distinta (compra de otro owner, colision de hash en watch)
// NUNCA se confirma — se retiene con error para revision
const rowMatches = (op, d) => {
  if (!d || d.id !== op.rowId) return false;
  const x = op.data || {};
  switch (op.tableId) {
    case "favs":        return d.sku === x.sku;
    case "compras":     return d.sku === x.sku && d.paid === x.paid
      && (d.date || "") === (x.date || "");
    case "targets":     return d.sku === x.sku;
    case "siman_watch": return d.q === x.q
      && (d.talla || "") === (x.talla || "");
    case "siman_muted": return d.tkey === x.tkey;
    case "siman_seen":  return d.tkey === x.tkey;
    default:            return false;
  }
};
const opVerify = async (op, live) => {
  try {
    const d = await CLOUD.rows.get(op.tableId, op.rowId,
      { isCurrent: live });
    return live() ? rowMatches(op, { id: d.id, ...d.data }) : null;
  } catch (e) { return live() ? "unknown" : null; }
};
// 404 en delete = ya no existe (logrado). 409 en create = la fila ya
// estaba: se VERIFICA identidad antes de confirmar (respuesta perdida
// del request anterior llego igual). 409 en el create dentro de un
// upsert = la fila existe con otro valor: reintentar el update para
// llevarla al dato deseado. 404 en el update dentro de un upsert = la
// fila no existe: cae a create (PostgREST PATCH devuelve [] -> el
// transporte lanza 404). Kind desconocido lanza — nunca cae a un
// request implicito. Antes de CADA request y despues de CADA await se
// re-verifica live(): un vuelo del dueno viejo jamas emite otro
// request (get, retry, fallback create) bajo la sesion nueva
const opRun = async (op, live) => {
  const opts = { isCurrent: live };
  const stale = () => { const e = new Error("vuelo obsoleto");
                        e.stale = true; throw e; };
  try {
    if (op.kind === "create") {
      const r = await CLOUD.rows.create(op.tableId, op.rowId,
        op.data, opts);
      if (!live()) stale();
      return r;
    }
    if (op.kind === "update") {
      const r = await CLOUD.rows.update(op.tableId, op.rowId,
        op.data, opts);
      if (!live()) stale();
      return r;
    }
    if (op.kind === "upsert") {
      let r;
      try { r = await CLOUD.rows.update(op.tableId, op.rowId,
        op.data, opts); }
      catch (e) {
        if (!live()) stale();
        if (e && e.code === 404) {
          r = await CLOUD.rows.create(op.tableId, op.rowId,
            op.data, opts);
        } else throw e;
      }
      if (!live()) stale();
      return r;
    }
    if (op.kind === "delete") {
      const r = await CLOUD.rows.remove(op.tableId, op.rowId, opts);
      if (!live()) stale();
      return r;
    }
    throw new Error("kind desconocido: " + op.kind);
  } catch (e) {
    if (e && e.stale) throw e;
    if (!live()) stale();        // fallo obsoleto: no seguir requests
    if (e && e.code === 404 && op.kind === "delete") return {};
    if (e && e.code === 409 && op.kind === "upsert") {
      const r = await CLOUD.rows.update(op.tableId, op.rowId,
        op.data, opts);
      if (!live()) stale();
      return r;
    }
    if (e && e.code === 409 && op.kind === "create") {
      const v = await opVerify(op, live);
      if (v === null) stale();   // cuenta cambio durante el get
      if (v === true) return {};
      if (v === "unknown") {     // fila ilegible: un reintento
        const r = await CLOUD.rows.create(op.tableId, op.rowId,
          op.data, opts);
        if (!live()) stale();
        return r;
      }
      throw new Error("409: la fila remota no es la esperada");
    }
    throw e;
  }
};
// cada request captura dueno+epoch: si la cuenta cambia durante un
// await, el resultado queda obsoleto — no confirma, no marca intentos
// ni errores, y el loop corta sin mandar mas requests del dueno viejo.
// La intencion persiste en el outbox de SU namespace y se reintenta
// (idempotente) cuando esa cuenta vuelva
const liveOwner = () => CLOUD.user && CLOUD.user.id;
const flushKey = () => (liveOwner() || "-") + "|" + PWStore.currentEpoch();
// guard completo: el dueno de CLOUD.user y el de PWStore deben coincidir
// (un estado CLOUD=userA + namespace B jamas es "vigente")
const ownedKey = key => key === flushKey()
  && !!liveOwner() && liveOwner() === PWStore.currentUser();
const _flushBody = async key => {
  const live = () => ownedKey(key);
  const tried = new Set();   // cada revision/op se intenta a lo sumo
                             // una vez por vuelo — nada de loop infinito
  for (;;) {
    if (!live()) return;                    // cambio de cuenta/epoch
    const owner = liveOwner();
    const op = OUTBOX.find(o => !tried.has(o)
      && (!o.uid || o.uid === owner));
    if (!op) return;
    tried.add(op);
    const mine = () => live() && OUTBOX.includes(op);
    try {
      await opRun(op, live);
      if (!mine()) continue;   // request viejo o op reemplazado:
                               // nada que confirmar; la intencion
                               // vigente sigue en la cola y drena abajo
      opAck(op);
    } catch (e) {
      if (e && e.stale) continue;   // vuelo obsoleto: sale arriba,
                                    // sin tocar intentos ni estado
      if (!mine()) continue;
      // 400/422 = validacion deterministica (tambien los CHECK de
      // Postgres llegan como 400 via PostgREST): el reintento jamas
      // pasaria — sale de la cola sin confirmar ni tocar snap
      if (e && (e.code === 400 || e.code === 422)) {
        const i = OUTBOX.indexOf(op);
        if (i >= 0) OUTBOX.splice(i, 1);
      } else op.attempts++;
      SYNC.err = String(e && e.message || e).slice(0, 80);
      saveOutbox();
    }
  }
};
// single-flight por dueno/epoch: una llamada mientras corre el vuelo
// de OTRA cuenta se encadena al terminar esa — jamas devuelve el
// resultado ajeno como propio
let _flushing = null;        // {key, promise}
const opFlush = () => {
  // namespace corrupto (outbox/snap/dominio ilegible): congelar el
  // sync de nube hasta la recuperacion explicita — jamas se sube ni
  // se pisa a ciegas sobre un estado que no pudimos leer
  if (PWStore.corruptBlocking()) return Promise.resolve(false);
  const key = flushKey();
  if (_flushing && _flushing.key === key) return _flushing.promise;
  const p = (_flushing ? _flushing.promise : Promise.resolve())
    .then(() => _flushBody(key), () => _flushBody(key));
  _flushing = { key, promise: p };
  const done = () => {
    if (_flushing && _flushing.promise === p) _flushing = null;
    if (typeof paintAcct === "function") paintAcct();
  };
  p.then(done, done);
  return p;
};
// rid propio de compra: 'r' + timestamp base36 + aleatorio base36 —
// cumple la regla de id (alfanumerico inicial, <=64) sin SDK
const ridOf = () => "r" + Date.now().toString(36)
  + Math.random().toString(36).slice(2, 10);
