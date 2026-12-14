// Observation policy, independent of rendering and account state.
// A reading is fresh when observed on the last sweep's date and the
// sweep itself lags the SV clock by at most LAG_OK days — the GH
// Actions cron runs hours late, so freshness is measured against the
// sweep date, never against "today".
const PWData = (() => {
  const DAY = 864e5;
  const LAG_OK = 1;
  const today = () => new Date(Date.now() - 6 * 3600e3)
    .toISOString().slice(0, 10);
  const isoDay = x => {
    if (typeof x !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return false;
    const t = Date.parse(x + "T00:00:00Z");
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === x;
  };
  const sourceDate = source => source === "siman"
    ? D.siman?.generated || ""
    : D.quality?.sources?.pricesmart?.observed_at || D.generated || "";
  const freshness = (observed, source, now = today()) => {
    if (!isoDay(observed) || !isoDay(source) || !isoDay(now)) return "unknown";
    if (Date.parse(now) < Date.parse(observed)
        || Date.parse(now) < Date.parse(source)) return "unknown";
    const lag = (Date.parse(now) - Date.parse(source)) / DAY;
    return observed === source && lag <= LAG_OK ? "fresh" : "stale";
  };
  // dias enteros entre la fecha del sweep y el reloj SV — el atraso
  // del cron, no la edad de la lectura
  const sweepLag = (source = "pricesmart", now = today()) => {
    const s = sourceDate(source);
    if (!isoDay(s) || !isoDay(now)) return null;
    return (Date.parse(now) - Date.parse(s)) / DAY;
  };
  const cents = n => Number.isSafeInteger(n) && n > 0 ? n : null;
  const stock = x => x === true || x === 1 ? "available"
    : x === false || x === 0 ? "unavailable" : "unknown";
  const product = (sku, club = null, now = today()) => {
    const rows = D.series?.[sku] || [], row = rows.at(-1);
    const meta = D.products?.[sku] || {};
    const source = sourceDate("pricesmart");
    let observed = meta.observed_at || row?.[0] || "", value = row?.[2];
    let current = meta.current !== false;
    if (club) {
      const detail = D.clubs?.[sku]?.[club];
      observed = detail?.observed_at || D.clubh?.[sku]?.[club]?.at(-1)?.[0] || "";
      value = detail?.in_stock;
      current = true; // A direct club observation has its own provenance.
    }
    const f = freshness(observed, source, now);
    const state = D.quality?.sources?.pricesmart?.ok === false ? "unknown"
      : f === "fresh" ? (current ? stock(value) : "stale") : f;
    const why = !club && state === "stale" && meta.current === false
      ? "delisted"
      : !club && state === "unknown" && !observed
        ? "nodata"
      : state === "stale" ? (observed === source ? "lag" : "missed")
      : "";
    return { state, why, observedAt: observed, sourceDate: source,
             priceCents: cents(row?.[1]) };
  };
  const siman = (item, now = today()) => {
    const source = sourceDate("siman"), observed = item.last || "";
    const f = freshness(observed, source, now);
    const value = item.ta ? item.ok : item.avail;
    return { state: D.quality?.sources?.siman?.ok === false ? "unknown"
      : f === "fresh"
      ? (item.current === false ? "stale" : stock(value)) : f,
      observedAt: observed, sourceDate: source,
      priceCents: cents(item.price_cents)
        ?? (Number.isFinite(item.p) ? cents(Math.round(item.p * 100)) : null) };
  };
  const buyable = (sku, club = null, now = today()) => {
    const p = product(sku, club, now);
    return p.state === "available" && p.priceCents != null;
  };
  const score = (sku, now = today()) => {
    const p = product(sku, null, now);
    if (p.state !== "available" || p.priceCents == null) return 0;
    // fuerza de la ganga la calcula el build (agg.score, schema 3);
    // payload viejo sin el campo = 0, nunca se recalcula localmente
    return (D.schema_version || 0) >= 3
      ? (D.agg?.[sku] || {}).score || 0 : 0;
  };
  const nextSweep = (now = Date.now()) => {
    const d = new Date(now);
    let next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 11, 17);
    if (next <= now) next += DAY;
    return new Date(next).toISOString();
  };
  const parseMoney = text => {
    const value = String(text).trim();
    if (!/^(?:\d+|\d*\.\d{1,2})$/.test(value)) return null;
    const [whole, fraction = ""] = value.split(".");
    const valueCents = Number(whole || 0) * 100
      + Number(fraction.padEnd(2, "0"));
    return Number.isSafeInteger(valueCents) && valueCents > 0
      && valueCents <= 99999999 ? valueCents : null;
  };
  // Quantity is represented by distinct unit rows, preserving the existing
  // cloud sku/paid/date schema. Callers assign a stable id to EVERY row.
  const purchaseRows = (lines, paidDate, now = today()) => {
    if (!isoDay(paidDate) || paidDate > now || !Array.isArray(lines) || !lines.length)
      throw new Error("Revisa la fecha y los articulos.");
    const result = [];
    for (const line of lines) {
      if (typeof line.sku !== "string" || !line.sku
          || !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99
          || !Number.isInteger(line.unitCents) || line.unitCents < 1
          || line.unitCents > 99999999)
        throw new Error("Revisa cantidades (1-99) y precios unitarios.");
      for (let n = 0; n < line.quantity; n++)
        result.push({ sku: line.sku, paid: line.unitCents / 100, date: paidDate });
    }
    return result;
  };
  return { today, sourceDate, freshness, sweepLag, product, siman,
    buyable, score, nextSweep, parseMoney, purchaseRows, LAG_OK };
})();
