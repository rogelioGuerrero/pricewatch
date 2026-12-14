# PriceWatch SV

Monitor del catálogo de PriceSmart El Salvador — detecta variaciones de
precio, ofertas y disponibilidad por club entre snapshots.

## Cómo funciona

```
daily.yml (cron diario 05:17 SV, un solo run secuencial)
  sweep.py                     → catálogo completo SV vía API interna
    ├─ br_discovery/getProductsByKeyword  (25 categorías raíz, 200/página)
    ├─ ct/getProduct (batch)              (stock por club de candidatos)
    ├─ data/snapshots/YYYY-MM-DD.json     (cache de Actions, no git)
    ├─ data/prices.db                     (historia SQLite, cache de Actions)
    └─ data/events.jsonl                  (bajo/subio/oferta/agotado/reaparecio/nuevo/salio;
                                            45 días, cache de Actions)
  sweep_siman.py               → radar Siman por búsquedas vigiladas
                                   (+ reintento tras pausa)
  data_health.py check         → integridad y frescura antes de promover
  build_site.py                → docs/ (index.html + data.json)
GitHub Pages                   → publicación como ARTEFACTO de Actions
                                   (upload-pages-artifact + deploy-pages;
                                   el bot ya no commitea nada al repo)
  notify.py                    → digest email + push (post-deploy
                                   verificado, solo si hay novedades)
Supabase                       → sync de Mi lista + compras + targets entre
                                   dispositivos (botón "cuenta" en la app)
                                   + copia durable de la historia de
                                   precios (price_history/product_meta:
                                   si el cache de Actions se evicta,
                                   prices.db se repuebla desde allí)
```

La historia remota se reconcilia en dos pasadas por corrida
(`history_store.reconcile`): restauración (solo inserta filas
faltantes en SQLite, sin escribir en Supabase) antes de indexar y
reconcile completo al final. Se copian
solo días ≥ `REAL_START = 2026-09-19` — el historial demo sembrado
(`seed_demo.py`) jamás sube — y los días cerrados ya verificados se
saltan vía checkpoint local (`history_sync_days`: digest de las filas
locales por URL; supuesto de **un solo escritor**: la app nunca edita
la historia remota, el día vigente siempre se re-verifica).

Nota: `prices.db`, `siman.db`, los snapshots y los logs de eventos **no
viajan en git** — viven en `actions/cache` (`pwdata-*`). Si el cache se
pierde, el run arranca en frío: el bootstrap del workflow rescata los
logs del último commit y no se generan eventos falsos.

Riesgo aceptado: `push_subs` permite INSERT anónimo (RLS: anon solo
puede insertar, nunca leer ni borrar) — cualquiera con el endpoint
puede registrar una suscripción basura; el impacto es solo recibir
mis pushes, no leer datos.

Las tablas de usuario viven en `supabase/migrations/` con RLS por
dueño (`user_id = auth.uid()`): cada usuario solo ve y edita sus
propias filas. Los scripts server-side usan la service key (bypassa
RLS) para leer todas las filas y podar `push_subs` muertas.

## Uso local

```powershell
python scripts/sweep.py        # sweep + diff + eventos + historia
python scripts/sweep.py --dry  # solo diff entre los 2 últimos snapshots
python scripts/build_site.py   # regenera el dashboard
python -m pytest tests         # tests de la lógica de diff/eventos
node --test tests/frontend/*.test.js  # tests JS: arranque del front + sync
python -m ruff check scripts tests   # lint (misma config que CI)
```

CI corre ruff + pytest + tests JS en cada push (`ci.yml`). Dependencias fijadas en
`requirements.txt`; `requirements-dev.txt` agrega pytest y ruff.

Ver `API-NOTES.md` para los endpoints descubiertos (no documentados).
