# PriceWatch SV — notas para agentes

Monitor de precios PriceSmart SV + Siman. Serverless: GitHub Actions +
SQLite en cache + GitHub Pages + Supabase (solo datos de usuario).

## Comandos

```powershell
python scripts/build_site.py          # regenera docs/index.html + docs/data.json + docs/sw.js
python -m pytest tests                # tests (lógica de diff, logs, notify)
node --test tests/frontend/*.test.js  # tests JS del front (arranque, sync)
python -m ruff check scripts tests    # lint (config en ruff.toml)
python -m http.server -d docs 8080    # preview local del PWA (exige correr build_site antes)
```

## Layout

- `scripts/` — sweeps, notify, build_site (todo stdlib excepto pywebpush/Pillow)
- `docs/` — PWA: `scripts/template.html` es la fuente de `index.html`
  y `scripts/sw.template.js` la de `sw.js` (ambos generados);
  `js/` es fuente directa. `data.json` se genera en el build.
- `data/` — runtime: dbs/snapshots/jsonl viven en Actions cache, no en git
- `tests/` — pytest + `frontend/` (node:test); `conftest.py` pone
  `scripts/` en sys.path

## Convenciones

- Fechas siempre en GMT-6 (El Salvador), no UTC
- Estilo defensivo intencional: `except` amplio en parseo de datos
  externos, `open()` sin `with` — no "arreglar" por estilo
- `ruff.toml` restringe las reglas a E/F/W/I por lo anterior
- Nada se commitea desde CI: los workflows solo leen el repo
- Los `?v=` de los assets, el `VER` y el `CACHE` del SW los deriva
  `build_site` de un hash del contenido (`asset_version`, placeholder
  `__ASSET_V__`) — no hay número de shell que subir a mano
- La historia de precios vive en Supabase (`price_history`/`product_meta`,
  copia durable que reconcilia `scripts/history_store.py`); `prices.db`
  es solo el cache de trabajo del run

## Migración Appwrite -> Supabase (completada)

- Proyecto Supabase dedicado: ref `quqjslcvqkdqgkazkixv`, URL
  `https://quqjslcvqkdqgkazkixv.supabase.co`, MCP `supabase rg`
  (el token vive en la config global del usuario, jamás en el repo)
- Llave publicable (pública por diseño): `sb_publishable_eM0N9hvFn4eQv-AaWpVtIQ_gCMcOx5f`
- Esquema: `supabase/migrations/` (aplicado, RLS por dueño;
  `push_subs` solo permite INSERT anónimo)
- Front: `docs/js/sb_auth.js` (GoTrue REST) + `docs/js/cloud_rows.js`
  (PostgREST) cableados en `sync_*.js`/`app.js`; ya no hay SDK vendor.
  `sync.js` quedo partido en `sync_outbox.js` (CLOUD/outbox) +
  `sync_merge.js` (merge/syncAll) + `sync_account.js` (cuenta/UI) —
  cargados en ese orden comparten el scope lexico global
- Scripts: `common.py` habla PostgREST con `SUPABASE_URL` +
  `SUPABASE_SERVICE_KEY` (secret en Actions, jamás en el repo)
- El namespace local usa el UUID de Supabase: la data del namespace
  Appwrite viejo NO se migra; el primer login re-hidrata de la nube
- Validado en producción (2026-12-13): login teléfono y PC, altas/bajas
  y sync entre dispositivos; secret `APPWRITE_API_KEY` retirado. El
  proyecto Appwrite sigue intacto solo como respaldo (no se usa)
- Nunca guardar service keys ni tokens en el repo ni en memoria

## Herramientas y memoria MCP

- Al iniciar, comparar los MCP de la sesión con los configurados (incluidos
  los desactivados). Consultar las herramientas pertinentes y verificar el
  destino antes de operar. No pedir pasos manuales si se pueden ejecutar y
  verificar con herramientas autorizadas, MCP, CLI o scripts del proyecto.
- Leer `mcp_usage`, `current_status`, `next_steps` y decisiones relevantes
  con `search_nodes` o `read_graph` en `memory-project` (configuración local
  en `.devin/mcp_config.local.json`, archivo `.devin/memory.json` de este
  repo). Actualizar lo duradero al cerrar cada hito. No crear otro almacén
  ni usar la memoria global para datos de PriceWatch.
- Supabase: usar `supabase rg` y comprobar la referencia indicada en la
  sección de migración. No sustituirlo por `supabase`. Appwrite queda solo
  como respaldo; no usarlo en el flujo normal ni apagarlo automáticamente.
- GitHub Actions y Pages: usar `gh` para consultar ejecuciones y logs.
  Para verificar la PWA, usar Playwright con la vista previa local descrita
  en Comandos. Respetar las confirmaciones necesarias para cambios externos.
