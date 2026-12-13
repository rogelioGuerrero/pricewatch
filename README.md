# PriceWatch SV

Monitor del catálogo de PriceSmart El Salvador — detecta variaciones de
precio, ofertas y disponibilidad por club entre snapshots.

## Cómo funciona

```
daily.yml (cron diario 6am SV, un solo run secuencial)
  sweep.py                     → catálogo completo SV vía API interna
    ├─ br_discovery/getProductsByKeyword  (25 categorías raíz, 200/página)
    ├─ ct/getProduct (batch)              (stock por club solo en eventos)
    ├─ data/snapshots/YYYY-MM-DD.json     (cache de Actions, no git)
    ├─ data/prices.db                     (historia SQLite, cache de Actions)
    └─ data/events.jsonl                  (bajo/subio/oferta/agotado/reaparecio/nuevo/salio;
                                            45 días, cache de Actions)
  sweep.py --stock-check       → stock por club de candidatos (se_agota)
  sweep_siman.py               → radar Siman por búsquedas vigiladas
  notify.py                    → digest email + push (solo si hay novedades)
  build_site.py                → docs/ (index.html ~11 KB + data.json)
GitHub Pages                   → publicación como ARTEFACTO de Actions
                                   (upload-pages-artifact + deploy-pages;
                                   el bot ya no commitea nada al repo)
Supabase                       → sync de Mi lista + compras + targets entre
                                   dispositivos (botón "cuenta" en la app)
                                   + copia durable de la historia de
                                   precios (price_history/product_meta:
                                   si el cache de Actions se evicta,
                                   prices.db se repuebla desde allí)
```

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
