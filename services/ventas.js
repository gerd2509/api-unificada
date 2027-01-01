// ─────────────────────────────────────────────────────────────────────────────
// ventas-service — Microservicio Leoncito
// Extraído de sheets-api (patrón strangler-fig). Maneja VENTAS y MARGEN DE VENTAS:
// carga de Excel → Postgres/Neon (misma BD y mismas tablas que usaba el monolito).
// Endpoints:
//   POST /ventas/import           (multipart "archivo")   → upsert por CodigoCV
//   POST /ventas/import/lote      ({headers, rows} JSON)  → upsert por partes (el navegador lee el Excel)
//   POST /ventas/import/fin                                → registra la carga
//   GET  /ventas/estado                                    → total + última carga
//   POST /primeras-cuotas/import/lote · /fin, GET /primeras-cuotas/estado → reemplazo por CodigoCV
//   GET  /ventas?anio=&mes=&sede=                          → filas para consumidores
//   POST /margen-ventas/import    (multipart "archivo")   → reemplazo por CodigoCV
//   GET  /margen-ventas/estado
//   GET  /margen-ventas?anio=&mes=&sede=
//   GET  /health
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
const express = require('express');
const compression = require('compression');
const multer = require('multer');
const XLSX = require('xlsx');
const { AsyncLocalStorage } = require('async_hooks');
const { aplicarSeguridad, leerCuerpo, esFotoNueva, esRutaFoto, crearRequireAuth, aplicarReglas } = require('./_security');
const { aplicarAlcance, filaPropia, cuerpoDeSuSede, carteraBD, compradoresBD, anioMes, normSede: claveSede, normDni } = require('./_alcance');

const app = express();
const PORT = process.env.PORT || 4003;

app.use(compression());   // gzip: comprime las respuestas JSON (5-10× menos bytes)
aplicarSeguridad(app);    // trust proxy + helmet + CORS restringido + rate limit general
app.use(crearRequireAuth());   // todas las rutas de este servicio exigen sesión
app.use(leerCuerpo('20mb'));
// Quién puede escribir (validado aquí, no en el navegador). Ningún asesor carga ni edita ventas.
aplicarReglas(app, [
  { rutas: ['/ventas/import', '/ventas-call/import', '/ventas-realzza/import', '/margen-ventas/import', '/primeras-cuotas/import',
            '/leads-kommo-call/import', '/leads-kommo-realzza/import', '/meta-sede', '/meta-tipo-base'], nivel: 'admin' },
  { rutas: ['/ventas-call', '/ventas-realzza', '/ventas-sedes'], nivel: 'jefatura', modulos: ['atribucion-call'] },
  { rutas: ['/metas-avance'], nivel: 'jefatura', modulos: ['avance-metas', 'avance-cartera'] },
  { rutas: ['/cartera-mensual'], nivel: 'jefatura', modulos: ['concrecion-cartera'] },
  { rutas: ['/leads-kommo-realzza'], nivel: 'jefatura', modulos: ['listado-kommo-realzza'] },
]);
// Qué puede LEER cada uno (ver _alcance.js). Un endpoint nuevo que no esté aquí responde 403
// a todos menos al administrador.
const CV_PROPIA = filaPropia('SELECT sede, vendedor AS asesor FROM ventas WHERE codigo_cv::text = ANY($1)');
const LEAD_PROPIO = { rz: true };
const metaDeSuSede = (clave, ctx) => String(clave || '').split(':').some(p => ctx.claves.some(k => claveSede(p) === k));
aplicarAlcance(app, [
  { ruta: '/health', modulos: ['*'], libre: true },
  // Ventas de las sedes. Con Avance de Cartera se suman las de los clientes de SU cartera que
  // compraron en otra sede (el cuadro las muestra como "cerradas en otra sede").
  { ruta: '/ventas', modulos: ['mi-panel', 'ventas-sedes', 'pizarra-metas', 'avance-cartera', 'tendencia-cartera', 'comparativo-cartera-ventas', 'concrecion-cartera', 'pago-bonos'],
    asesor: 'vendedor', sede: 'sede', dni: 'doc_identidad', identidad: 'vendedor' },
  { ruta: '/ventas/compras-previas', modulos: ['avance-cartera', 'tendencia-cartera'],
    antes: async (req, ctx) => {
      if (ctx.propio) return false;
      if (ctx.global) return;
      const [anio, mes] = anioMes(req), k = ctx.claves.join(',');
      const [a, b] = await Promise.all([carteraBD(k, anio, mes), compradoresBD(k, anio, mes)]);
      ctx.dnisSede = new Set([...a, ...b]);
    },
    forma: (d, ctx) => (ctx.global ? d : d.filter(x => ctx.dnisSede.has(normDni(x.dni)))) },
  { ruta: '/ventas/evolutivo', modulos: ['ventas-sedes'], sede: 'sede' },
  { ruta: '/ventas-call', modulos: ['mi-panel', 'ventas', 'avance-cartera', 'tendencia-cartera', 'embudos-gestion', 'seguimiento-135', 'maduracion-leads', 'ventas-comparativo',
      'comparativo-cartera-ventas', 'pago-bonos'],
    asesor: 'vendedor', sede: 'sede', dni: 'doc_identidad', identidad: 'vendedor', usaCC: true },
  { ruta: '/ventas-realzza', modulos: ['mi-panel', 'embudos-gestion', 'seguimiento-135', 'maduracion-leads', 'ventas-comparativo', 'comparativo-cartera-ventas', 'avance-cartera', 'tendencia-cartera', 'pago-bonos'],
    asesor: 'vendedor', sede: 'sede', identidad: 'vendedor' },
  { ruta: '/ventas-realzza/por-cc', modulos: ['mi-panel'], asesor: 'asesor_venta', sede: 'sede', identidad: 'cc', siempreMio: true, usaCC: true },
  { ruta: '/ventas-sedes/sueldo', modulos: ['mi-panel'], identidad: 'vendedor', siempreMio: true, libre: true },
  { ruta: ['/ventas-call/atribucion', '/ventas-call/buscar', '/ventas-realzza/atribucion', '/ventas-realzza/buscar', '/ventas-sedes/buscar'],
    modulos: ['atribucion-call'], asesor: 'vendedor', sede: 'sede' },
  { ruta: '/ventas-sedes/atribucion', modulos: ['atribucion-call', 'avance-metas', 'embudos-gestion'], asesor: 'vendedor', sede: 'sede' },
  { ruta: '/ventas-realzza/modulo', modulos: ['ventas-campo', 'listado-kommo-realzza', 'embudos-gestion', 'seguimiento-135', 'avance-metas', 'ventas-comparativo', 'pago-bonos', 'evaluacion-vendedor'],
    asesor: 'vendedor', sede: 'sede', cap: true },
  { ruta: '/ventas-realzza/motos-vendedor', modulos: ['evaluacion-vendedor'], tiendaCap: true, asesor: 'vendedor', cap: true,
    forma: (d, ctx, filtrar) => ({ ...d, rows: filtrar(d.rows) }) },
  { ruta: '/ventas-realzza/ventas-cliente', modulos: ['cierre'], asesor: 'vendedor', sede: 'sede',
    forma: (d, ctx, filtrar) => ({ ...d, rows: filtrar(d.rows) }) },
  { ruta: ['/ventas-realzza/motos-fuente', '/ventas-realzza/evolutivo'], modulos: ['ventas-campo'], tienda: 'tienda', libre: true },
  { ruta: '/meta-tipo-base', modulos: ['ventas-campo', 'avance-metas'], libre: true },
  { ruta: '/margen-ventas', modulos: ['ventas-sedes', 'ventas-campo', 'pizarra-metas'], asesor: 'vendedor', sede: 'sede' },
  { ruta: ['/avance-sedes', '/avance-vendedor'], modulos: ['avance-metas'], asesor: 'vendedor', sede: 'sede' },
  { ruta: '/metas-avance', modulos: ['avance-metas', 'avance-cartera', 'tendencia-cartera'],
    forma: (d, ctx) => (ctx.propio ? {} : ctx.global ? d
      : Object.fromEntries(Object.entries(d).filter(([k]) => metaDeSuSede(k, ctx) || /call-center/.test(k)))) },
  { ruta: ['/reporte-global', '/reporte-global-detalle', '/reporte-global-motos', '/margen-linea-sede'], modulos: ['reporte-global'], asesor: 'vendedor', sede: 'sede' },
  { ruta: '/margen-producto', modulos: ['ventas-x-tipo-producto'], asesor: 'vendedor', sede: 'sede' },
  { ruta: '/ventas-linea-asesor', modulos: ['ventas-linea', 'evolutivo-asesor'], asesor: 'asesor', cap: true,
    forma: (d, ctx, filtrar) => ({ ...d, rows: filtrar(d.rows) }) },
  { ruta: '/productos', modulos: ['logistica-registrar', 'logistica-entregas', 'logistica-calendario', 'logistica-despacho', 'logistica-rutas', 'logistica-inventario'], libre: true },
  { ruta: '/cartera-mensual/meses', modulos: ['concrecion-cartera'], libre: true },
  { ruta: ['/cartera-mensual', '/cartera-mensual/snapshot'], modulos: ['concrecion-cartera'], asesor: 'vendedor', sede: 'sede' },
  // Leads Kommo. Los de Realzza se acotan por tienda; los de Call no tienen sede.
  { ruta: ['/leads-kommo-realzza', '/leads-kommo-realzza/por-asesor'], modulos: ['maduracion-leads'], tienda: 'tienda', libre: true },
  { ruta: '/leads-kommo-realzza/detalle', modulos: ['embudos-gestion'], tienda: 'tienda', libre: true },
  { ruta: ['/leads-kommo-realzza/listado', '/leads-kommo-realzza/inicio-cuenta', '/leads-kommo-realzza/auditoria/lotes'], modulos: ['listado-kommo-realzza'], tienda: 'tienda', libre: true },
  { ruta: '/leads-kommo-realzza/sync-kommo/estado', modulos: ['listado-kommo-realzza'], libre: true },
  { ruta: '/leads-kommo-realzza/auditoria/lotes/:id', modulos: ['listado-kommo-realzza'], libre: true,
    antes: filaPropia('SELECT tienda AS sede FROM auditoria_kommo_lotes WHERE id::text = ANY($1)', LEAD_PROPIO) },
  { ruta: ['/leads-kommo-call', '/leads-kommo-call/por-asesor'], modulos: ['maduracion-leads'], libre: true },
  { ruta: '/leads-kommo-call/detalle', modulos: ['embudos-gestion'], forma: (d, ctx) => (ctx.global && !ctx.propio ? d : []) },
  // Escrituras: solo sobre ventas, metas y lotes de su sede; lo que toca a todas, solo jefatura general.
  { ruta: ['/ventas-call/:codigo', '/ventas-realzza/:codigo', '/ventas-sedes/:codigo'], metodo: 'PUT', modulos: ['atribucion-call'], antes: CV_PROPIA },
  { ruta: ['/ventas-call/cruzar', '/ventas-call/consolidar', '/ventas-realzza/cruzar', '/ventas-realzza/consolidar'], metodo: 'POST', modulos: ['atribucion-call'], soloGlobal: true },
  { ruta: '/ventas-sedes/cruzar', metodo: 'POST', modulos: ['atribucion-call'], antes: (req, ctx) => !ctx.propio && ctx.sedeOk(req.query.sede) },
  { ruta: '/metas-avance', metodo: 'PUT', modulos: ['avance-metas', 'avance-cartera'], antes: (req, ctx) => !ctx.propio && (ctx.global || metaDeSuSede(req.body?.clave, ctx)) },
  { ruta: '/cartera-mensual/import', metodo: 'POST', modulos: ['concrecion-cartera'], soloGlobal: true },
  { ruta: '/cartera-mensual/snapshot', metodo: 'POST', modulos: ['concrecion-cartera'], soloGlobal: true },
  { ruta: '/leads-kommo-realzza/auditoria/sortear', metodo: 'POST', modulos: ['listado-kommo-realzza'], antes: cuerpoDeSuSede('tienda', true) },
  { ruta: '/leads-kommo-realzza/auditoria/lotes/:id/sincronizar', metodo: 'POST', modulos: ['listado-kommo-realzza'],
    antes: filaPropia('SELECT tienda AS sede FROM auditoria_kommo_lotes WHERE id::text = ANY($1)', { rz: true, ids: (req) => [req.path.split('/')[4]] }) },
  ...['PUT', 'DELETE'].map(metodo => ({ ruta: '/leads-kommo-realzza/auditoria/leads/:id', metodo, modulos: ['listado-kommo-realzza'],
    antes: filaPropia('SELECT l.tienda AS sede FROM auditoria_kommo_leads k JOIN auditoria_kommo_lotes l ON l.id = k.lote_id WHERE k.id::text = ANY($1)', LEAD_PROPIO) })),
]);

// 🐘 PostgreSQL (Neon) — misma cadena que el monolito (variable DATABASE_URL).
const pgPool = require('./_db').pool;   // pool único compartido (ver _db.js)
const { cvsCambiados } = require('./_cambios');   // reemplazar solo los CV que cambiaron (Disk IO)
// Sin este listener, un cliente IDLE del pool al que Supabase le corta la conexión (muy
// normal, pasa solo) dispara un 'error' no manejado que TUMBA TODO EL PROCESO (Node trata
// un 'error' de EventEmitter sin listener como excepción no capturada) — se llevaba de paso
// TODOS los módulos, no solo ventas. Logueamos y seguimos; pg-pool reemplaza el cliente solo.
if (pgPool) pgPool.on('error', (err) => console.error('⚠️ pgPool (ventas) error en cliente idle:', err.message));

// 🗃️ Caché en memoria de queries de LECTURA pesadas (p. ej. /ventas trae ~16k filas
// del año, iguales para todos los usuarios). La 1ª petición va a Postgres/Supabase y
// las siguientes dentro del TTL se sirven de memoria → MENOS EGRESS de Supabase y
// respuestas más rápidas. Se invalida en cada escritura (import/consolidar/cruzar/PUT/
// metas). Bypass puntual con ?fresh=1. TTL por env (def. 5 min; con 60 s casi toda visita
// llegaba en frío: Ventas Realzza/año tardaba 20-40 s. Las escrituras limpian la caché igual).
const DB_CACHE_TTL_MS = parseInt(process.env.DB_CACHE_TTL_MS || '300000', 10);
const queryCache = new Map(); // key -> { ts, data }
function cacheGet(key) {
  const hit = queryCache.get(key);
  if (hit && (Date.now() - hit.ts) < DB_CACHE_TTL_MS) return hit.data;
  if (hit) queryCache.delete(key);   // expiró → libera memoria
  return null;
}
function cacheSet(key, data) {
  // Tope de entradas para no presionar la RAM del contenedor (Render). Map conserva
  // orden de inserción → borra la más antigua.
  if (queryCache.size >= 60) { const oldest = queryCache.keys().next().value; queryCache.delete(oldest); }
  queryCache.set(key, { ts: Date.now(), data });
  return data;
}
function cacheClear() { queryCache.clear(); }
// Sirve `key` desde caché o ejecuta `run()` (async) y lo cachea. `fresh` fuerza refresco.
async function cached(key, fresh, run) {
  if (!fresh) { const hit = cacheGet(key); if (hit !== null) return hit; }
  return cacheSet(key, await run());
}
// Invalida TODA la caché de lectura tras cualquier escritura exitosa (import/consolidar/
// cruzar/PUT/metas). Así una edición se refleja al instante, sin esperar el TTL. Simple y
// seguro: en el peor caso la siguiente lectura re-consulta la base.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  res.on('finish', () => { if (res.statusCode < 400) cacheClear(); });
  next();
});

// ⚡ Índices de expresión sobre el DNI normalizado. Los cruces de derivación (LATERAL
// con regexp_replace en /modulo, /atribucion y el GET genérico) sin índice tardaban ~40s;
// con ellos bajan a ~1s. Idempotente (IF NOT EXISTS) y tolerante a fallos (las tablas
// gestion_* las crea gestion-service; si aún no existen, se reintenta en el próximo boot).
async function ensurePerfIndexes() {
  if (!pgPool) return;
  const idx = [
    [`ix_gr_dni_norm`, `gestion_realzza`, `((regexp_replace(dni_cliente,'\\D','','g')))`],
    [`ix_gc_dni_norm`, `gestion_call`,    `((regexp_replace(dni_cliente,'\\D','','g')))`],
    [`ix_ventas_docid_norm`, `ventas`,     `((regexp_replace(doc_identidad,'\\D','','g')))`],
    // marca_temporal::date — mismo caso que ix_gestion_marca_dia/ix_ccs_marca_dia (gestion.js):
    // sin este índice de expresión, un filtro `marca_temporal::date >= $1 AND <= $2` (usado
    // por /gestion-call, /gestion-realzza con rango de fechas) hace Seq Scan completo de la
    // tabla en vez de Index Scan. Con más sedes (Piura/Lima) y más usuarios esto se agrava.
    [`ix_gc_marca_dia`,  `gestion_call`,    `((marca_temporal::date))`],
    [`ix_grz_marca_dia`, `gestion_realzza`, `((marca_temporal::date))`],
    // Filtro por vendedor (Mi Panel, ventas por canal): sin índice, `vendedor ILIKE $1`
    // recorría las ~270k ventas (2-5 s). Se filtra con UPPER(TRIM(vendedor)) = ... (exacto).
    [`ix_ventas_vend_up`, `ventas`, `((UPPER(TRIM(vendedor))))`],
    // `(anio_cv,mes_cv) = X OR (anio_af,mes_af) = X`: con este índice el OR se resuelve
    // con dos índices (BitmapOr) en vez de un Seq Scan de toda la tabla.
    [`ix_ventas_anio_mes_af`, `ventas`, `(anio_af, mes_af)`],
    // Índice PARCIAL de las ventas Realzza (~1,4 % de la tabla). `sede ILIKE '%REALZZA%'`
    // no puede usar un índice normal → cada consulta Realzza (módulo, evolutivo, atribución,
    // categorías) leía las 270k ventas (93 MB, ~2 s en frío). Postgres usa este índice cuando
    // la consulta repite EXACTAMENTE la condición `sede ILIKE '%REALZZA%'`. Se mantiene solo
    // en cada carga/upsert, como cualquier índice.
    [`ix_ventas_realzza`, `ventas`, `(anio_cv, mes_cv) WHERE sede ILIKE '%REALZZA%'`],
  ];
  for (const [name, tabla, expr] of idx) {
    try { await pgPool.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${tabla} ${expr}`); }
    catch (e) { console.error(`⚠️ ensurePerfIndexes ${name}:`, e.message); }
  }
}
ensurePerfIndexes();

// 📤 Subida de archivos en memoria (Excel). Límite 200 MB.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

// ── Helpers de parseo (tolera ñ/acentos y cabeceras alternativas) ────────────
function pickCol(row, ...keys) {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return null;
}
function toInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseInt(String(v).replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}
function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function toStr(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}
// Normaliza Fecha a 'YYYY-MM-DD' (Date, serial Excel, dd/mm/yyyy o ISO).
function toFechaISO(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !isNaN(v)) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  if (typeof v === 'number') {
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    if (!isNaN(d)) return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    return null;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  const d = new Date(s);
  if (!isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 💰 VENTAS (upsert por codigo_cv)
// ─────────────────────────────────────────────────────────────────────────────
const VENTAS_COLS = [
  'codigo_cv', 'dia_cv', 'mes_cv', 'anio_cv', 'cliente_venta', 'sede',
  'monto_consolidado', 'cuota_inicial', 'productos', 'cuotas', 'doc_identidad',
  'estado_venta', 'entidad', 'vendedor', 'tipo_credito', 'estado_tipo_producto',
  'tipo_cliente', 'dia_af', 'mes_af', 'anio_af',
];

// Columnas EXTRA de la consulta ampliada de AFECTACIONES (para la Generación de Base).
// Solo se escriben si el archivo trae esa cabecera: un Excel con la consulta de siempre
// no las borra. [columna BD, tipo SQL, conversor, cabeceras aceptadas].
const VENTAS_EXTRA = [
  ['codigo_ct',          'TEXT',          toStr,      ['CodigoCT']],
  ['contrato',           'TEXT',          toStr,      ['Contrato']],
  ['comprobante',        'TEXT',          toStr,      ['Comprobante']],
  ['local_venta',        'TEXT',          toStr,      ['Local']],
  ['clase_cliente',      'TEXT',          toStr,      ['ClaseCliente']],
  ['monto_contado',      'NUMERIC(14,2)', toNum,      ['MontoContado']],
  ['monto_cuota',        'NUMERIC(14,2)', toNum,      ['MontoDeCuota', 'MontoCuota']],
  ['cancelado',          'NUMERIC(14,2)', toNum,      ['Cancelado']],
  ['saldo',              'NUMERIC(14,2)', toNum,      ['Saldo']],
  ['fecha_ultima_cuota', 'DATE',          v => toFechaISO(v), ['FechaUltimaCuota']],
  ['fecha_ultimo_pago',  'DATE',          v => toFechaISO(v), ['FechaUltimoPago']],
  ['dias_atrasados',     'INTEGER',       toInt,      ['DiasAtrasados']],
  ['nro_cuotas_pagadas', 'INTEGER',       toInt,      ['NroCuotaspagadas', 'NroCuotasPagadas']],
  ['departamento',       'TEXT',          toStr,      ['Departamento']],
  ['provincia',          'TEXT',          toStr,      ['Provincia']],
  ['distrito',           'TEXT',          toStr,      ['Distrito']],
  ['zona',               'TEXT',          toStr,      ['Zona']],
  ['centro_poblado',     'TEXT',          toStr,      ['CentroPoblado']],
  ['tipo_via',           'TEXT',          toStr,      ['TipoVia']],
  ['nombre_via',         'TEXT',          toStr,      ['NombreVia']],
  ['numero_via',         'TEXT',          toStr,      ['NumeroVia']],
  ['tipo_zona',          'TEXT',          toStr,      ['TipoZona']],
  ['referencia',         'TEXT',          toStr,      ['Referencia']],
  ['telefono',           'TEXT',          toStr,      ['Telefono']],
  ['fax',                'TEXT',          toStr,      ['Fax']],
  ['movil',              'TEXT',          toStr,      ['Movil']],
  ['nextel',             'TEXT',          toStr,      ['Nextel']],
  ['referidos',          'TEXT',          toStr,      ['Referidos']],
  ['condicion_domicilio','TEXT',          toStr,      ['CondicionDomicilio']],
  ['situacion_laboral',  'TEXT',          toStr,      ['Situacionlaboral', 'SituacionLaboral']],
  ['estabilidad',        'TEXT',          toStr,      ['Estabilidad']],
  ['cme6',               'TEXT',          toStr,      ['CME6']],
  ['cme12',              'TEXT',          toStr,      ['CME12']],
  // Paso 3 de Generación de Base (hoja AFECTA del DniSeleccionador): correo y aval.
  ['email',              'TEXT',          toStr,      ['Email']],
  ['aval1',              'TEXT',          toStr,      ['Aval1']],
  ['relacion_aval1',     'TEXT',          toStr,      ['RelacionAval1']],
];
// Columnas que devuelve GET /ventas (las de siempre): las EXTRA no viajan a los módulos.
const VENTAS_SELECT = [...VENTAS_COLS, 'fecha_cv', 'fecha_af', 'updated_at', 'created_at', 'asesor_venta',
  'asesor_manual', 'atrib_contacto', 'atrib_tipo_cliente', 'atrib_tipo_base', 'atrib_extranjero',
  'atrib_fuente_sede', 'atrib_sede_manual'].join(', ');

let ventasSchemaLista = false;
// ¿La tabla ya tiene todas estas columnas? Se consulta el catálogo (no toma locks). Así el DDL
// (ALTER TABLE pide un lock exclusivo sobre `ventas`) solo corre cuando de verdad falta algo:
// si corría con una carga en curso chocaba con los upserts (deadlock en el arranque del
// 27-dic-2026) y cada bloque de la carga volvía a intentar el DDL y se quedaba esperando.
async function tieneColumnas(tabla, cols) {
  const { rows } = await pgPool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [tabla]);
  const hay = new Set(rows.map(r => r.column_name));
  return cols.every(c => hay.has(c));
}
async function ensureVentasSchema() {
  if (!pgPool || ventasSchemaLista) return;
  if (await tieneColumnas('ventas', ['codigo_cv', 'tipo_cliente', 'tipo_credito', ...VENTAS_EXTRA.map(e => e[0])])
      && await tieneColumnas('ventas_cargas', ['id'])) { ventasSchemaLista = true; return; }
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS ventas (
      codigo_cv            BIGINT       PRIMARY KEY,
      dia_cv               SMALLINT,
      mes_cv               SMALLINT,
      anio_cv              SMALLINT,
      cliente_venta        TEXT,
      sede                 TEXT,
      monto_consolidado    NUMERIC(14,2),
      cuota_inicial        NUMERIC(14,2),
      productos            TEXT,
      cuotas               INTEGER,
      doc_identidad        TEXT,
      estado_venta         TEXT,
      entidad              TEXT,
      vendedor             TEXT,
      tipo_credito         TEXT,
      estado_tipo_producto TEXT,
      tipo_cliente         TEXT,
      dia_af               SMALLINT,
      mes_af               SMALLINT,
      anio_af              SMALLINT,
      fecha_cv  DATE GENERATED ALWAYS AS (
                  make_date(NULLIF(anio_cv,0), NULLIF(mes_cv,0), NULLIF(dia_cv,0))) STORED,
      fecha_af  DATE GENERATED ALWAYS AS (
                  make_date(NULLIF(anio_af,0), NULLIF(mes_af,0), NULLIF(dia_af,0))) STORED,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_ventas_anio_mes ON ventas (anio_cv, mes_cv);
    CREATE INDEX IF NOT EXISTS ix_ventas_sede     ON ventas (sede);
    CREATE INDEX IF NOT EXISTS ix_ventas_fecha_cv ON ventas (fecha_cv);
    CREATE TABLE IF NOT EXISTS ventas_cargas (
      id           BIGSERIAL PRIMARY KEY,
      cargado_por  TEXT,
      archivo      TEXT,
      filas        INTEGER,
      insertados   INTEGER,
      actualizados INTEGER,
      creado_en    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Nueva columna del Excel de afectaciones: TipoCliente (no borra la tabla).
    ALTER TABLE ventas ADD COLUMN IF NOT EXISTS tipo_cliente TEXT;
    -- Migración: la columna se llamaba tipo_venta; la fuente real es TipoCredito.
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name='ventas' AND column_name='tipo_venta')
         AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name='ventas' AND column_name='tipo_credito')
      THEN ALTER TABLE ventas RENAME COLUMN tipo_venta TO tipo_credito; END IF;
    END $$;
    -- Consulta ampliada de AFECTACIONES (Generación de Base): columnas nuevas, vacías hasta
    -- que se suba un archivo que las traiga. Agregar columnas sin DEFAULT no reescribe la tabla.
    ${VENTAS_EXTRA.map(([c, t]) => `ALTER TABLE ventas ADD COLUMN IF NOT EXISTS ${c} ${t};`).join('\n    ')}
  `);
  ventasSchemaLista = true;
}
// Se ejecuta UNA sola vez al arrancar (igual que ensurePerfIndexes), en vez de esperar a la
// primera petición: este DDL (CREATE INDEX/ALTER TABLE, aunque sean IF NOT EXISTS) necesita
// un lock que choca con una carga de ventas en curso (que mantiene bloqueos varios minutos
// mientras hace upsert de miles de filas) — si eso pasa durante una petición real, el DDL
// se queda esperando el lock y termina cancelado por "statement timeout" (2 min), tumbando
// /ventas/import y /ventas/estado justo cuando el usuario está subiendo un archivo.
ensureVentasSchema().catch(e => console.error('⚠️ ensureVentasSchema inicial:', e.message));

// Convierte una fila cruda del Excel al arreglo ordenado según VENTAS_COLS.
function mapVentaRow(r) {
  const codigo = toInt(pickCol(r, 'CodigoCV', 'codigo_cv', 'CODIGOCV', 'Codigo CV'));
  if (codigo === null) return null;
  return [
    codigo,
    toInt(pickCol(r, 'DiaCV', 'dia_cv')),
    toInt(pickCol(r, 'MesCV', 'mes_cv')),
    toInt(pickCol(r, 'AñoCV', 'AnioCV', 'AnoCV', 'anio_cv')),
    toStr(pickCol(r, 'ClienteVenta', 'cliente_venta')),
    toStr(pickCol(r, 'Sede', 'sede')),
    toNum(pickCol(r, 'MontoConsolidado', 'monto_consolidado')),
    toNum(pickCol(r, 'CuotaInicial', 'cuota_inicial')),
    toStr(pickCol(r, 'Productos', 'productos')),
    toInt(pickCol(r, 'Cuotas', 'cuotas')),
    toStr(pickCol(r, 'DocIdentidad', 'doc_identidad')),
    toStr(pickCol(r, 'EstadoVenta', 'estado_venta')),
    toStr(pickCol(r, 'Entidad', 'entidad')),
    toStr(pickCol(r, 'Vendedor', 'vendedor')),
    toStr(pickCol(r, 'TipoCredito', 'TipoVenta', 'tipo_credito')),
    toStr(pickCol(r, 'EstadoTipoProducto', 'estado_tipo_producto')),
    toStr(pickCol(r, 'TipoCliente', 'tipo_cliente')),
    toInt(pickCol(r, 'DiaAF', 'dia_af')),
    toInt(pickCol(r, 'MesAF', 'mes_af')),
    toInt(pickCol(r, 'AñoAF', 'AnioAF', 'AnoAF', 'anio_af')),
  ];
}

// Cabeceras aceptadas de cada columna de VENTAS_COLS (mismo orden que mapVentaRow).
const VENTAS_BASE_KEYS = [
  ['CodigoCV', 'codigo_cv', 'CODIGOCV', 'Codigo CV'], ['DiaCV', 'dia_cv'], ['MesCV', 'mes_cv'],
  ['AñoCV', 'AnioCV', 'AnoCV', 'anio_cv'], ['ClienteVenta', 'cliente_venta'], ['Sede', 'sede'],
  ['MontoConsolidado', 'monto_consolidado'], ['CuotaInicial', 'cuota_inicial'], ['Productos', 'productos'],
  ['Cuotas', 'cuotas'], ['DocIdentidad', 'doc_identidad'], ['EstadoVenta', 'estado_venta'], ['Entidad', 'entidad'],
  ['Vendedor', 'vendedor'], ['TipoCredito', 'TipoVenta', 'tipo_credito'], ['EstadoTipoProducto', 'estado_tipo_producto'],
  ['TipoCliente', 'tipo_cliente'], ['DiaAF', 'dia_af'], ['MesAF', 'mes_af'], ['AñoAF', 'AnioAF', 'AnoAF', 'anio_af'],
];
// Qué columnas escribe una carga, según las cabeceras del archivo: SOLO las que trae.
// Si falta una (p. ej. DocIdentidad con otro nombre), se conserva lo que ya había en la BD
// en vez de pisarlo con vacío (pasó el 24-dic-2026: 162 mil ventas quedaron sin DNI).
function planDe(cabeceras) {
  const set = new Set(cabeceras);
  return {
    idx: VENTAS_BASE_KEYS.map((keys, i) => (i === 0 || keys.some(k => set.has(k)) ? i : -1)).filter(i => i >= 0),
    extras: VENTAS_EXTRA.filter(([, , , keys]) => keys.some(k => set.has(k))),
  };
}
// Valores de la fila en el orden del plan (columnas base presentes + EXTRA presentes).
function mapVentaRowExt(r, plan) {
  const base = mapVentaRow(r);
  if (!base) return null;
  return plan.idx.map(i => base[i]).concat(plan.extras.map(([, , conv, keys]) => conv(pickCol(r, ...keys))));
}
// Columnas BASE que faltan en el archivo (para avisar en la respuesta).
const faltantesDe = (plan) => VENTAS_COLS.filter((_, i) => !plan.idx.includes(i));

// Como las cargas ya no tocan las filas iguales, la "última actualización" es la más
// reciente entre la última fila cambiada y la última carga registrada.
function masReciente(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a) >= new Date(b) ? a : b;
}

async function upsertVentasChunk(client, chunk, plan) {
  const cols = plan.idx.map(i => VENTAS_COLS[i]).concat(plan.extras.map(e => e[0]));
  const set = cols.slice(1).map(c => `${c} = EXCLUDED.${c}`).join(', ') + ', updated_at = now()';
  const params = [];
  const tuples = chunk.map((row, i) => {
    const base = i * cols.length;
    params.push(...row);
    return '(' + cols.map((_, j) => `$${base + j + 1}`).join(',') + ')';
  });
  // Solo reescribe la fila si algún dato cambió: re-subir AFECTACIONES entero ya no
  // reescribe las ~100k ventas (eso agotaba el Disk IO de Supabase).
  const viejas = cols.slice(1).map(c => `ventas.${c}`).join(', ');
  const nuevas = cols.slice(1).map(c => `EXCLUDED.${c}`).join(', ');
  const sql = `INSERT INTO ventas (${cols.join(',')}) VALUES ${tuples.join(',')}
    ON CONFLICT (codigo_cv) DO UPDATE SET ${set}
    WHERE ROW(${viejas}) IS DISTINCT FROM ROW(${nuevas})
    RETURNING (xmax = 0) AS inserted`;
  const { rows } = await client.query(sql, params);
  let inserted = 0;
  for (const r of rows) if (r.inserted) inserted++;
  return { inserted, updated: rows.length - inserted, sinCambios: chunk.length - rows.length };
}

app.post('/ventas/import', upload.single('archivo'), async (req, res) => {
  if (!pgPool) {
    return res.status(500).json({ success: false, message: 'Base de datos no configurada (falta DATABASE_URL).' });
  }
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No se recibió archivo (campo "archivo").' });
  }
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const raw = XLSX.utils.sheet_to_json(ws, { defval: '' });

    // Dedupe por codigo_cv (la última ocurrencia gana). Evita el error de Postgres
    // "ON CONFLICT DO UPDATE cannot affect row a second time".
    const plan = planDe(raw.length ? Object.keys(raw[0]) : []);
    const byCode = new Map();
    for (const r of raw) {
      const m = mapVentaRowExt(r, plan);
      if (m) byCode.set(m[0], m);
    }
    const rows = Array.from(byCode.values());
    if (rows.length === 0) {
      return res.status(400).json({ success: false, message: 'El archivo no tiene filas válidas (falta la columna CodigoCV).' });
    }

    await ensureVentasSchema();
    const client = await pgPool.connect();
    let insertados = 0, actualizados = 0, sinCambios = 0;
    try {
      await client.query('BEGIN');
      const CHUNK = 1000;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const r = await upsertVentasChunk(client, rows.slice(i, i + CHUNK), plan);
        insertados += r.inserted;
        actualizados += r.updated;
        sinCambios += r.sinCambios;
      }
      await client.query(
        `INSERT INTO ventas_cargas (cargado_por, archivo, filas, insertados, actualizados)
         VALUES ($1,$2,$3,$4,$5)`,
        [toStr(req.body && req.body.cargado_por), req.file.originalname || null, rows.length, insertados, actualizados]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    res.json({ success: true, filas: rows.length, insertados, actualizados, sin_cambios: sinCambios, updated_at: new Date().toISOString() });
  } catch (error) {
    console.error('❌ Error en POST /ventas/import:', error);
    res.status(500).json({ success: false, message: 'No se pudo importar el archivo de ventas.' });
  }
});

// ── Carga POR PARTES: el navegador lee el Excel y manda bloques {headers, rows} ──────────
// El servidor (512 MB) no puede abrir un Excel de AFECTACIONES desde 2020 con todas las
// columnas; así solo procesa unos miles de filas a la vez, cada bloque en su transacción.
const LOTE_MAX = 6000;   // el navegador manda ≤2000 (ventas) o ~4500 (primeras cuotas, sin partir un CV)
// Convierte {headers, rows} (arreglos) en objetos {cabecera: valor}. null si viene mal.
function filasDeLote(body) {
  const headers = Array.isArray(body && body.headers) ? body.headers.map(h => String(h ?? '').trim()) : null;
  const rows = Array.isArray(body && body.rows) ? body.rows : null;
  if (!headers || !headers.length || !rows || rows.length > LOTE_MAX) return null;
  const objs = [];
  for (const fila of rows) {
    if (!Array.isArray(fila)) continue;
    const o = {};
    headers.forEach((h, i) => { if (h) o[h] = fila[i] ?? ''; });
    objs.push(o);
  }
  return { headers, objs };
}

app.post('/ventas/import/lote', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const lote = filasDeLote(req.body);
  if (!lote) return res.status(400).json({ success: false, message: `Bloque inválido (máximo ${LOTE_MAX} filas).` });
  try {
    const plan = planDe(lote.headers);
    const byCode = new Map();
    for (const r of lote.objs) { const m = mapVentaRowExt(r, plan); if (m) byCode.set(m[0], m); }
    const rows = Array.from(byCode.values());
    if (!rows.length) return res.json({ success: true, filas: 0, insertados: 0, actualizados: 0 });
    await ensureVentasSchema();
    const client = await pgPool.connect();
    let insertados = 0, actualizados = 0, sinCambios = 0;
    try {
      await client.query('BEGIN');
      for (let i = 0; i < rows.length; i += 1000) {
        const r = await upsertVentasChunk(client, rows.slice(i, i + 1000), plan);
        insertados += r.inserted; actualizados += r.updated; sinCambios += r.sinCambios;
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, filas: rows.length, insertados, actualizados, sin_cambios: sinCambios, extras: plan.extras.length, faltan: faltantesDe(plan) });
  } catch (e) {
    console.error('❌ POST /ventas/import/lote:', e);
    res.status(500).json({ success: false, message: 'No se pudo guardar un bloque de ventas.' });
  }
});

// Cierra una carga por partes: deja el registro en ventas_cargas (lo que muestra "Última carga").
app.post('/ventas/import/fin', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const b = req.body || {};
    await ensureVentasSchema();
    await pgPool.query(
      `INSERT INTO ventas_cargas (cargado_por, archivo, filas, insertados, actualizados) VALUES ($1,$2,$3,$4,$5)`,
      [toStr(b.cargado_por), toStr(b.archivo), toInt(b.filas) || 0, toInt(b.insertados) || 0, toInt(b.actualizados) || 0]);
    res.json({ success: true, updated_at: new Date().toISOString() });
  } catch (e) {
    console.error('❌ POST /ventas/import/fin:', e);
    res.status(500).json({ success: false, message: 'No se pudo registrar la carga.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🧾 PRIMERAS CUOTAS (cronograma de cuotas por CodigoCV) — Generación de Base.
// Fuente: vista excel_CuadroVentas_Afectaciones_Comportamiento_Primeras_Cuotas (9 columnas).
// Un CodigoCV tiene varias cuotas → carga = REEMPLAZO por CodigoCV (como el margen). El
// navegador agrupa las filas para que todas las cuotas de un CodigoCV vayan en el mismo bloque.
// ─────────────────────────────────────────────────────────────────────────────
// Tipo de cada columna de PC_COLS para comparar con lo guardado (ver _cambios.js).
const PC_TIPOS = ['int', 'int', 'num', 'num', 'num', 'date', 'num', 'date', 'text'];
const PC_COLS = ['codigo_cv', 'numero', 'capital', 'interes', 'monto_cuota', 'vencimiento',
  'monto_pagado', 'fecha_pago', 'estado_tipo_producto'];
let pcSchemaLista = false;
async function ensurePrimerasCuotasSchema() {
  if (!pgPool || pcSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS primeras_cuotas (
      id                   BIGSERIAL PRIMARY KEY,
      codigo_cv            BIGINT NOT NULL,
      numero               INTEGER,
      capital              NUMERIC(14,2),
      interes              NUMERIC(14,2),
      monto_cuota          NUMERIC(14,2),
      vencimiento          DATE,
      monto_pagado         NUMERIC(14,2),
      fecha_pago           DATE,
      estado_tipo_producto TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_primeras_cuotas_cv ON primeras_cuotas (codigo_cv);
    CREATE TABLE IF NOT EXISTS primeras_cuotas_cargas (
      id           BIGSERIAL PRIMARY KEY,
      cargado_por  TEXT,
      archivo      TEXT,
      filas        INTEGER,
      codigos      INTEGER,
      reemplazados INTEGER,
      creado_en    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  pcSchemaLista = true;
}
function mapPrimeraCuota(r) {
  const codigo = toInt(pickCol(r, 'CodigoCV', 'codigo_cv', 'CODIGOCV'));
  if (codigo === null) return null;
  return [
    codigo,
    toInt(pickCol(r, 'Numero', 'Número', 'numero')),
    toNum(pickCol(r, 'Capital', 'capital')),
    toNum(pickCol(r, 'Interes', 'Interés', 'interes')),
    toNum(pickCol(r, 'MontoCuota', 'monto_cuota')),
    toFechaISO(pickCol(r, 'Vencimiento', 'vencimiento')),
    toNum(pickCol(r, 'MontoPagado', 'monto_pagado')),
    toFechaISO(pickCol(r, 'FechaPago', 'fecha_pago')),
    toStr(pickCol(r, 'EstadoTipoProducto', 'estado_tipo_producto')),
  ];
}

app.post('/primeras-cuotas/import/lote', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const lote = filasDeLote(req.body);
  if (!lote) return res.status(400).json({ success: false, message: `Bloque inválido (máximo ${LOTE_MAX} filas).` });
  try {
    const rows = lote.objs.map(mapPrimeraCuota).filter(Boolean);
    if (!rows.length) return res.json({ success: true, filas: 0, codigos: 0, reemplazados: 0 });
    const codigos = Array.from(new Set(rows.map(r => r[0])));
    await ensurePrimerasCuotasSchema();
    const client = await pgPool.connect();
    let reemplazados = 0, sinCambios = 0;
    try {
      await client.query('BEGIN');
      // Solo se reemplazan los CV cuyas cuotas cambiaron (re-subir el mismo archivo ya no
      // borra y reinserta todo: eso gastaba el Disk IO de Supabase).
      const cambian = await cvsCambiados(client, 'primeras_cuotas', PC_COLS, PC_TIPOS, rows);
      const cvCambian = codigos.filter(cv => cambian.has(String(cv)));
      sinCambios = codigos.length - cvCambian.length;
      const aEscribir = rows.filter(r => cambian.has(String(r[0])));
      if (cvCambian.length) {
        const del = await client.query('DELETE FROM primeras_cuotas WHERE codigo_cv = ANY($1::bigint[])', [cvCambian]);
        reemplazados = del.rowCount;
      }
      for (let i = 0; i < aEscribir.length; i += 5000) {   // 9 cols × 5000 = 45k parámetros (< 65535)
        const chunk = aEscribir.slice(i, i + 5000), params = [];
        const tuples = chunk.map((row, k) => {
          params.push(...row);
          return '(' + PC_COLS.map((_, j) => `$${k * PC_COLS.length + j + 1}`).join(',') + ')';
        });
        await client.query(`INSERT INTO primeras_cuotas (${PC_COLS.join(',')}) VALUES ${tuples.join(',')}`, params);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, filas: rows.length, codigos: codigos.length, reemplazados, sin_cambios: sinCambios });
  } catch (e) {
    console.error('❌ POST /primeras-cuotas/import/lote:', e);
    res.status(500).json({ success: false, message: 'No se pudo guardar un bloque de primeras cuotas.' });
  }
});

app.post('/primeras-cuotas/import/fin', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const b = req.body || {};
    await ensurePrimerasCuotasSchema();
    await pgPool.query(
      `INSERT INTO primeras_cuotas_cargas (cargado_por, archivo, filas, codigos, reemplazados) VALUES ($1,$2,$3,$4,$5)`,
      [toStr(b.cargado_por), toStr(b.archivo), toInt(b.filas) || 0, toInt(b.codigos) || 0, toInt(b.reemplazados) || 0]);
    res.json({ success: true, updated_at: new Date().toISOString() });
  } catch (e) {
    console.error('❌ POST /primeras-cuotas/import/fin:', e);
    res.status(500).json({ success: false, message: 'No se pudo registrar la carga.' });
  }
});

app.get('/primeras-cuotas/estado', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensurePrimerasCuotasSchema();
    const { rows } = await pgPool.query('SELECT COUNT(*)::int AS total, MAX(created_at) AS updated_at FROM primeras_cuotas');
    const { rows: cargas } = await pgPool.query(
      'SELECT cargado_por, archivo, filas, codigos, reemplazados, creado_en FROM primeras_cuotas_cargas ORDER BY id DESC LIMIT 1');
    res.json({ success: true, total: rows[0].total, updated_at: rows[0].updated_at, ultimaCarga: cargas[0] || null });
  } catch (e) {
    console.error('❌ GET /primeras-cuotas/estado:', e);
    res.status(500).json({ success: false, message: 'No se pudo obtener el estado de primeras cuotas.' });
  }
});

app.get('/ventas/estado', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const { rows } = await pgPool.query('SELECT COUNT(*)::int AS total, MAX(updated_at) AS updated_at FROM ventas');
    const { rows: cargas } = await pgPool.query(
      'SELECT cargado_por, archivo, filas, insertados, actualizados, creado_en FROM ventas_cargas ORDER BY id DESC LIMIT 1'
    );
    res.json({ success: true, total: rows[0].total, updated_at: masReciente(rows[0].updated_at, cargas[0] && cargas[0].creado_en), ultimaCarga: cargas[0] || null });
  } catch (error) {
    console.error('❌ Error en GET /ventas/estado:', error);
    res.status(500).json({ success: false, message: 'No se pudo obtener el estado de ventas.' });
  }
});

// Sedes que NO son venta real: "INCAUTADOS - ..." (recuperos) y "OFICINA PRINCIPAL - ..."
// (registros administrativos). No cuentan en Ventas (Call / Realzza / Sedes), Atribución
// ni sueldo. `col` = columna sede (con su alias).
function sedeEsVenta(col = 'sede') {
  return `NOT (UPPER(COALESCE(${col}, '')) LIKE 'INCAUTADOS%' OR UPPER(COALESCE(${col}, '')) LIKE 'OFICINA PRINCIPAL%')`;
}

app.get('/ventas', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const cond = [sedeEsVenta('sede')];
    const params = [];
    const anio = req.query.anio ? parseInt(req.query.anio, 10) : null;
    const mes  = req.query.mes  ? parseInt(req.query.mes, 10)  : null;
    if (anio && mes) {
      // Trae ventas del mes por su fecha de venta (CV) Y las afectaciones (NC/INC)
      // cuya fecha de afectación (AF) cae en ese mes. Necesario para que las NC cuadren.
      params.push(anio); const pa = params.length;
      params.push(mes);  const pm = params.length;
      cond.push(`((anio_cv = $${pa} AND mes_cv = $${pm}) OR (anio_af = $${pa} AND mes_af = $${pm}))`);
    } else if (anio) {
      // Igual que con mes: las ventas del año Y las NC/incautaciones afectadas en el año. Sin
      // esto, una venta de diciembre anulada en enero no restaba en enero (se perdía al
      // cambiar de año). Quien lo consume filtra por fecha de venta / de afectación.
      params.push(anio);
      cond.push(`(anio_cv = $${params.length} OR anio_af = $${params.length})`);
    }
    if (req.query.sede) { params.push(`%${String(req.query.sede)}%`); cond.push(`sede ILIKE $${params.length}`); }
    // Filtro por CLAVES de sede normalizadas (Ventas Sedes: usuarios con sede fija piden
    // solo su(s) sede(s) → el server NO devuelve las 10 sedes del año → menos egress/payload).
    // Normaliza sede al mismo formato que el front (quita 'SEDE RELENOR', ñ→n, solo alfanum).
    if (req.query.sedekeys) {
      const keys = String(req.query.sedekeys).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (keys.length) { params.push(keys); cond.push(`regexp_replace(regexp_replace(lower(translate(sede,'ñÑ','nn')),'[^a-z0-9]','','g'),'^sederelenor','') = ANY($${params.length})`); }
    }
    // Filtro por vendedor (exacto, sin distinguir mayúsculas) → usado por "Mi Panel".
    if (req.query.vendedor) { params.push(String(req.query.vendedor).trim()); cond.push(`UPPER(TRIM(vendedor)) = UPPER($${params.length})`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    // ?campos=lite → solo las columnas que usa Ventas Sedes (el año completo con SELECT *
    // pesaba ~18 MB y tardaba 40 s+ en frío).
    const lite = String(req.query.campos || '') === 'lite';
    const cols = lite
      ? `codigo_cv, sede, vendedor, entidad, estado_venta, estado_tipo_producto, tipo_credito, productos, cliente_venta,
         doc_identidad, monto_consolidado, cuota_inicial, cuotas, anio_cv, mes_cv, dia_cv, anio_af, mes_af, dia_af, atrib_fuente_sede`
      : VENTAS_SELECT;   // las de siempre: las columnas EXTRA (Generación de Base) no viajan
    // ?refact=1 (y siempre en Mi Panel, que pide un vendedor): marca `es_refacturacion` para
    // contar operaciones/motos al cierre del mes sin pagar dos veces la re-venta.
    const conRefact = !!req.query.vendedor || String(req.query.refact || '') === '1';
    const key = `ventas|${lite ? 'lite' : ''}|${conRefact ? 'refact' : ''}|${anio}|${mes}|${req.query.sede || ''}|${req.query.sedekeys || ''}|${req.query.vendedor || ''}`;
    const rows = await cached(key, req.query.fresh, async () => {
      const filas = (await pgPool.query(
        `SELECT ${cols} FROM ventas ${where} ORDER BY fecha_cv DESC NULLS LAST, codigo_cv DESC`, params
      )).rows;
      return conRefact ? marcarRefacturaciones(filas) : filas;
    });
    res.json(rows);
  } catch (error) {
    console.error('❌ Error en GET /ventas:', error);
    res.status(500).json({ success: false, message: 'No se pudieron obtener las ventas.' });
  }
});

// GET /ventas/compras-previas?anio=&mes= — de los clientes que compraron en ese mes, los que
// YA tenían algún registro en `ventas` (afectaciones, cualquier sede y estado) ANTES del día 1
// del mes, con la fecha del último. Quien no sale aquí es cliente NUEVO de verdad (el
// TipoCliente del Excel marca como nuevos a muchos que ya habían comprado).
// DNI sin ceros a la izquierda. Devuelve [{dni, ultima}].
app.get('/ventas/compras-previas', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const anio = parseInt(req.query.anio, 10), mes = parseInt(req.query.mes, 10);
  if (!anio || !(mes >= 1 && mes <= 12)) return res.status(400).json({ success: false, message: 'anio y mes son obligatorios.' });
  try {
    const rows = await cached(`ventas-compras-previas|${anio}|${mes}`, req.query.fresh, async () => (await pgPool.query(`
      WITH h AS MATERIALIZED (
        SELECT fecha_cv, ltrim(regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g'), '0') AS dni
        FROM ventas WHERE fecha_cv < make_date($1,$2,1) + interval '1 month'
      ),
      m AS (SELECT DISTINCT dni FROM h WHERE dni <> '' AND fecha_cv >= make_date($1,$2,1))
      SELECT h.dni, to_char(MAX(h.fecha_cv),'YYYY-MM-DD') AS ultima
      FROM h JOIN m ON m.dni = h.dni
      WHERE h.fecha_cv < make_date($1,$2,1)
      GROUP BY h.dni`, [anio, mes])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas/compras-previas:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas/evolutivo — neto REAL mensual por SEDE (todos los meses/años) para el gráfico
// evolutivo de Ventas Sedes: el mes de la VENTA (CV) manda siempre su número real
// (congelado); la NC/incautación resta aparte en SU PROPIO mes de afectación (AF) — mismo
// mes → netea a 0, mes posterior → resta sola, sin tocar el mes de la venta.
// Devuelve [{sede, anio, mes, ventas, nc, inc, neto}].
app.get('/ventas/evolutivo', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const rows = await cached('ventas/evolutivo', req.query.fresh, async () => (await pgPool.query(`
      WITH ven AS (
        SELECT sede, anio_cv AS anio, mes_cv AS mes, SUM(monto_consolidado) AS monto FROM ventas
        WHERE monto_consolidado > 0 AND anio_cv IS NOT NULL AND mes_cv IS NOT NULL AND ${sedeEsVenta('sede')}
        GROUP BY sede, anio_cv, mes_cv
      ),
      ncnr AS (
        SELECT n.sede, n.anio_af AS anio, n.mes_af AS mes, SUM(n.monto_consolidado) AS monto FROM ventas n
        WHERE UPPER(COALESCE(n.estado_venta,'')) LIKE '%NOTA DE%' AND n.anio_af IS NOT NULL AND n.mes_af IS NOT NULL AND ${sedeEsVenta('n.sede')}
        GROUP BY n.sede, n.anio_af, n.mes_af
      ),
      inc AS (
        SELECT sede, anio_af AS anio, mes_af AS mes, SUM(monto_consolidado) AS monto FROM ventas
        WHERE UPPER(COALESCE(estado_venta,'')) LIKE '%INCAUTAC%' AND anio_af IS NOT NULL AND mes_af IS NOT NULL AND ${sedeEsVenta('sede')}
        GROUP BY sede, anio_af, mes_af
      ),
      claves AS (
        SELECT sede, anio, mes FROM ven
        UNION SELECT sede, anio, mes FROM ncnr
        UNION SELECT sede, anio, mes FROM inc
      )
      SELECT k.sede, k.anio, k.mes,
        ROUND(COALESCE(ven.monto,0))::int  AS ventas,
        ROUND(COALESCE(ncnr.monto,0))::int AS nc,
        ROUND(COALESCE(inc.monto,0))::int  AS inc,
        ROUND(COALESCE(ven.monto,0) - COALESCE(ncnr.monto,0) - COALESCE(inc.monto,0))::int AS neto
      FROM claves k
      LEFT JOIN ven  ON ven.sede  = k.sede AND ven.anio  = k.anio AND ven.mes  = k.mes
      LEFT JOIN ncnr ON ncnr.sede = k.sede AND ncnr.anio = k.anio AND ncnr.mes = k.mes
      LEFT JOIN inc  ON inc.sede  = k.sede AND inc.anio  = k.anio AND inc.mes  = k.mes
      WHERE k.anio > 0 AND k.mes > 0
      ORDER BY k.anio, k.mes`)).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas/evolutivo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🏷️  VENTAS POR CANAL — Call y Realzza (evolutivo propio, tablas separadas)
// Cada canal tiene su tabla, su carga y su ESQUEMA propio (los Excel difieren):
//   POST /ventas-call/import    · GET /ventas-call/estado    · GET /ventas-call
//   POST /ventas-realzza/import · GET /ventas-realzza/estado · GET /ventas-realzza
// Call    → Excel propio (CodigoCV, FECHAVENTA, Sede, MontoConsolidado, CuotaInicial,
//           Productos, Cuotas, DocIdentidad, TipoVenta, AsesorVenta, EstadoVenta,
//           TipoBase, TipoCliente, Entidad). La identidad del asesor es AsesorVenta =
//           el CÓDIGO CC (→ columna `vendedor`). No hay fecha de afectación separada:
//           AF = fecha de venta. Mi Panel del asesor lee siempre de aquí.
// Realzza → Excel de afectaciones (igual que `ventas`): el "vendedor" es la sede y
//           las NC/refacturaciones se aplican por fecha de afectación (mes_af/anio_af).
//           El GET con anio+mes trae ventas del mes (CV) ∪ afectaciones (AF) del mes.
// ─────────────────────────────────────────────────────────────────────────────

// Mapeo del Excel de Ventas Call. AsesorVenta → vendedor (código CC). FECHAVENTA
// se descompone en dia/mes/anio y se replica en AF (Call no tiene afectación aparte).
const CALL_COLS = [
  'codigo_cv', 'dia_cv', 'mes_cv', 'anio_cv', 'sede', 'monto_consolidado', 'cuota_inicial',
  'productos', 'cuotas', 'doc_identidad', 'tipo_credito', 'vendedor', 'estado_venta',
  'dni_txt', 'contacto', 'tipo_base', 'tipo_cliente', 'entidad', 'dia_af', 'mes_af', 'anio_af',
];
function mapVentaCallRow(r) {
  const codigo = toInt(pickCol(r, 'IDVENTA', 'CodigoCV', 'codigo_cv', 'CODIGOCV', 'Codigo CV'));
  if (codigo === null) return null;
  const iso = toFechaISO(pickCol(r, 'FECHAVENTA', 'FechaVenta', 'Fecha Venta', 'FECHA VENTA', 'fecha_venta'));
  let y = null, m = null, d = null;
  if (iso) { const p = iso.split('-'); y = +p[0]; m = +p[1]; d = +p[2]; }
  return [
    codigo, d, m, y,
    toStr(pickCol(r, 'Sede', 'sede')),
    toNum(pickCol(r, 'MontoConsolidado', 'monto_consolidado')),
    toNum(pickCol(r, 'CuotaInicial', 'CuotaIinicial', 'cuota_inicial')),
    toStr(pickCol(r, 'Productos', 'productos')),
    toInt(pickCol(r, 'Cuotas', 'cuotas')),
    toStr(pickCol(r, 'DocIdentidad', 'doc_identidad')),
    toStr(pickCol(r, 'TipoVenta', 'TipoCredito', 'tipo_credito')),
    toStr(pickCol(r, 'AsesorVenta', 'asesor_venta', 'vendedor')),   // → código CC
    toStr(pickCol(r, 'EstadoVenta', 'estado_venta')),
    toStr(pickCol(r, 'DNITXT', 'DNITxt', 'dni_txt')),
    toStr(pickCol(r, 'CONTACTO', 'Contacto', 'contacto')),
    toStr(pickCol(r, 'TipoBase', 'tipo_base')),
    toStr(pickCol(r, 'TipoCliente', 'tipo_cliente')),
    toStr(pickCol(r, 'Entidad', 'entidad')),
    d, m, y,   // AF = fecha de venta (Call no tiene afectación separada)
  ];
}

// Mapeo del Excel de Ventas Realzza. La identidad es VENDEDOR (se compara con los
// asesores Realzza registrados). También trae "Asesor Venta" (se guarda aparte).
// Sin fecha de afectación separada: AF = fecha de venta (las NC restan en su mes).
const REALZZA_COLS = [
  'codigo_cv', 'dia_cv', 'mes_cv', 'anio_cv', 'sede', 'monto_consolidado', 'cuota_inicial',
  'doc_identidad', 'productos', 'cuotas', 'estado_venta', 'asesor_venta', 'vendedor', 'entidad',
  'tipo_base', 'tipo_credito', 'tipo_producto', 'dia_af', 'mes_af', 'anio_af',
];
function mapVentaRealzzaRow(r) {
  const codigo = toInt(pickCol(r, 'CodigoCV', 'codigo_cv', 'CODIGOCV', 'Codigo CV'));
  if (codigo === null) return null;
  const iso = toFechaISO(pickCol(r, 'FECHAVENTA', 'FechaVenta', 'Fecha Venta', 'FECHA VENTA', 'fecha_venta'));
  let y = null, m = null, d = null;
  if (iso) { const p = iso.split('-'); y = +p[0]; m = +p[1]; d = +p[2]; }
  return [
    codigo, d, m, y,
    toStr(pickCol(r, 'SEDE', 'Sede', 'sede')),
    toNum(pickCol(r, 'MONTO CONSOLIDADO', 'MontoConsolidado', 'monto_consolidado')),
    toNum(pickCol(r, 'CUOTA INICIAL', 'CuotaInicial', 'cuota_inicial')),
    toStr(pickCol(r, 'DNI CLIENTE', 'DocIdentidad', 'DNI', 'doc_identidad')),
    toStr(pickCol(r, 'PRODUCTOS', 'Productos', 'productos')),
    toInt(pickCol(r, 'Nº CUOTAS', 'N° CUOTAS', 'Nro Cuotas', 'Cuotas', 'cuotas')),
    toStr(pickCol(r, 'ESTADO VENTA', 'EstadoVenta', 'estado_venta')),
    toStr(pickCol(r, 'Asesor Venta', 'AsesorVenta', 'asesor_venta')),
    toStr(pickCol(r, 'VENDEDOR', 'Vendedor', 'vendedor')),   // ← identidad Realzza
    toStr(pickCol(r, 'ENTIDAD', 'Entidad', 'entidad')),
    toStr(pickCol(r, 'TipoBase', 'TIPO BASE', 'tipo_base')),
    toStr(pickCol(r, 'TipoCredito', 'TipoVenta', 'TIPO CREDITO', 'tipo_credito')),
    toStr(pickCol(r, 'TipoProducto', 'TIPO PRODUCTO', 'tipo_producto')),
    d, m, y,   // AF = fecha de venta (Realzza no tiene afectación separada en el Excel)
  ];
}

// SET del UPSERT a partir de la lista de columnas (todas menos la PK).
const setDe = (cols) => cols.slice(1).map(c => `${c} = EXCLUDED.${c}`).join(', ') + ', updated_at = now()';

const CANALES = {
  call: {
    tabla: 'ventas_call', cargas: 'ventas_call_cargas',
    cols: CALL_COLS, mapper: mapVentaCallRow, set: setDe(CALL_COLS),
    ddl: (t) => `
      CREATE TABLE IF NOT EXISTS ${t} (
        codigo_cv         BIGINT PRIMARY KEY,
        dia_cv SMALLINT, mes_cv SMALLINT, anio_cv SMALLINT,
        sede TEXT, monto_consolidado NUMERIC(14,2), cuota_inicial NUMERIC(14,2),
        productos TEXT, cuotas INTEGER, doc_identidad TEXT, tipo_credito TEXT,
        vendedor TEXT, estado_venta TEXT, dni_txt TEXT, contacto TEXT,
        tipo_base TEXT, tipo_cliente TEXT, entidad TEXT,
        dia_af SMALLINT, mes_af SMALLINT, anio_af SMALLINT,
        fecha_cv DATE GENERATED ALWAYS AS (make_date(NULLIF(anio_cv,0),NULLIF(mes_cv,0),NULLIF(dia_cv,0))) STORED,
        fecha_af DATE GENERATED ALWAYS AS (make_date(NULLIF(anio_af,0),NULLIF(mes_af,0),NULLIF(dia_af,0))) STORED,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_${t}_anio_mes ON ${t} (anio_cv, mes_cv);
      CREATE INDEX IF NOT EXISTS ix_${t}_vendedor ON ${t} (vendedor);
      CREATE INDEX IF NOT EXISTS ix_${t}_sede     ON ${t} (sede);`,
  },
  realzza: {
    tabla: 'ventas_realzza', cargas: 'ventas_realzza_cargas',
    cols: REALZZA_COLS, mapper: mapVentaRealzzaRow, set: setDe(REALZZA_COLS),
    joinAfect: true,   // cruza con `ventas` (afectaciones) por CodigoCV para AF real

    ddl: (t) => `
      CREATE TABLE IF NOT EXISTS ${t} (
        codigo_cv         BIGINT PRIMARY KEY,
        dia_cv SMALLINT, mes_cv SMALLINT, anio_cv SMALLINT,
        sede TEXT, monto_consolidado NUMERIC(14,2), cuota_inicial NUMERIC(14,2),
        doc_identidad TEXT, productos TEXT, cuotas INTEGER, estado_venta TEXT,
        asesor_venta TEXT, vendedor TEXT, entidad TEXT, tipo_base TEXT,
        tipo_credito TEXT, tipo_producto TEXT,
        dia_af SMALLINT, mes_af SMALLINT, anio_af SMALLINT,
        fecha_cv DATE GENERATED ALWAYS AS (make_date(NULLIF(anio_cv,0),NULLIF(mes_cv,0),NULLIF(dia_cv,0))) STORED,
        fecha_af DATE GENERATED ALWAYS AS (make_date(NULLIF(anio_af,0),NULLIF(mes_af,0),NULLIF(dia_af,0))) STORED,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ix_${t}_anio_mes ON ${t} (anio_cv, mes_cv);
      CREATE INDEX IF NOT EXISTS ix_${t}_vendedor ON ${t} (vendedor);
      CREATE INDEX IF NOT EXISTS ix_${t}_sede     ON ${t} (sede);`,
  },
};
const canalSchemaLista = {};
async function ensureCanalSchema(canal) {
  const c = CANALES[canal];
  if (!pgPool || !c || canalSchemaLista[canal]) return;
  await pgPool.query(`
    ${c.ddl(c.tabla)}
    CREATE TABLE IF NOT EXISTS ${c.cargas} (
      id           BIGSERIAL PRIMARY KEY,
      cargado_por  TEXT,
      archivo      TEXT,
      filas        INTEGER,
      insertados   INTEGER,
      actualizados INTEGER,
      creado_en    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Tablas creadas antes de que existiera la columna: la agrega sin recrear la tabla.
  await pgPool.query(`ALTER TABLE ${c.tabla} ADD COLUMN IF NOT EXISTS tipo_producto TEXT`);
  // Marca de venta "sin derivación" (ago-2026+): suma al global pero NO al asesor.
  await pgPool.query(`ALTER TABLE ${c.tabla} ADD COLUMN IF NOT EXISTS sin_derivacion BOOLEAN NOT NULL DEFAULT false`);
  // Marca manual "extranjero": una venta sin derivación marcada SÍ cuenta al vendedor.
  await pgPool.query(`ALTER TABLE ${c.tabla} ADD COLUMN IF NOT EXISTS extranjero BOOLEAN NOT NULL DEFAULT false`);
  // Fila atribuida a mano (se copia de ventas.asesor_manual al consolidar). Sirve para que
  // una venta con DNI vacío (RUC/empresa) atribuida manualmente SÍ cuente al vendedor.
  await pgPool.query(`ALTER TABLE ${c.tabla} ADD COLUMN IF NOT EXISTS asesor_manual BOOLEAN NOT NULL DEFAULT false`);
  canalSchemaLista[canal] = true;
}

async function upsertCanalChunk(client, c, chunk) {
  const params = [];
  const tuples = chunk.map((row, i) => {
    const base = i * c.cols.length;
    params.push(...row);
    return '(' + c.cols.map((_, j) => `$${base + j + 1}`).join(',') + ')';
  });
  // Igual que ventas: no reescribe las filas que llegan idénticas.
  const viejas = c.cols.slice(1).map(k => `${c.tabla}.${k}`).join(', ');
  const nuevas = c.cols.slice(1).map(k => `EXCLUDED.${k}`).join(', ');
  const sql = `INSERT INTO ${c.tabla} (${c.cols.join(',')}) VALUES ${tuples.join(',')}
    ON CONFLICT (codigo_cv) DO UPDATE SET ${c.set}
    WHERE ROW(${viejas}) IS DISTINCT FROM ROW(${nuevas})
    RETURNING (xmax = 0) AS inserted`;
  const { rows } = await client.query(sql, params);
  let inserted = 0;
  for (const r of rows) if (r.inserted) inserted++;
  return { inserted, updated: rows.length - inserted, sinCambios: chunk.length - rows.length };
}

function registrarCanal(canal, ruta) {
  const c = CANALES[canal];

  app.post(`/${ruta}/import`, upload.single('archivo'), async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada (falta DATABASE_URL).' });
    if (!req.file) return res.status(400).json({ success: false, message: 'No se recibió archivo (campo "archivo").' });
    try {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const raw = XLSX.utils.sheet_to_json(ws, { defval: '' });
      const byCode = new Map();
      for (const r of raw) { const m = c.mapper(r); if (m) byCode.set(m[0], m); }
      const rows = Array.from(byCode.values());
      if (rows.length === 0) return res.status(400).json({ success: false, message: 'El archivo no tiene filas válidas (falta la columna CodigoCV).' });

      await ensureCanalSchema(canal);
      const client = await pgPool.connect();
      let insertados = 0, actualizados = 0;
      try {
        await client.query('BEGIN');
        const CHUNK = 1000;
        for (let i = 0; i < rows.length; i += CHUNK) {
          const r = await upsertCanalChunk(client, c, rows.slice(i, i + CHUNK));
          insertados += r.inserted; actualizados += r.updated;
        }
        await client.query(
          `INSERT INTO ${c.cargas} (cargado_por, archivo, filas, insertados, actualizados) VALUES ($1,$2,$3,$4,$5)`,
          [toStr(req.body && req.body.cargado_por), req.file.originalname || null, rows.length, insertados, actualizados]
        );
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }

      res.json({ success: true, filas: rows.length, insertados, actualizados, updated_at: new Date().toISOString() });
    } catch (error) {
      console.error(`❌ Error en POST /${ruta}/import:`, error);
      res.status(500).json({ success: false, message: 'No se pudo importar el archivo.' });
    }
  });

  app.get(`/${ruta}/estado`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureCanalSchema(canal);
      const { rows } = await pgPool.query(`SELECT COUNT(*)::int AS total, MAX(updated_at) AS updated_at FROM ${c.tabla}`);
      const { rows: cargas } = await pgPool.query(
        `SELECT cargado_por, archivo, filas, insertados, actualizados, creado_en FROM ${c.cargas} ORDER BY id DESC LIMIT 1`
      );
      res.json({ success: true, total: rows[0].total, updated_at: masReciente(rows[0].updated_at, cargas[0] && cargas[0].creado_en), ultimaCarga: cargas[0] || null });
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}/estado:`, error);
      res.status(500).json({ success: false, message: 'No se pudo obtener el estado.' });
    }
  });

  app.get(`/${ruta}`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureCanalSchema(canal);
      // Realzza: superpone la AFECTACIÓN autoritativa (tabla `ventas`, con dia/mes/anio_af
      // reales) sobre cada venta cruzando por CodigoCV. Así el estado y la fecha de
      // afectación (NC/refacturación/incautación) no dependen solo del Excel Realzza,
      // y el monto real por mes queda exacto (la NC resta en su mes de afectación real).
      const j = !!c.joinAfect;
      // Realzza (joinAfect): la fuente base es `ventas` (sede REALZZA STORE) — IGUAL que el
      // módulo (/modulo). Así Mi Panel muestra TODAS las ventas atribuidas del vendedor
      // aunque aún no se haya importado el Excel de ventas_realzza de ese mes. Se enriquece
      // con ventas_realzza (r) para tipo_base/asesor/extranjero cuando existe.
      const px = j ? 'v.' : '';                          // prefijo de columnas base
      const afA = j ? 'v.anio_af' : 'anio_af';
      const afM = j ? 'v.mes_af'  : 'mes_af';
      const vendCol = j ? 'v.vendedor' : `${px}vendedor`;
      const cond = [sedeEsVenta(`${px}sede`)], params = [];
      if (j) cond.push(`v.sede ILIKE '%REALZZA%'`);      // solo tienda Realzza
      const anio = req.query.anio ? parseInt(req.query.anio, 10) : null;
      const mes  = req.query.mes  ? parseInt(req.query.mes, 10)  : null;
      if (anio && mes) {
        params.push(anio); const pa = params.length;
        params.push(mes);  const pm = params.length;
        cond.push(`((${px}anio_cv = $${pa} AND ${px}mes_cv = $${pm}) OR (${afA} = $${pa} AND ${afM} = $${pm}))`);
      } else if (anio) { params.push(anio); cond.push(`${px}anio_cv = $${params.length}`); }
      if (req.query.sede)     { params.push(`%${String(req.query.sede)}%`); cond.push(`${px}sede ILIKE $${params.length}`); }
      if (req.query.vendedor) { params.push(String(req.query.vendedor).trim()); cond.push(`UPPER(TRIM(${vendCol})) = UPPER($${params.length})`); }
      const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';

      // Realzza (joinAfect): sin_derivacion y tipo_base se calculan EN VIVO cruzando
      // gestion_realzza/gestion_call (igual que /modulo y Atribución), NO desde la
      // columna congelada de ventas_realzza (queda vacía hasta que se "Cruza").
      let withClause = '';
      let derivLateral = '';
      let sinDerivExpr = 'r.sin_derivacion';
      let tipoBaseExpr = `NULLIF(r.tipo_base,'')`;
      if (j) {
        params.push(DERIV_MOTIVOS_RZ); const pmotRz = params.length;
        params.push(DERIV_MOTIVOS); const pmotCall = params.length;
        withClause = `WITH ${MAPA_SQL_CALL_ACTIVO} `;
        derivLateral = `
           LEFT JOIN LATERAL (
             SELECT gr.marca_temporal, gr.tipo_base FROM gestion_realzza gr
             WHERE regexp_replace(gr.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
               AND gr.motivo_interes = ANY($${pmotRz})
               AND gr.marca_temporal::date <= v.fecha_cv
               AND v.fecha_cv - gr.marca_temporal::date <= 31
             ORDER BY gr.marca_temporal DESC LIMIT 1
           ) grz ON true
           LEFT JOIN LATERAL (
             SELECT gc.asesor_contact FROM gestion_call gc
             WHERE regexp_replace(gc.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
               AND gc.motivo_interes = ANY($${pmotCall})
               AND gc.marca_temporal::date <= v.fecha_cv
               AND v.fecha_cv - gc.marca_temporal::date <= 31
             ORDER BY gc.marca_temporal DESC LIMIT 1
           ) g ON true
           LEFT JOIN mapa m ON UPPER(TRIM(g.asesor_contact)) = m.nombre`;
        sinDerivExpr = '(grz.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8)))';
        tipoBaseExpr = `COALESCE(NULLIF(r.tipo_base,''),
                  CASE WHEN m.cc IS NOT NULL AND UPPER(COALESCE(v.vendedor,'')) NOT LIKE '%BERNAL BAZAN BRENDA%' AND UPPER(TRIM(g.asesor_contact)) <> UPPER(TRIM(COALESCE(v.vendedor,''))) THEN 'CALL' END,
                  NULLIF(grz.tipo_base,''))`;
      }

      const sql = j
        ? `${withClause}SELECT v.codigo_cv, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
                  v.doc_identidad, v.productos, v.cuotas, COALESCE(r.asesor_venta, v.asesor_venta) AS asesor_venta,
                  v.vendedor, v.entidad, ${tipoBaseExpr} AS tipo_base, v.tipo_credito,
                  COALESCE(r.tipo_producto, v.estado_tipo_producto) AS tipo_producto,
                  ${sinDerivExpr} AS sin_derivacion, COALESCE(r.extranjero, false) AS extranjero,
                  COALESCE(r.asesor_manual, false) AS asesor_manual, v.fecha_cv,
                  v.estado_venta AS estado_venta, v.dia_af AS dia_af, v.mes_af AS mes_af, v.anio_af AS anio_af,
                  make_date(NULLIF(v.anio_af,0), NULLIF(v.mes_af,0), NULLIF(v.dia_af,0)) AS fecha_af
           FROM ventas v
           LEFT JOIN ventas_realzza r ON r.codigo_cv = v.codigo_cv${derivLateral}
           ${where}
           ORDER BY v.fecha_cv DESC NULLS LAST, v.codigo_cv DESC`
        : `SELECT * FROM ${c.tabla} ${where} ORDER BY fecha_cv DESC NULLS LAST, codigo_cv DESC`;

      const key = `${ruta}|${req.query.anio || ''}|${req.query.mes || ''}|${req.query.sede || ''}|${req.query.vendedor || ''}`;
      const rows = await cached(key, req.query.fresh, async () => {
        const filas = (await pgPool.query(sql, params)).rows;
        return j ? marcarRefacturaciones(filas) : filas;   // Realzza: ver marcarRefacturaciones
      });
      res.json(rows);
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}:`, error);
      res.status(500).json({ success: false, message: 'No se pudieron obtener las ventas.' });
    }
  });
}

registrarCanal('call', 'ventas-call');
registrarCanal('realzza', 'ventas-realzza');

// ─────────────────────────────────────────────────────────────────────────────
// 🎯 ATRIBUCIÓN DE VENTAS CALL (AsesorVenta) por la última gestión de DERIVACIÓN.
// Reemplaza el VLOOKUP del Excel "GESTION CONTACT CENTER": cruza el DNI de la
// venta con gestion_call, toma la ÚLTIMA gestión de derivación dentro de 31 días
// y le pone el código CC del asesor. Lo que se edita a mano queda protegido
// (asesor_manual=true) para que el cruce no lo pise.
// ─────────────────────────────────────────────────────────────────────────────
const DERIV_MOTIVOS = ['VENTA DERIVADA PARA CIERRE A SEDE', 'VISITARÁ TIENDA', 'SE ENVIÓ A ASESOR VISITA A DOMICILIO'];
// Mapa nombre del asesor Call → código CC (fuente: lista de asesores del dashboard).
const { ASESORES_CC } = require('./_asesores');
const MAPA_SQL = `mapa(nombre, cc) AS (VALUES ${ASESORES_CC.map(([n, c]) => `('${n.replace(/'/g, "''")}','${c}')`).join(',')})`;

// Subconjunto de ASESORES_CC que SIGUE activo en Call Center (CC1, CC2, CC5, CC6, CC15,
// CC19) — usado SOLO para decidir si una venta de Realzza se clasifica como tipo_base
// 'CALL' (derivación de Call). Asesoras que pasaron a vender como Realzza (ej. Kelly
// CC8, Anita CC21) ya NO deben agruparse en el bucket genérico "CALL": sus ventas/NC
// deben restarle a ELLAS mismas, no al total de Call. El resto de /ventas-call/* (la
// atribución propia del módulo Call) sigue usando ASESORES_CC completo — eso no cambia.
const ASESORES_CC_CALL_ACTIVO = ASESORES_CC.filter(([, cc]) => ['CC1', 'CC2', 'CC5', 'CC6', 'CC15', 'CC19'].includes(cc));
const MAPA_SQL_CALL_ACTIVO = `mapa(nombre, cc) AS (VALUES ${ASESORES_CC_CALL_ACTIVO.map(([n, c]) => `('${n.replace(/'/g, "''")}','${c}')`).join(',')})`;
// LATERAL que devuelve la última gestión de derivación (≤31 días) del DNI de la venta
// (tabla `ventas` = afectaciones PB, alias v). Se cruza contra gestion_call.
const DERIV_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT gc.asesor_contact, gc.marca_temporal, gc.tipo_cliente FROM gestion_call gc
    WHERE regexp_replace(gc.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
      AND gc.motivo_interes = ANY($1)
      AND gc.marca_temporal::date <= v.fecha_cv
      AND v.fecha_cv - gc.marca_temporal::date <= 31
    ORDER BY gc.marca_temporal DESC LIMIT 1
  ) g ON true
  LEFT JOIN mapa m ON UPPER(TRIM(g.asesor_contact)) = m.nombre`;

// Columnas de atribución sobre la tabla `ventas` (sin tocar `vendedor`/sede/tipo_cliente del import):
//   asesor_venta       = CC del cruce/manual (AsesorVenta)
//   atrib_contacto     = origen del contacto (lista: BD, MARKET PLACE, KOMMO, …) — editable
//   atrib_tipo_cliente = tipo de cliente de la gestión (BRILLA, VIGENTE, …) — editable
//   atrib_tipo_base    = por defecto = tipo_cliente — editable
//   asesor_manual      = fila protegida del re-cruce (se editó a mano)
let ventasAtribLista = false;
async function ensureAtribVentas() {
  if (ventasAtribLista) return;
  await ensureVentasSchema();
  if (await tieneColumnas('ventas', ['asesor_venta', 'atrib_contacto', 'atrib_tipo_cliente', 'atrib_tipo_base',
    'asesor_manual', 'atrib_extranjero'])) { ventasAtribLista = true; return; }
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS asesor_venta       TEXT`);
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS atrib_contacto     TEXT`);
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS atrib_tipo_cliente TEXT`);
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS atrib_tipo_base    TEXT`);
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS asesor_manual      BOOLEAN NOT NULL DEFAULT false`);
  // Marca manual "extranjero" (carnet de extranjería): la venta nunca cruza por DNI,
  // pero al marcarla sí cuenta al avance del vendedor aunque sea sin derivación.
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS atrib_extranjero   BOOLEAN NOT NULL DEFAULT false`);
  ventasAtribLista = true;
}
// Una sola vez al arrancar — mismo motivo que ensureVentasSchema: este DDL repetido en
// cada petición (/ventas-call/cruzar, /buscar, /atribucion) podía chocar con los locks de
// una carga de ventas en curso y colgarse hasta el statement timeout.
ensureAtribVentas().catch(e => console.error('⚠️ ensureAtribVentas inicial:', e.message));
// Columnas comunes que devuelven los endpoints de atribución (con las columnas del Excel Call).
// Los campos atribuidos muestran el valor EFECTIVO: lo guardado (o editado a mano)
// y, si aún no se cruzó, la sugerencia de la derivación (el CC y el TipoCliente que
// la gestión ya conoce). TipoBase = TipoCliente por defecto. `consolidar` usa el
// mismo COALESCE, así lista y consolidación coinciden.
const ATRIB_SELECT = `
  v.codigo_cv, v.doc_identidad, v.dia_cv, v.mes_cv, v.anio_cv,
  v.monto_consolidado, v.cuota_inicial, v.cuotas, v.productos, v.sede,
  v.cliente_venta AS cliente, v.tipo_credito AS tipo_venta, v.estado_venta, v.entidad,
  COALESCE(v.asesor_venta, m.cc)                                 AS vendedor,
  v.atrib_contacto                                              AS contacto,
  COALESCE(v.atrib_tipo_cliente, g.tipo_cliente)                AS tipo_cliente,
  COALESCE(v.atrib_tipo_base, v.atrib_tipo_cliente, g.tipo_cliente) AS tipo_base,
  v.asesor_manual,
  (g.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8))) AS sin_derivacion,
  COALESCE(v.atrib_extranjero, false) AS extranjero,
  m.cc AS cc_sugerido, g.tipo_cliente AS tc_sugerido,
  g.asesor_contact AS asesor_derivacion, g.marca_temporal::date AS fecha_gestion`;

// POST /ventas-call/cruzar?anio=&mes= — atribuye el AsesorVenta (CC) a las ventas
// (tabla `ventas`) desde la última derivación en gestion_call. No pisa lo manual.
app.post('/ventas-call/cruzar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribVentas();
    const cond = ['NOT v.asesor_manual', sedeEsVenta('v.sede')]; const params = [DERIV_MOTIVOS];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const where = cond.join(' AND ');
    const { rows } = await pgPool.query(`
      WITH ${MAPA_SQL},
      deriv AS (
        SELECT v.codigo_cv, m.cc, g.tipo_cliente AS tc FROM ventas v ${DERIV_LATERAL}
        WHERE ${where} AND m.cc IS NOT NULL
      )
      UPDATE ventas v SET
        asesor_venta       = deriv.cc,
        atrib_tipo_cliente = deriv.tc,
        atrib_tipo_base    = deriv.tc,
        updated_at = now()
      FROM deriv WHERE v.codigo_cv = deriv.codigo_cv
        AND (v.asesor_venta IS DISTINCT FROM deriv.cc OR v.atrib_tipo_cliente IS DISTINCT FROM deriv.tc)
      RETURNING v.codigo_cv`, params);
    // Total de ventas del mes con derivación cruzada (para mostrar el total atribuido).
    const totCond = []; const totParams = [DERIV_MOTIVOS];
    if (req.query.anio) { totParams.push(parseInt(req.query.anio, 10)); totCond.push(`v.anio_cv = $${totParams.length}`); }
    if (req.query.mes)  { totParams.push(parseInt(req.query.mes, 10));  totCond.push(`v.mes_cv = $${totParams.length}`); }
    const totWhere = totCond.length ? 'WHERE ' + totCond.join(' AND ') + ' AND m.cc IS NOT NULL' : 'WHERE m.cc IS NOT NULL';
    const { rows: tot } = await pgPool.query(`
      WITH ${MAPA_SQL}
      SELECT COUNT(*)::int n FROM ventas v ${DERIV_LATERAL} ${totWhere}`, totParams);
    res.json({ success: true, actualizados: rows.length, total: tot[0].n });
  } catch (e) { console.error('❌ POST /ventas-call/cruzar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-call/buscar?dni=&anio=&mes= — busca ese DNI en TODAS las afectaciones
// (tabla `ventas`) del mes indicado + la sugerencia de derivación, para asignar a mano.
app.get('/ventas-call/buscar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribVentas();
    const dni = String(req.query.dni || '').replace(/\D/g, '');
    if (!dni) return res.json([]);
    const cond = [`regexp_replace(v.doc_identidad, '\\D', '', 'g') = $2`, sedeEsVenta('v.sede')];
    const params = [DERIV_MOTIVOS, dni];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      WITH ${MAPA_SQL}
      SELECT ${ATRIB_SELECT}
      FROM ventas v ${DERIV_LATERAL}
      WHERE ${cond.join(' AND ')}
      ORDER BY v.fecha_cv DESC NULLS LAST`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-call/buscar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-call/atribucion?anio=&mes= — ventas (tabla `ventas`) del mes que ESTÁN
// atribuidas: con derivación en gestion_call o asignadas a mano. Para la lista.
app.get('/ventas-call/atribucion', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribVentas();
    const cond = ['(m.cc IS NOT NULL OR v.asesor_manual)', sedeEsVenta('v.sede')]; const params = [DERIV_MOTIVOS];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      WITH ${MAPA_SQL}
      SELECT ${ATRIB_SELECT}
      FROM ventas v ${DERIV_LATERAL}
      WHERE ${cond.join(' AND ')}
      ORDER BY v.fecha_cv DESC NULLS LAST, v.codigo_cv DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-call/atribucion:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /ventas-call/:codigo — edita a mano los campos de atribución (AsesorVenta,
// CONTACTO, TipoCliente, TipoBase). Solo actualiza los que llegan en el body y
// marca la fila como manual (protegida del re-cruce).
app.put('/ventas-call/:codigo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribVentas();
    const b = req.body || {};
    const sets = []; const vals = [];
    const add = (col, val, upper = false) => {
      let s = String(val ?? '').trim(); if (upper) s = s.toUpperCase();
      vals.push(s || null); sets.push(`${col} = $${vals.length}`);
    };
    if (b.vendedor     !== undefined) add('asesor_venta',       b.vendedor, true);
    if (b.contacto     !== undefined) add('atrib_contacto',     b.contacto);
    if (b.tipo_cliente !== undefined) add('atrib_tipo_cliente', b.tipo_cliente);
    if (b.tipo_base    !== undefined) add('atrib_tipo_base',    b.tipo_base);
    if (b.extranjero   !== undefined) { vals.push(!!b.extranjero); sets.push(`atrib_extranjero = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    sets.push('asesor_manual = true', 'updated_at = now()');
    vals.push(parseInt(req.params.codigo, 10));
    const { rowCount } = await pgPool.query(
      `UPDATE ventas SET ${sets.join(', ')} WHERE codigo_cv = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Venta no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /ventas-call/:codigo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /ventas-call/consolidar?anio=&mes= — copia (merge/upsert por IDVenta) las ventas
// ATRIBUIDAS del mes desde `ventas` (afectaciones, data viva) hacia `ventas_call` (histórico
// congelado que consume el módulo Ventas Call). Mapea asesor_venta→vendedor, atrib_*→contacto/
// tipo_base/tipo_cliente. No borra: actualiza las que existen y agrega las nuevas.
app.post('/ventas-call/consolidar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribVentas();
    await ensureCanalSchema('call');   // asegura la tabla ventas_call
    const cond = ['(m.cc IS NOT NULL OR v.asesor_manual)', sedeEsVenta('v.sede')]; const params = [DERIV_MOTIVOS];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    // Columnas destino en ventas_call (codigo_cv es la clave; no se pisa en el UPDATE).
    const cols = ['codigo_cv', 'dia_cv', 'mes_cv', 'anio_cv', 'sede', 'monto_consolidado', 'cuota_inicial',
      'productos', 'cuotas', 'doc_identidad', 'tipo_credito', 'vendedor', 'estado_venta', 'dni_txt',
      'contacto', 'tipo_base', 'tipo_cliente', 'entidad', 'tipo_producto', 'dia_af', 'mes_af', 'anio_af',
      'asesor_manual', 'sin_derivacion', 'extranjero'];
    // Se RESPETA lo que ya tiene ventas_call en estos campos (la data histórica manda):
    // solo se llenan si están vacíos. Las filas nuevas (agosto en adelante, gestionadas
    // desde el sistema) sí toman el valor del cruce al insertarse.
    const preservar = new Set(['contacto', 'tipo_base', 'tipo_cliente']);
    // sin_derivacion se CONGELA en la 1ª consolidación (el estado original manda: la
    // edición manual no crea derivación, así que no debe cambiarlo al re-consolidar).
    const mantener = new Set(['sin_derivacion']);
    const valorNuevo = (c) =>
      mantener.has(c)
        ? `ventas_call.${c}`
        : preservar.has(c)
          ? `COALESCE(NULLIF(ventas_call.${c}, ''), EXCLUDED.${c})`
          : `EXCLUDED.${c}`;
    const colsUpd = cols.filter(c => c !== 'codigo_cv');
    const setUpd = colsUpd.map(c => `${c} = ${valorNuevo(c)}`).join(', ');
    // Re-consolidar ya no reescribe las filas que quedarían iguales (ahorra Disk IO).
    const siCambia = `ROW(${colsUpd.map(c => `ventas_call.${c}`).join(', ')}) IS DISTINCT FROM ROW(${colsUpd.map(valorNuevo).join(', ')})`;
    const { rows } = await pgPool.query(`
      WITH ${MAPA_SQL}
      INSERT INTO ventas_call (${cols.join(', ')})
      SELECT v.codigo_cv, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
             v.productos, v.cuotas, v.doc_identidad, v.tipo_credito,
             COALESCE(v.asesor_venta, m.cc)                 AS vendedor,
             v.estado_venta, v.doc_identidad                AS dni_txt,
             v.atrib_contacto                               AS contacto,
             COALESCE(v.atrib_tipo_base, g.tipo_cliente)    AS tipo_base,
             COALESCE(v.atrib_tipo_cliente, g.tipo_cliente) AS tipo_cliente,
             v.entidad, v.estado_tipo_producto AS tipo_producto,
             v.dia_cv AS dia_af, v.mes_cv AS mes_af, v.anio_cv AS anio_af,
             v.asesor_manual,
             (g.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8))) AS sin_derivacion,
             COALESCE(v.atrib_extranjero, false) AS extranjero
      FROM ventas v ${DERIV_LATERAL}
      WHERE ${cond.join(' AND ')}
      ON CONFLICT (codigo_cv) DO UPDATE SET ${setUpd}, updated_at = now()
      WHERE ${siCambia}
      RETURNING (xmax = 0) AS inserted`, params);
    let insertados = 0; for (const r of rows) if (r.inserted) insertados++;
    res.json({ success: true, total: rows.length, insertados, actualizados: rows.length - insertados });
  } catch (e) { console.error('❌ POST /ventas-call/consolidar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🎯 ATRIBUCIÓN DE VENTAS REALZZA (TipoBase) por la última gestión de DERIVACIÓN.
// Análogo a Call pero sobre `ventas_realzza` × `gestion_realzza`: la última gestión
// de derivación (≤31 días) aporta el TipoBase. Se RESPETA el tipo_base del import:
// el cruce solo llena los vacíos; lo editado a mano queda protegido (asesor_manual).
// MargenTotal / ValorVenta / ClienteVenta salen de margen_ventas por CodigoCV.
// ─────────────────────────────────────────────────────────────────────────────
const DERIV_MOTIVOS_RZ = ['VENTA DERIVADA PARA CIERRE A SEDE'];
// LATERAL: última derivación (≤31 días) del DNI de la venta Realzza (alias v).
const DERIV_LATERAL_RZ = `
  LEFT JOIN LATERAL (
    SELECT gr.tipo_base, gr.asesor_realzza, gr.marca_temporal FROM gestion_realzza gr
    WHERE regexp_replace(gr.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
      AND gr.motivo_interes = ANY($1)
      AND gr.marca_temporal::date <= v.fecha_cv
      AND v.fecha_cv - gr.marca_temporal::date <= 31
    ORDER BY gr.marca_temporal DESC LIMIT 1
  ) g ON true`;
// Margen agregado por CodigoCV (margen_ventas es 1 fila por línea de producto).
// LATERAL: suma solo las líneas de ESA venta (índice por codigo_cv). Antes agrupaba las
// ~86k filas de margen_ventas en cada consulta de atribución (~8 s). Mismo resultado.
const MARGEN_JOIN = `
  LEFT JOIN LATERAL (SELECT SUM(mv.valor_venta) AS valor_venta, SUM(mv.margen_total) AS margen_total,
                            MAX(mv.cliente) AS cliente
                     FROM margen_ventas mv WHERE mv.codigo_cv = v.codigo_cv) mg ON true`;
// La lista sale de `ventas` (afectaciones, sede REALZZA STORE) para que SIEMPRE liste
// TODAS las ventas del mes (derivadas o no), aunque aún no se hayan consolidado. Se
// hace LEFT JOIN a `ventas_realzza` (vr) para respetar el TipoBase/AsesorVenta ya
// guardados; si no hay, se muestra la sugerencia de la derivación.
const ATRIB_SELECT_RZ = `
  v.codigo_cv, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
  v.doc_identidad, v.productos, v.cuotas, v.estado_venta,
  COALESCE(vr.asesor_venta, v.asesor_venta)          AS asesor_venta,
  v.vendedor, v.entidad,
  COALESCE(NULLIF(vr.tipo_base, ''), g.tipo_base)     AS tipo_base,
  v.tipo_credito, vr.tipo_producto, v.dia_af, v.mes_af, v.anio_af,
  COALESCE(vr.asesor_manual, false)                  AS asesor_manual,
  g.tipo_base AS tb_sugerido, (g.marca_temporal IS NOT NULL) AS derivado,
  (g.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8))) AS sin_derivacion,
  COALESCE(vr.extranjero, false) AS extranjero,
  g.asesor_realzza AS asesor_derivacion, g.marca_temporal::date AS fecha_gestion,
  COALESCE(mg.cliente, v.cliente_venta) AS cliente, mg.valor_venta, mg.margen_total`;
// FROM común: ventas (afectaciones) + derivación + ventas_realzza (stored) + margen.
const ATRIB_FROM_RZ = `
  FROM ventas v ${DERIV_LATERAL_RZ}
  LEFT JOIN ventas_realzza vr ON vr.codigo_cv = v.codigo_cv
  ${MARGEN_JOIN}`;

// Una sola vez por proceso: ALTER TABLE ... ADD COLUMN IF NOT EXISTS pide un lock
// EXCLUSIVO de la tabla aunque la columna ya exista. Corriendo en cada petición hacía
// cola detrás de las lecturas largas y bloqueaba a todas las demás (hasta ~40 s).
let atribRealzzaLista = false;
async function ensureAtribRealzza() {
  if (atribRealzzaLista) return;
  await ensureCanalSchema('realzza');   // asegura la tabla ventas_realzza
  await pgPool.query(`ALTER TABLE ventas_realzza ADD COLUMN IF NOT EXISTS asesor_manual BOOLEAN NOT NULL DEFAULT false`);
  atribRealzzaLista = true;
}

// POST /ventas-realzza/cruzar?anio=&mes= — llena el TipoBase VACÍO desde la última
// derivación en gestion_realzza. Respeta lo que ya tiene y lo marcado a mano.
app.post('/ventas-realzza/cruzar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const cond = ["NOT v.asesor_manual", "(v.tipo_base IS NULL OR v.tipo_base = '')"]; const params = [DERIV_MOTIVOS_RZ];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      WITH deriv AS (
        SELECT v.codigo_cv, g.tipo_base AS tb FROM ventas_realzza v ${DERIV_LATERAL_RZ}
        WHERE ${cond.join(' AND ')} AND g.tipo_base IS NOT NULL AND g.tipo_base <> ''
      )
      UPDATE ventas_realzza v SET tipo_base = deriv.tb, updated_at = now()
      FROM deriv WHERE v.codigo_cv = deriv.codigo_cv
      RETURNING v.codigo_cv`, params);
    // Total de ventas del mes con derivación (para mostrar el total con cruce).
    const totCond = []; const totParams = [DERIV_MOTIVOS_RZ];
    if (req.query.anio) { totParams.push(parseInt(req.query.anio, 10)); totCond.push(`v.anio_cv = $${totParams.length}`); }
    if (req.query.mes)  { totParams.push(parseInt(req.query.mes, 10));  totCond.push(`v.mes_cv = $${totParams.length}`); }
    const totWhere = totCond.length ? 'WHERE ' + totCond.join(' AND ') + ' AND g.marca_temporal IS NOT NULL' : 'WHERE g.marca_temporal IS NOT NULL';
    const { rows: tot } = await pgPool.query(`
      SELECT COUNT(*)::int n FROM ventas_realzza v ${DERIV_LATERAL_RZ} ${totWhere}`, totParams);
    res.json({ success: true, actualizados: rows.length, total: tot[0].n });
  } catch (e) { console.error('❌ POST /ventas-realzza/cruzar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/atribucion?anio=&mes= — TODAS las ventas Realzza del mes con su
// TipoBase, si están derivadas, y margen/valor de venta (margen_ventas). Para la lista.
app.get('/ventas-realzza/atribucion', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const tienda = tiendaRzParam(req.query.tienda);
    // TODAS las ventas Realzza del mes con monto > 0 (derivadas o no), de la tienda elegida
    // (Chiclayo por defecto si no se manda ?tienda=).
    const cond = ["v.sede ILIKE '%REALZZA%'", 'v.monto_consolidado > 0']; const params = [DERIV_MOTIVOS_RZ];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      SELECT ${ATRIB_SELECT_RZ}
      ${ATRIB_FROM_RZ}
      WHERE ${cond.join(' AND ')} ${sedeTiendaSQL('v.sede', tienda)}
      ORDER BY v.fecha_cv DESC NULLS LAST, v.codigo_cv DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-realzza/atribucion:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/buscar?dni=&anio=&mes= — busca ese DNI en las ventas Realzza del mes.
app.get('/ventas-realzza/buscar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const dni = String(req.query.dni || '').replace(/\D/g, '');
    if (!dni) return res.json([]);
    const tienda = tiendaRzParam(req.query.tienda);
    const cond = [`regexp_replace(v.doc_identidad, '\\D', '', 'g') = $2`, "v.sede ILIKE '%REALZZA%'"];
    const params = [DERIV_MOTIVOS_RZ, dni];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      SELECT ${ATRIB_SELECT_RZ}
      ${ATRIB_FROM_RZ}
      WHERE ${cond.join(' AND ')} ${sedeTiendaSQL('v.sede', tienda)}
      ORDER BY v.fecha_cv DESC NULLS LAST`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-realzza/buscar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/por-cc?cc=CC5 — TODAS las ventas Realzza (cualquier tienda, sin
// acotar mes) atribuidas (asesor_venta) a ese código de Call. Para que Mi Panel de la
// asesora de Call sume también sus derivaciones a Realzza (Chiclayo/Piura/Lima) en su
// sueldo, igual que las ve la Atribución Call→Realzza.
app.get('/ventas-realzza/por-cc', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const cc = String(req.query.cc || '').trim();
    if (!cc) return res.json([]);
    const cond = ["v.sede ILIKE '%REALZZA%'", 'v.monto_consolidado > 0',
      "COALESCE(vr.asesor_venta, v.asesor_venta) ILIKE $2"];
    const params = [DERIV_MOTIVOS_RZ, cc];
    const { rows } = await pgPool.query(`
      SELECT ${ATRIB_SELECT_RZ}
      ${ATRIB_FROM_RZ}
      WHERE ${cond.join(' AND ')}
      ORDER BY v.fecha_cv DESC NULLS LAST`, params);
    res.json(await marcarRefacturaciones(rows));
  } catch (e) { console.error('❌ GET /ventas-realzza/por-cc:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /ventas-realzza/:codigo — edita a mano TipoBase / AsesorVenta (protege del re-cruce).
app.put('/ventas-realzza/:codigo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const b = req.body || {};
    const sets = []; const vals = [];
    const add = (col, val, upper = false) => {
      let s = String(val ?? '').trim(); if (upper) s = s.toUpperCase();
      vals.push(s || null); sets.push(`${col} = $${vals.length}`);
    };
    if (b.tipo_base    !== undefined) add('tipo_base',    b.tipo_base);
    if (b.asesor_venta !== undefined) add('asesor_venta', b.asesor_venta);
    if (b.extranjero   !== undefined) { vals.push(!!b.extranjero); sets.push(`extranjero = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    sets.push('asesor_manual = true', 'updated_at = now()');
    const codigo = parseInt(req.params.codigo, 10);
    // La lista sale de `ventas`; si la venta aún no está en ventas_realzza, se inserta
    // primero (desde `ventas`) para poder editarla y persistir el cambio.
    await pgPool.query(`
      INSERT INTO ventas_realzza (codigo_cv, dia_cv, mes_cv, anio_cv, sede, monto_consolidado, cuota_inicial,
        doc_identidad, productos, cuotas, estado_venta, asesor_venta, vendedor, entidad, tipo_credito, tipo_producto, dia_af, mes_af, anio_af, sin_derivacion)
      SELECT v.codigo_cv, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
        v.doc_identidad, v.productos, v.cuotas, v.estado_venta, v.asesor_venta, v.vendedor, v.entidad, v.tipo_credito, v.estado_tipo_producto, v.dia_af, v.mes_af, v.anio_af,
        (g.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8)))
      FROM ventas v ${DERIV_LATERAL_RZ}
      WHERE v.codigo_cv = $2 ON CONFLICT (codigo_cv) DO NOTHING`, [DERIV_MOTIVOS_RZ, codigo]);
    vals.push(codigo);
    const { rowCount } = await pgPool.query(
      `UPDATE ventas_realzza SET ${sets.join(', ')} WHERE codigo_cv = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Venta no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /ventas-realzza/:codigo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /ventas-realzza/consolidar?anio=&mes= — agrega a `ventas_realzza` las ventas
// Realzza (sede 'SEDE REALZZA STORE') que estén en `ventas` (afectaciones) y aún NO
// existan. SOLO inserta lo nuevo (ON CONFLICT DO NOTHING): NO cambia lo que ya se tiene.
app.post('/ventas-realzza/consolidar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const tienda = tiendaRzParam(req.query.tienda);
    // $1 = motivos de derivación (para el LATERAL que aporta el TipoBase al insertar).
    const cond = ["v.sede ILIKE '%REALZZA%'"]; const params = [DERIV_MOTIVOS_RZ];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const cols = ['codigo_cv', 'dia_cv', 'mes_cv', 'anio_cv', 'sede', 'monto_consolidado', 'cuota_inicial',
      'doc_identidad', 'productos', 'cuotas', 'estado_venta', 'asesor_venta', 'vendedor', 'entidad',
      'tipo_credito', 'tipo_producto', 'dia_af', 'mes_af', 'anio_af', 'tipo_base', 'sin_derivacion'];
    // Al insertar lo nuevo, el TipoBase se toma de la última derivación (como el cruce).
    const { rows } = await pgPool.query(`
      INSERT INTO ventas_realzza (${cols.join(', ')})
      SELECT v.codigo_cv, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
             v.doc_identidad, v.productos, v.cuotas, v.estado_venta, v.asesor_venta, v.vendedor, v.entidad,
             v.tipo_credito, v.estado_tipo_producto, v.dia_af, v.mes_af, v.anio_af, g.tipo_base,
             (g.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8)))
      FROM ventas v ${DERIV_LATERAL_RZ}
      WHERE ${cond.join(' AND ')} ${sedeTiendaSQL('v.sede', tienda)}
      ON CONFLICT (codigo_cv) DO NOTHING
      RETURNING codigo_cv`, params);
    res.json({ success: true, insertados: rows.length });
  } catch (e) { console.error('❌ POST /ventas-realzza/consolidar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🏬 ATRIBUCIÓN DE SEDES (Lambayeque / Ferreñafe) — cruza `ventas` × gestion_sedes_deriv
// La "fuente generadora" = TIPO DE BASE de la derivación. Se guarda en ventas.atrib_fuente_sede
// (Ventas Sedes lee `ventas` directo, no hay tabla consolidada). Solo ago-2026+ para la tabla.
// ─────────────────────────────────────────────────────────────────────────────
const MOTIVO_DERIV_SEDE = 'VENTA DERIVADA PARA CIERRE A SEDE';
function normSede(s) {
  const u = (s || '').toString().trim().toUpperCase();
  if (u.includes('FERRE')) return 'FERREÑAFE';
  if (u.includes('LAMBAYEQUE')) return 'LAMBAYEQUE';
  return u;
}
let atribSedesLista = false;   // mismo motivo que ensureAtribRealzza: DDL una sola vez
async function ensureAtribSedes() {
  if (atribSedesLista) return;
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS atrib_fuente_sede TEXT`);
  await pgPool.query(`ALTER TABLE ventas ADD COLUMN IF NOT EXISTS atrib_sede_manual BOOLEAN NOT NULL DEFAULT false`);
  atribSedesLista = true;
}
// LATERAL: derivación (tabla gestion_sedes_deriv) del DNI en esa sede. El espejo se
// llena con POST /gestion-sedes-deriv/sync (botón "Sincronizar formulario" en la UI).
// Match SOLO por DNI (no por fecha) — cuenta la derivación aunque se registre después de
// la venta. $1 = motivo, $2 = sede (upper, con acento).
const DERIV_LATERAL_SEDE = `
  LEFT JOIN LATERAL (
    SELECT gsd.tipo_base, gsd.marca_temporal,
           COALESCE(NULLIF(gsd.asesor_lambayeque, ''), gsd.asesor_ferrenafe) AS asesor
    FROM gestion_sedes_deriv gsd
    WHERE regexp_replace(gsd.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
      AND gsd.motivo_interes = $1
      AND upper(trim(gsd.sede)) = $2
    ORDER BY gsd.marca_temporal DESC LIMIT 1
  ) g ON true`;
const ATRIB_SELECT_SEDE = `
  v.codigo_cv, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
  v.doc_identidad, v.productos, v.cuotas, v.estado_venta, v.vendedor, v.entidad, v.tipo_credito,
  v.cliente_venta AS cliente, v.dia_af, v.mes_af, v.anio_af,
  COALESCE(NULLIF(v.atrib_fuente_sede, ''), g.tipo_base) AS fuente,
  COALESCE(v.atrib_sede_manual, false)                   AS manual,
  (g.marca_temporal IS NOT NULL)                         AS derivado,
  g.tipo_base AS fuente_sugerida, g.asesor AS asesor_derivacion, g.marca_temporal::date AS fecha_gestion`;

// POST /ventas-sedes/cruzar?anio=&mes=&sede= — llena atrib_fuente_sede VACÍO desde la derivación.
app.post('/ventas-sedes/cruzar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribSedes();
    const sede = normSede(req.query.sede);
    if (!sede) return res.status(400).json({ success: false, message: 'Falta la sede.' });
    const cond = ['NOT COALESCE(v.atrib_sede_manual, false)', "(v.atrib_fuente_sede IS NULL OR v.atrib_fuente_sede = '')",
      `v.sede ILIKE '%' || $2 || '%'`];
    const params = [MOTIVO_DERIV_SEDE, sede];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      WITH deriv AS (
        SELECT v.codigo_cv, g.tipo_base AS tb FROM ventas v ${DERIV_LATERAL_SEDE}
        WHERE ${cond.join(' AND ')} AND g.tipo_base IS NOT NULL AND g.tipo_base <> ''
      )
      UPDATE ventas v SET atrib_fuente_sede = deriv.tb, updated_at = now()
      FROM deriv WHERE v.codigo_cv = deriv.codigo_cv
      RETURNING v.codigo_cv`, params);
    res.json({ success: true, actualizados: rows.length });
  } catch (e) { console.error('❌ POST /ventas-sedes/cruzar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-sedes/atribucion?anio=&mes=&sede= — ventas de la sede con su fuente + derivado.
app.get('/ventas-sedes/atribucion', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    // Cruce dinámico contra el espejo del formulario: nunca servir cacheado (navegador/proxy).
    res.set('Cache-Control', 'no-store');
    await ensureAtribSedes();
    const sede = normSede(req.query.sede);
    if (!sede) return res.status(400).json({ success: false, message: 'Falta la sede.' });
    const cond = [`v.sede ILIKE '%' || $2 || '%'`, 'v.monto_consolidado > 0'];
    const params = [MOTIVO_DERIV_SEDE, sede];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      SELECT ${ATRIB_SELECT_SEDE} FROM ventas v ${DERIV_LATERAL_SEDE}
      WHERE ${cond.join(' AND ')}
      ORDER BY v.fecha_cv DESC NULLS LAST, v.codigo_cv DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-sedes/atribucion:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-sedes/buscar?dni=&anio=&mes=&sede= — busca ese DNI en las ventas de la sede.
app.get('/ventas-sedes/buscar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribSedes();
    res.set('Cache-Control', 'no-store');
    const sede = normSede(req.query.sede);
    const dni = String(req.query.dni || '').replace(/\D/g, '');
    if (!sede || !dni) return res.json([]);
    const cond = [`v.sede ILIKE '%' || $2 || '%'`, `regexp_replace(v.doc_identidad, '\\D', '', 'g') = $3`];
    const params = [MOTIVO_DERIV_SEDE, sede, dni];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`v.anio_cv = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`v.mes_cv = $${params.length}`); }
    const { rows } = await pgPool.query(`
      SELECT ${ATRIB_SELECT_SEDE} FROM ventas v ${DERIV_LATERAL_SEDE}
      WHERE ${cond.join(' AND ')}
      ORDER BY v.fecha_cv DESC NULLS LAST`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-sedes/buscar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /ventas-sedes/:codigo — edita a mano la fuente generadora (protege del re-cruce).
app.put('/ventas-sedes/:codigo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribSedes();
    const b = req.body || {};
    if (b.fuente === undefined) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    const fuente = String(b.fuente ?? '').trim().toUpperCase() || null;
    const { rowCount } = await pgPool.query(
      'UPDATE ventas SET atrib_fuente_sede = $2, atrib_sede_manual = true, updated_at = now() WHERE codigo_cv = $1',
      [parseInt(req.params.codigo, 10), fuente]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Venta no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /ventas-sedes/:codigo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 💰 SUELDO ESTIMADO — VENDEDOR DE PISO/SEDE (réplica del Excel "Comisiones Asesores")
// Comisión sobre valor de venta: Electro 1.5% + Melamina 3% + Motos 1% (Melamina/Motos
// van CON IGV, la venta base va SIN IGV, tal cual el Excel). Neto de NC e Incautaciones
// por MES DE AFECTACIÓN. Bonos: Categoría (derivada de la venta con IGV) y Campañero (si
// el canal del CAP es CAMPAÑA). Volumen/Reto = Fase 2 (requiere meta por sede).
const IGV = 1.18;
const COM_ELECTRO = 0.015, COM_MELAMINA = 0.03, COM_MOTOS = 0.01;
const RMV_SEDE = 1230, BASICO_SEDE = 400;
// Categoría por venta CON IGV: [umbral, nombre, bono]
const CAT_SEDE = [[150000, 'Leo Master', 600], [100000, 'Top Master', 450], [65000, 'Master', 300], [49000, 'Senior', 150]];
// Bono Campañero por venta CON IGV (solo canal CAMPAÑA): [umbral, bono]
const CAMPANERO_SEDE = [[50000, 355], [45000, 275], [40000, 250], [35000, 225], [30000, 200], [25000, 100], [20000, 50]];
// Bono Volumen por venta CON IGV (gate: %logro de meta de la sede ≥ 100%): [umbral, bono]
const VOLUMEN_SEDE = [[180000, 1000], [151000, 750], [145001, 750], [140001, 700], [135001, 650], [130001, 600],
  [125001, 550], [120001, 500], [115001, 440], [110001, 420], [105001, 410], [100001, 400], [95001, 360],
  [90001, 350], [85001, 340], [80001, 300], [75001, 280], [70001, 260], [65001, 240], [60001, 220]];
const META_LOGRO_GATE = 1.0;   // el Bono Volumen requiere que la sede llegue al 100% de su meta

// Tabla `meta_sede`: meta mensual por sede (input del admin) para el %logro (Bono Volumen/Reto).
let metaSedeLista = false;
async function ensureMetaSede() {
  if (!pgPool || metaSedeLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS meta_sede (
      id BIGSERIAL PRIMARY KEY,
      sede TEXT NOT NULL,
      anio INT NOT NULL,
      mes INT NOT NULL,
      meta NUMERIC(14,2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_meta_sede ON meta_sede (UPPER(sede), anio, mes);`);
  metaSedeLista = true;
}

// Total neto (con IGV) de una sede en un mes: TODAS las ventas del mes (la que luego se anuló
// también suma en su mes) − NC/Incautaciones en su mes de afectación. Un mes cerrado no cambia. `sedeLike` es el nombre corto (ej. CAYALTI) que hace match ILIKE con ventas.sede.
async function sedeTotalNeto(sedeLike, anio, mes) {
  const q = await pgPool.query(
    `SELECT
       COALESCE((SELECT SUM(monto_consolidado) FROM ventas
         WHERE sede ILIKE '%' || $1 || '%' AND mes_cv = $2 AND anio_cv = $3
           AND UPPER(estado_venta) NOT LIKE '%ANULAD%'), 0)
     - COALESCE((SELECT SUM(monto_consolidado) FROM ventas
         WHERE sede ILIKE '%' || $1 || '%' AND mes_af = $2 AND anio_af = $3
           AND (UPPER(estado_venta) LIKE '%NOTA DE CR%' OR UPPER(estado_venta) LIKE '%INCAUTAC%')), 0) AS total`,
    [sedeLike, mes, anio]);
  return +q.rows[0].total;
}

app.get('/ventas-sedes/sueldo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    res.set('Cache-Control', 'no-store');
    const vendedor = String(req.query.vendedor || '').trim();
    const anio = parseInt(req.query.anio, 10);
    const mes  = parseInt(req.query.mes, 10);
    if (!vendedor || !anio || !mes) return res.status(400).json({ success: false, message: 'Faltan vendedor, anio y mes.' });

    // K (venta sin IGV) + melamina/motos (sin IGV) de las ventas del vendedor con mes_cv=mes,
    // cruzando el detalle por línea (margen_ventas) por codigo_cv.
    const mg = await pgPool.query(
      `SELECT COALESCE(SUM(mv.valor_venta),0) AS k,
         COALESCE(SUM(mv.valor_venta) FILTER (WHERE UPPER(mv.linea_real)='LINEA MELAMINA'),0) AS mel,
         COALESCE(SUM(mv.valor_venta) FILTER (WHERE UPPER(mv.linea_real)='LINEA MOTOCICLETAS'),0) AS mot
       FROM margen_ventas mv
       WHERE mv.codigo_cv IN (
         SELECT codigo_cv FROM ventas
         WHERE UPPER(TRIM(vendedor)) = UPPER(TRIM($1)) AND mes_cv = $2 AND anio_cv = $3 AND ${sedeEsVenta('sede')})`,
      [vendedor, mes, anio]);
    // NC e Incautaciones por MES DE AFECTACIÓN (con IGV, como en el Excel).
    const af = await pgPool.query(
      `SELECT COALESCE(SUM(monto_consolidado) FILTER (WHERE UPPER(estado_venta) LIKE '%NOTA DE CR%'),0) AS nc,
              COALESCE(SUM(monto_consolidado) FILTER (WHERE UPPER(estado_venta) LIKE '%INCAUTAC%'),0) AS inc
       FROM ventas WHERE UPPER(TRIM(vendedor)) = UPPER(TRIM($1)) AND mes_af = $2 AND anio_af = $3 AND ${sedeEsVenta('sede')}`,
      [vendedor, mes, anio]);
    // Canal del CAP (para el Bono Campañero). CAMPAÑA* → campañero; RECP* → receptivo.
    const cap = await pgPool.query(
      `SELECT canal FROM cap_asesores WHERE UPPER(TRIM(vendedor)) = UPPER(TRIM($1))
       ORDER BY (UPPER(TRIM(estado)) = 'ACTIVO') DESC NULLS LAST, id DESC LIMIT 1`, [vendedor]);

    const ventaSinIGV = +mg.rows[0].k;
    const melamina = (+mg.rows[0].mel) * IGV;   // con IGV
    const motos    = (+mg.rows[0].mot) * IGV;   // con IGV
    const nc  = +af.rows[0].nc;
    const inc = +af.rows[0].inc;
    const ventaConIGV = ventaSinIGV * IGV;      // = L del Excel (para categoría y escalas)

    const baseElectro = (ventaSinIGV - nc - inc) - melamina - motos;
    const comElectro  = baseElectro > 0 ? baseElectro * COM_ELECTRO : 0;
    const comMelamina = melamina * COM_MELAMINA;
    const comMotos    = motos * COM_MOTOS;
    const totalComisiones = comElectro + comMelamina + comMotos;

    // Categoría (derivada de la venta con IGV) → bono.
    const cat = CAT_SEDE.find(([u]) => ventaConIGV >= u);
    const categoria = cat ? cat[1] : 'Sin Categoría';
    const bonoCategoria = cat ? cat[2] : 0;

    // Bono Campañero: solo si el canal del CAP es CAMPAÑA.
    const canal = (cap.rows[0]?.canal || '').toString().trim();
    const canalSinTilde = canal.normalize('NFD').replace(/[̀-ͯ]/g, '');
    const esCampana = /^CAMP/i.test(canalSinTilde);
    const escC = CAMPANERO_SEDE.find(([u]) => ventaConIGV >= u);
    const bonoCampanero = esCampana && escC ? escC[1] : 0;

    // Bono Volumen: gate por %logro de la META de la SEDE del vendedor (≥100%), escala por venta.
    await ensureMetaSede();
    let sedeNombre = '', metaSede = 0, sedeTotal = 0, logroSede = 0, bonoVolumen = 0;
    const sedeRow = await pgPool.query(
      `SELECT sede FROM ventas WHERE UPPER(TRIM(vendedor)) = UPPER(TRIM($1)) AND mes_cv = $2 AND anio_cv = $3
         AND sede IS NOT NULL AND sede <> '' GROUP BY sede ORDER BY COUNT(*) DESC LIMIT 1`, [vendedor, mes, anio]);
    sedeNombre = sedeRow.rows[0]?.sede || '';
    if (sedeNombre) {
      const metaRow = await pgPool.query(
        `SELECT sede, meta FROM meta_sede WHERE $1 ILIKE '%' || sede || '%' AND anio = $2 AND mes = $3
         ORDER BY LENGTH(sede) DESC LIMIT 1`, [sedeNombre, anio, mes]);
      if (metaRow.rows[0] && +metaRow.rows[0].meta > 0) {
        metaSede = +metaRow.rows[0].meta;
        sedeTotal = await sedeTotalNeto(metaRow.rows[0].sede, anio, mes);
        logroSede = metaSede > 0 ? sedeTotal / metaSede : 0;
        if (logroSede >= META_LOGRO_GATE) {
          const ev = VOLUMEN_SEDE.find(([u]) => ventaConIGV >= u);
          bonoVolumen = ev ? ev[1] : 0;
        }
      }
    }

    // Adicional por motos GLOBAL GO (per-unit, misma lógica que Call/Realzza): ≥5 → 125 c/u, si no 100.
    const mgo = await pgPool.query(
      `SELECT COUNT(*)::int c FROM ventas
       WHERE UPPER(TRIM(vendedor)) = UPPER(TRIM($1)) AND mes_cv = $2 AND anio_cv = $3 AND ${sedeEsVenta('sede')}
         AND UPPER(estado_tipo_producto) LIKE '%MOTO%' AND UPPER(entidad) LIKE '%GLOBAL GO%'
         AND NOT ((UPPER(estado_venta) LIKE '%NOTA DE CR%' OR UPPER(estado_venta) LIKE '%INCAUTAC%')
                  AND (COALESCE(mes_af, 0) = 0 OR COALESCE(anio_af, 0) = 0 OR (mes_af = mes_cv AND anio_af = anio_cv)))`,
      [vendedor, mes, anio]);   // anulada en un mes posterior: la moto ya se pagó en su mes
    const motosGlobal = mgo.rows[0].c;
    const tarifaMoto = motosGlobal >= 5 ? 125 : 100;
    const pagoMotosGlobal = motosGlobal * tarifaMoto;

    // Sueldo base FIJO (RMV 1230) para todos + comisiones + bonos + adicional motos, todo aditivo.
    const sueldoBase = RMV_SEDE;
    const remTotal = sueldoBase + totalComisiones + bonoCategoria + bonoCampanero + bonoVolumen + pagoMotosGlobal;

    const r2 = n => Math.round(n * 100) / 100;
    res.json({
      vendedor, anio, mes, canal, esCampana, categoria,
      ventaSinIGV: r2(ventaSinIGV), ventaConIGV: r2(ventaConIGV),
      notasCredito: r2(nc), incautaciones: r2(inc),
      melamina: r2(melamina), motos: r2(motos), baseElectro: r2(baseElectro),
      comElectro: r2(comElectro), comMelamina: r2(comMelamina), comMotos: r2(comMotos),
      totalComisiones: r2(totalComisiones),
      sueldoBase,
      bonoCategoria, bonoCampanero, bonoVolumen,
      motosGlobal, tarifaMoto, pagoMotosGlobal: r2(pagoMotosGlobal),
      sede: sedeNombre, metaSede: r2(metaSede), sedeTotal: r2(sedeTotal), logroSede: r2(logroSede),
      remTotal: r2(remTotal),
      nota: 'Estimado a mes completo, neto de NC/Incautaciones. Bono Volumen requiere que la sede llegue al 100% de su meta.',
    });
  } catch (e) { console.error('❌ GET /ventas-sedes/sueldo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🎯 MAESTRO METAS POR SEDE (Fase 2) — meta mensual por sede + %logro (para Bono Volumen)
// GET /meta-sede?anio=&mes= — una fila por sede (del CAP) con su meta, total real y %logro.
app.get('/meta-sede', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    res.set('Cache-Control', 'no-store');
    await ensureMetaSede();
    const anio = parseInt(req.query.anio, 10), mes = parseInt(req.query.mes, 10);
    if (!anio || !mes) return res.status(400).json({ success: false, message: 'Faltan anio y mes.' });
    const sedes = await pgPool.query(
      `SELECT DISTINCT UPPER(TRIM(sede)) sede FROM cap_asesores
       WHERE sede IS NOT NULL AND TRIM(sede) <> '' AND UPPER(TRIM(sede)) NOT IN ('TODAS') ORDER BY 1`);
    const metas = await pgPool.query(`SELECT id, UPPER(sede) sede, meta FROM meta_sede WHERE anio = $1 AND mes = $2`, [anio, mes]);
    const metaMap = new Map(metas.rows.map(r => [r.sede, r]));
    const out = [];
    for (const s of sedes.rows) {
      const m = metaMap.get(s.sede);
      const meta = m ? +m.meta : 0;
      const actual = await sedeTotalNeto(s.sede, anio, mes);
      out.push({
        id: m?.id || null, sede: s.sede, anio, mes, meta,
        actual: Math.round(actual * 100) / 100,
        logro: meta > 0 ? Math.round((actual / meta) * 1000) / 10 : 0,   // %
      });
    }
    res.json(out);
  } catch (e) { console.error('❌ GET /meta-sede:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /meta-sede — upsert de la meta de una sede/mes. Body: { sede, anio, mes, meta }.
app.post('/meta-sede', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMetaSede();
    const b = req.body || {};
    const sede = String(b.sede || '').trim().toUpperCase();
    const anio = parseInt(b.anio, 10), mes = parseInt(b.mes, 10);
    const meta = Number(String(b.meta ?? '').replace(/[^0-9.]/g, '')) || 0;
    if (!sede || !anio || !mes) return res.status(400).json({ success: false, message: 'Faltan sede, anio y mes.' });
    await pgPool.query(
      `INSERT INTO meta_sede (sede, anio, mes, meta) VALUES ($1, $2, $3, $4)
       ON CONFLICT (UPPER(sede), anio, mes) DO UPDATE SET meta = EXCLUDED.meta, updated_at = now()`,
      [sede, anio, mes, meta]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /meta-sede:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /meta-sede/:id — borra la meta (la sede vuelve a quedar sin meta).
app.delete('/meta-sede/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMetaSede();
    const { rowCount } = await pgPool.query('DELETE FROM meta_sede WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Meta no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /meta-sede/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🎯 MAESTRO METAS POR TIPO DE BASE (Realzza) — meta mensual por tipo de base.
// Alimenta la columna Meta / %avance de la tabla "Ventas por tipo de base" de Ventas
// Realzza (antes venía del Excel; ahora editable en BD).
let metaTipoBaseLista = false;
async function ensureMetaTipoBase() {
  if (!pgPool || metaTipoBaseLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS meta_tipo_base (
      id BIGSERIAL PRIMARY KEY,
      tipo_base TEXT NOT NULL,
      anio INT NOT NULL,
      mes INT NOT NULL,
      meta NUMERIC(14,2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_meta_tipo_base ON meta_tipo_base (UPPER(tipo_base), anio, mes);`);
  metaTipoBaseLista = true;
}

// GET /meta-tipo-base?anio=&mes= — grid del maestro: un tipo de base (de ventas_realzza)
// por fila con su meta del mes. GET /meta-tipo-base?anio= (sin mes) → mapa de TODO el año
// [{tipo_base, anio, mes, meta}] para poblar la tabla de Ventas Realzza.
app.get('/meta-tipo-base', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    res.set('Cache-Control', 'no-store');
    await ensureMetaTipoBase();
    const anio = parseInt(req.query.anio, 10);
    if (!anio) return res.status(400).json({ success: false, message: 'Falta el anio.' });
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : null;
    if (!mes) {
      // Mapa del año: todas las metas seteadas (para Ventas Realzza).
      const { rows } = await pgPool.query(
        `SELECT UPPER(tipo_base) tipo_base, anio, mes, meta FROM meta_tipo_base WHERE anio = $1`, [anio]);
      return res.json(rows);
    }
    // Grid del mes: lista de tipos de base (de ventas_realzza) + su meta.
    const tipos = await pgPool.query(
      `SELECT DISTINCT UPPER(TRIM(tipo_base)) tipo_base FROM ventas_realzza
       WHERE tipo_base IS NOT NULL AND TRIM(tipo_base) <> '' ORDER BY 1`);
    const metas = await pgPool.query(`SELECT id, UPPER(tipo_base) tipo_base, meta FROM meta_tipo_base WHERE anio = $1 AND mes = $2`, [anio, mes]);
    const map = new Map(metas.rows.map(r => [r.tipo_base, r]));
    const out = tipos.rows.map(t => {
      const m = map.get(t.tipo_base);
      return { id: m?.id || null, tipo_base: t.tipo_base, anio, mes, meta: m ? +m.meta : 0 };
    });
    res.json(out);
  } catch (e) { console.error('❌ GET /meta-tipo-base:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /meta-tipo-base — upsert. Body: { tipo_base, anio, mes, meta }.
app.post('/meta-tipo-base', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMetaTipoBase();
    const b = req.body || {};
    const tipo = String(b.tipo_base || '').trim().toUpperCase();
    const anio = parseInt(b.anio, 10), mes = parseInt(b.mes, 10);
    const meta = Number(String(b.meta ?? '').replace(/[^0-9.]/g, '')) || 0;
    if (!tipo || !anio || !mes) return res.status(400).json({ success: false, message: 'Faltan tipo_base, anio y mes.' });
    await pgPool.query(
      `INSERT INTO meta_tipo_base (tipo_base, anio, mes, meta) VALUES ($1, $2, $3, $4)
       ON CONFLICT (UPPER(tipo_base), anio, mes) DO UPDATE SET meta = EXCLUDED.meta, updated_at = now()`,
      [tipo, anio, mes, meta]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /meta-tipo-base:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /meta-tipo-base/:id — borra la meta.
app.delete('/meta-tipo-base/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMetaTipoBase();
    const { rowCount } = await pgPool.query('DELETE FROM meta_tipo_base WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Meta no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /meta-tipo-base/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/modulo?anio= — data del MÓDULO Ventas Realzza: UNA fila por venta,
// base en `ventas` (afectaciones PB, COMPLETO para todos los meses) y cruzando con
// `ventas_realzza` (atribución) solo para el TipoBase / TipoProducto. Así:
//   • Estado (NC), fecha de afectación (dia/mes/anio_af), monto y entidad salen de `ventas`.
//   • Una venta como NC → resta en su mes de AF; si no, cuenta en su mes de venta (CV).
//   • TipoBase: respeta el de ventas_realzza (Realzza tal cual / CALL manual); si está
//     vacío, marca 'CALL' por derivación Call (gestion_call) — EXCEPTO Brenda (vende como
//     Realzza); si tampoco hay CALL, usa la derivación Realzza (gestion_realzza, misma que
//     ve la Atribución) — así una venta ya derivada en el módulo de Atribución pero aún no
//     "Cruzada" (consolidada a la columna tipo_base) no se cuenta como "sin tipo de base".
app.get('/ventas-realzza/modulo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    res.set('Cache-Control', 'no-store');
    await ensureAtribRealzza();
    const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
    // es_anulada: anulada (NC/incautación/error/moras) EN EL MISMO MES de la venta → no
    // cuenta ni sale en el detalle. es_refacturacion: re-venta tras una NC de un mes
    // anterior → no cuenta (la original ya contó). Ver REFACT_CTE. Montos sin cambios.
    const rows = await cached(`realzza/modulo|v5|${anio}`, req.query.fresh, async () => (await pgPool.query(`
      WITH ${MAPA_SQL_CALL_ACTIVO},${NC_ORIG_CTE('$2')},
      per AS MATERIALIZED (
        SELECT codigo_cv, fecha_cv, regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni,
               (UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto
        FROM ventas WHERE sede ILIKE '%REALZZA%' AND (anio_cv = $2 OR anio_af = $2)
      ),
      refact AS (SELECT DISTINCT p.codigo_cv FROM per p ${REFACT_JOIN('p')})
      SELECT v.codigo_cv, ${ANULADA_MISMO_MES_SQL('v.')} AS es_anulada, (rf.codigo_cv IS NOT NULL) AS es_refacturacion, v.dia_cv, v.mes_cv, v.anio_cv, v.sede, v.monto_consolidado, v.cuota_inicial,
             v.doc_identidad, v.productos, v.cuotas, v.estado_venta, v.entidad, v.vendedor,
             COALESCE(r.asesor_venta, v.asesor_venta) AS asesor_venta,
             v.tipo_credito, COALESCE(r.tipo_producto, v.estado_tipo_producto) AS tipo_producto,
             v.cliente_venta, v.dia_af, v.mes_af, v.anio_af,
             -- sin_derivacion se calcula EN VIVO (igual que Atribución Realzza): es true
             -- solo si NO hay derivación en gestion_realzza para ese DNI (≤31 días antes de
             -- la venta) y la venta es ago-2026+. NO se lee la columna congelada de
             -- ventas_realzza (quedaba desactualizada al derivar después de consolidar).
             (grz.marca_temporal IS NULL AND (v.anio_cv > 2026 OR (v.anio_cv = 2026 AND v.mes_cv >= 8))) AS sin_derivacion,
             COALESCE(r.extranjero, false) AS extranjero,
             COALESCE(r.asesor_manual, false) AS asesor_manual,
             COALESCE(NULLIF(r.tipo_base,''),
               CASE WHEN m.cc IS NOT NULL AND UPPER(COALESCE(v.vendedor,'')) NOT LIKE '%BERNAL BAZAN BRENDA%' AND UPPER(TRIM(g.asesor_contact)) <> UPPER(TRIM(COALESCE(v.vendedor,''))) THEN 'CALL' END,
               NULLIF(grz.tipo_base, '')) AS tipo_base
      FROM ventas v
      LEFT JOIN ventas_realzza r ON r.codigo_cv = v.codigo_cv
      LEFT JOIN LATERAL (
        SELECT gc.asesor_contact FROM gestion_call gc
        WHERE regexp_replace(gc.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
          AND gc.motivo_interes = ANY($1)
          AND gc.marca_temporal::date <= v.fecha_cv
          AND v.fecha_cv - gc.marca_temporal::date <= 31
        ORDER BY gc.marca_temporal DESC LIMIT 1
      ) g ON true
      LEFT JOIN LATERAL (
        SELECT gr.marca_temporal, gr.tipo_base FROM gestion_realzza gr
        WHERE regexp_replace(gr.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
          AND gr.motivo_interes = ANY($3)
          AND gr.marca_temporal::date <= v.fecha_cv
          AND v.fecha_cv - gr.marca_temporal::date <= 31
        ORDER BY gr.marca_temporal DESC LIMIT 1
      ) grz ON true
      LEFT JOIN mapa m ON UPPER(TRIM(g.asesor_contact)) = m.nombre
      LEFT JOIN refact rf ON rf.codigo_cv = v.codigo_cv
      WHERE v.sede ILIKE '%REALZZA%' AND (v.anio_cv = $2 OR v.anio_af = $2)`, [DERIV_MOTIVOS, anio, DERIV_MOTIVOS_RZ])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-realzza/modulo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Tienda Realzza por etiqueta de sede de la venta: 'SEDE RETAIL REALZZA PIURA' / 'LIMA';
// cualquier otra Realzza ('SEDE REALZZA STORE') = Chiclayo. ?tienda= acepta REALZZA,
// REALZZA PIURA, REALZZA LIMA (cualquier otro valor = todas).
function tiendaRzParam(q) {
  const t = String(q || '').trim().toUpperCase();
  return ['REALZZA', 'REALZZA PIURA', 'REALZZA LIMA'].includes(t) ? t : '';
}
function sedeTiendaSQL(col, tienda) {
  const s = `UPPER(${col})`;
  if (tienda === 'REALZZA PIURA') return `AND ${s} LIKE '%PIURA%'`;
  if (tienda === 'REALZZA LIMA') return `AND ${s} LIKE '%LIMA%'`;
  if (tienda === 'REALZZA') return `AND ${s} NOT LIKE '%PIURA%' AND ${s} NOT LIKE '%LIMA%'`;
  return '';
}


// GET /ventas-realzza/motos-vendedor?anio=&mes=
//   Motos (estado_tipo_producto LIKE '%MOTO%', cualquier entidad) por VENDEDOR DE LA VENTA
//   en Realzza, contadas "al cierre del mes" (sin anuladas del mismo mes ni refacturaciones
//   de NC de meses anteriores), para el mes pedido y los 3 anteriores. Lo usa
//   "Evaluación y Plan de Desarrollo por Vendedor" (meta 12 motos → EN FOCO / FUERA DE FOCO).
//   También devuelve las ventas totales (todas las líneas) y `corte` = última fecha_cv cargada.
app.get('/ventas-realzza/motos-vendedor', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const hoy = new Date();
    const anio = parseInt(req.query.anio, 10) || hoy.getFullYear();
    const mes = parseInt(req.query.mes, 10) || (hoy.getMonth() + 1);
    const ini = new Date(anio, mes - 1 - 3, 1);
    const aIni = ini.getFullYear(), mIni = ini.getMonth() + 1;
    const data = await cached(`ventas-realzza-motos-vendedor|v1|${anio}|${mes}`, req.query.fresh, async () => {
      const { rows } = await pgPool.query(`
        WITH per AS MATERIALIZED (
          SELECT v.codigo_cv, v.fecha_cv, v.anio_cv, v.mes_cv, v.estado_venta, v.anio_af, v.mes_af,
                 UPPER(TRIM(COALESCE(v.vendedor,''))) AS vendedor,
                 regexp_replace(COALESCE(v.doc_identidad,''), '\\D', '', 'g') AS dni,
                 (UPPER(COALESCE(v.estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto
          FROM ventas v
          WHERE v.sede ILIKE '%REALZZA%'
            AND (v.anio_cv, v.mes_cv) >= ($2::int, $3::int) AND (v.anio_cv, v.mes_cv) <= ($4::int, $5::int)
        ),
        ${NC_ORIG_CTE('$1::int')},
        refact AS (SELECT DISTINCT p.codigo_cv FROM per p ${REFACT_JOIN('p')})
        SELECT vendedor, anio_cv AS anio, mes_cv AS mes,
               COUNT(*) FILTER (WHERE es_moto)::int AS motos,
               COUNT(*)::int AS ventas
        FROM per
        WHERE vendedor <> '' AND NOT ${ANULADA_MISMO_MES_SQL()} AND codigo_cv NOT IN (SELECT codigo_cv FROM refact)
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3`, [aIni, aIni, mIni, anio, mes]);
      const c = await pgPool.query(`SELECT to_char(MAX(fecha_cv),'YYYY-MM-DD') AS corte FROM ventas WHERE sede ILIKE '%REALZZA%'`);
      return { anio, mes, corte: c.rows[0]?.corte || null, rows };
    });
    res.json(data);
  } catch (e) { console.error('❌ GET /ventas-realzza/motos-vendedor:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/ventas-cliente?desde=&hasta=   (aaaa-mm-dd, por fecha de venta)
//   Ventas Realzza válidas con el DNI del cliente, para saber qué AGENDAMIENTOS terminaron
//   en venta (Cierre de Gestión → Reporte de objetivos → Atención de agendamientos).
//   Mismo criterio "al cierre del mes": sin anuladas del mismo mes, sin refacturaciones y
//   sin obsequios (monto 0). `corte` = última fecha_cv cargada de Realzza.
app.get('/ventas-realzza/ventas-cliente', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const desde = String(req.query.desde || ''), hasta = String(req.query.hasta || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
    return res.status(400).json({ success: false, message: 'desde y hasta (aaaa-mm-dd) son obligatorios.' });
  }
  try {
    const { rows } = await pgPool.query(`
      WITH per AS MATERIALIZED (
        SELECT v.codigo_cv, v.fecha_cv, v.anio_cv, v.mes_cv, v.estado_venta, v.anio_af, v.mes_af,
               v.vendedor, v.sede, v.productos, v.monto_consolidado, v.cliente_venta,
               regexp_replace(COALESCE(v.doc_identidad,''), '\\D', '', 'g') AS dni,
               (UPPER(COALESCE(v.estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto
        FROM ventas v
        WHERE v.sede ILIKE '%REALZZA%' AND v.fecha_cv >= $2::date AND v.fecha_cv <= $3::date
      ),
      ${NC_ORIG_CTE('$1::int')},
      refact AS (SELECT DISTINCT p.codigo_cv FROM per p ${REFACT_JOIN('p')})
      SELECT codigo_cv, to_char(fecha_cv,'YYYY-MM-DD') AS fecha, dni, cliente_venta AS cliente,
             vendedor, sede, productos, monto_consolidado::float AS monto, es_moto
      FROM per
      WHERE dni <> '' AND COALESCE(monto_consolidado,0) > 0
        AND NOT ${ANULADA_MISMO_MES_SQL()} AND codigo_cv NOT IN (SELECT codigo_cv FROM refact)
      ORDER BY fecha_cv, codigo_cv`, [parseInt(desde.slice(0, 4), 10), desde, hasta]);
    const c = await pgPool.query(`SELECT to_char(MAX(fecha_cv),'YYYY-MM-DD') AS corte FROM ventas WHERE sede ILIKE '%REALZZA%'`);
    res.json({ corte: c.rows[0]?.corte || null, rows });
  } catch (e) { console.error('❌ GET /ventas-realzza/ventas-cliente:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/motos-fuente?anioDesde=&mesDesde=&anioHasta=&mesHasta=
//   Solo MOTOS (estado_tipo_producto LIKE '%MOTO%') de Realzza, operaciones NETAS
//   (− NC/incautaciones arrastradas) por mes, agrupadas en 2 fuentes:
//   · KOMMO   = tipo_base IN ('KOMMO', 'BBDD KOMMO')
//   · MARKET PLACE = tipo_base = 'MARKET PLACE'
//   tipo_base se resuelve IGUAL que /ventas-realzza/modulo (ventas_realzza, con
//   fallback a 'CALL' por derivación Call, y si tampoco hay CALL, a la derivación
//   Realzza vía gestion_realzza — misma que ve la Atribución de Ventas).
app.get('/ventas-realzza/motos-fuente', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const hoy = new Date();
    const anioDesde = parseInt(req.query.anioDesde, 10) || hoy.getFullYear();
    const mesDesde = parseInt(req.query.mesDesde, 10) || 1;
    const anioHasta = parseInt(req.query.anioHasta, 10) || hoy.getFullYear();
    const mesHasta = parseInt(req.query.mesHasta, 10) || (hoy.getMonth() + 1);

    const tienda = tiendaRzParam(req.query.tienda);
    const rows = await cached(`ventas-realzza-motos-fuente|v5|${anioDesde}|${mesDesde}|${anioHasta}|${mesHasta}|${tienda}`, req.query.fresh, async () => (await pgPool.query(`
      WITH ${MAPA_SQL_CALL_ACTIVO},
      base AS (
        SELECT v.codigo_cv, v.estado_venta, v.anio_cv, v.mes_cv, v.anio_af, v.mes_af, v.fecha_cv,
          regexp_replace(COALESCE(v.doc_identidad,''), '\\D', '', 'g') AS dni,
          COALESCE(NULLIF(r.tipo_base,''),
            CASE WHEN m.cc IS NOT NULL AND UPPER(COALESCE(v.vendedor,'')) NOT LIKE '%BERNAL BAZAN BRENDA%' AND UPPER(TRIM(g.asesor_contact)) <> UPPER(TRIM(COALESCE(v.vendedor,''))) THEN 'CALL' END,
            NULLIF(grz.tipo_base, '')) AS tipo_base
        FROM ventas v
        LEFT JOIN ventas_realzza r ON r.codigo_cv = v.codigo_cv
        LEFT JOIN LATERAL (
          SELECT gc.asesor_contact FROM gestion_call gc
          WHERE regexp_replace(gc.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
            AND gc.motivo_interes = ANY($1)
            AND gc.marca_temporal::date <= v.fecha_cv
            AND v.fecha_cv - gc.marca_temporal::date <= 31
          ORDER BY gc.marca_temporal DESC LIMIT 1
        ) g ON true
        LEFT JOIN LATERAL (
          SELECT gr.tipo_base FROM gestion_realzza gr
          WHERE regexp_replace(gr.dni_cliente, '\\D', '', 'g') = regexp_replace(v.doc_identidad, '\\D', '', 'g')
            AND gr.motivo_interes = ANY($6)
            AND gr.marca_temporal::date <= v.fecha_cv
            AND v.fecha_cv - gr.marca_temporal::date <= 31
          ORDER BY gr.marca_temporal DESC LIMIT 1
        ) grz ON true
        LEFT JOIN mapa m ON UPPER(TRIM(g.asesor_contact)) = m.nombre
        WHERE v.sede ILIKE '%REALZZA%' AND UPPER(COALESCE(v.estado_tipo_producto,'')) LIKE '%MOTO%'
          ${sedeTiendaSQL('v.sede', tienda)}
      ),
      cat AS (
        SELECT *,
          CASE WHEN UPPER(COALESCE(tipo_base,'')) IN ('KOMMO', 'BBDD KOMMO') THEN 'KOMMO'
               WHEN UPPER(COALESCE(tipo_base,'')) = 'MARKET PLACE' THEN 'MARKETPLACE'
               ELSE NULL END AS grupo
        FROM base
      ),
      -- # motos al cierre del mes (ver REFACT_CTE): sin anuladas del mismo mes ni refacturaciones.
      ${NC_ORIG_CTE('$2::int')},
      cat2 AS (SELECT *, true AS es_moto FROM cat),
      refact AS (SELECT DISTINCT p.codigo_cv FROM cat2 p ${REFACT_JOIN('p')})
      SELECT anio_cv AS anio, mes_cv AS mes, grupo, COUNT(*)::int AS ops
      FROM cat
      WHERE grupo IS NOT NULL AND NOT ${ANULADA_MISMO_MES_SQL()} AND codigo_cv NOT IN (SELECT codigo_cv FROM refact)
        AND (anio_cv, mes_cv) >= ($2::int, $3::int) AND (anio_cv, mes_cv) <= ($4::int, $5::int)
      GROUP BY 1, 2, 3
      ORDER BY 1, 2, 3`,
      [DERIV_MOTIVOS, anioDesde, mesDesde, anioHasta, mesHasta, DERIV_MOTIVOS_RZ])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-realzza/motos-fuente:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /ventas-realzza/evolutivo — neto REAL mensual para el gráfico evolutivo.
// Por mes = ventas (Realzza-store, por mes de VENTA, congelado) − NC/incautaciones por su
// PROPIO mes de afectación (mismo mes → netea a 0; mes posterior → resta sola, sin tocar
// el mes de la venta — igual criterio que /reporte-global). Se acota a los meses que ya
// tienen ventas en ventas_realzza (evita meses viejos con solo-NC en negativo).
app.get('/ventas-realzza/evolutivo', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAtribRealzza();
    const tienda = tiendaRzParam(req.query.tienda);
    const { rows } = await pgPool.query(`
      WITH meses AS (
        -- Acotado a la MISMA tienda del filtro: sin esto, Piura/Lima (recién abiertas)
        -- heredaban todo el historial de meses de Chiclayo (la más antigua) y el
        -- gráfico arrancaba años antes de que esa tienda vendiera algo, todo en S/0.
        SELECT DISTINCT anio_cv AS anio, mes_cv AS mes FROM ventas_realzza
        WHERE UPPER(COALESCE(estado_venta,'')) NOT LIKE '%NOTA DE%' AND UPPER(COALESCE(estado_venta,'')) NOT LIKE '%INCAUTAC%'
          AND monto_consolidado > 0
          AND anio_cv IS NOT NULL AND mes_cv IS NOT NULL
          ${sedeTiendaSQL('sede', tienda)}
      ),
      ven AS (
        SELECT anio_cv AS anio, mes_cv AS mes, SUM(monto_consolidado) AS monto FROM ventas
        WHERE sede ILIKE '%REALZZA%' AND monto_consolidado > 0
          ${sedeTiendaSQL('sede', tienda)}
        GROUP BY anio_cv, mes_cv
      ),
      nc AS (
        -- Resta en SU PROPIO mes de afectación (AF): mismo mes de la venta → netea a 0
        -- (ven ya la cuenta completa); mes posterior → resta sola, sin tocar el mes de venta.
        SELECT n.anio_af AS anio, n.mes_af AS mes, SUM(n.monto_consolidado) AS monto FROM ventas n
        WHERE n.sede ILIKE '%REALZZA%' ${sedeTiendaSQL('n.sede', tienda)}
          AND (UPPER(COALESCE(n.estado_venta,'')) LIKE '%NOTA DE%' OR UPPER(COALESCE(n.estado_venta,'')) LIKE '%INCAUTAC%')
          AND n.anio_af IS NOT NULL AND n.mes_af IS NOT NULL
        GROUP BY n.anio_af, n.mes_af
      )
      SELECT m.anio, m.mes,
             ROUND(COALESCE(ven.monto,0))::int AS ventas,
             ROUND(COALESCE(nc.monto,0))::int AS nc,
             ROUND(COALESCE(ven.monto,0) - COALESCE(nc.monto,0))::int AS neto
      FROM meses m
      LEFT JOIN ven ON ven.anio = m.anio AND ven.mes = m.mes
      LEFT JOIN nc  ON nc.anio  = m.anio AND nc.mes  = m.mes
      WHERE m.anio > 0 AND m.mes > 0
      ORDER BY m.anio, m.mes`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ventas-realzza/evolutivo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🧲 LEADS KOMMO (Call / Realzza) — para la "maduración de leads"
// Solo se usan para contar los LEADS INGRESADOS por mes (fecha de creación).
// La maduración (meses lead→venta) se calcula aparte cruzando ventas con la
// gestión KOMMO por DNI (en el frontend). Estas tablas guardan la data cruda.
// ─────────────────────────────────────────────────────────────────────────────
const LEADS_COLS = [
  'id', 'nombre_lead', 'contacto_principal', 'responsable', 'embudo',
  'dia_cr', 'mes_cr', 'anio_cr', 'ultima_modificacion', 'modificado_por', 'etiquetas',
  'nombre_cliente', 'estado', 'pipeline_id', 'status_id', 'responsible_user_id',
];
// Parser tolerante para la "Fecha de creación" de Kommo (dd.mm.yyyy / dd/mm/yyyy,
// con o sin hora). Devuelve {d, m, y}.
function parseFechaDMY(v) {
  if (v instanceof Date && !isNaN(v)) return { d: v.getDate(), m: v.getMonth() + 1, y: v.getFullYear() };
  if (typeof v === 'number') {
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    if (!isNaN(d)) return { d: d.getUTCDate(), m: d.getUTCMonth() + 1, y: d.getUTCFullYear() };
  }
  const s = String(v || '').trim();
  if (!s) return { d: null, m: null, y: null };
  const parte = s.split(/[ T]/)[0];
  const p = parte.split(/[\/.\-]/).map(x => parseInt(x, 10));
  if (p.length >= 3 && !p.some(isNaN)) {
    if (p[0] > 31) return { y: p[0], m: p[1], d: p[2] };   // yyyy-mm-dd
    return { d: p[0], m: p[1], y: p[2] };                   // dd/mm/yyyy
  }
  return { d: null, m: null, y: null };
}
function mapLeadRow(r) {
  const id = toInt(pickCol(r, 'ID', 'Id', 'id'));
  if (id === null) return null;
  const f = parseFechaDMY(pickCol(r, 'Fecha de creación', 'Fecha de creacion', 'FECHA DE CREACIÓN', 'fecha_creacion'));
  return [
    id,
    toStr(pickCol(r, 'Nombre del lead', 'nombre_lead')),
    toStr(pickCol(r, 'Contacto principal', 'contacto_principal')),
    toStr(pickCol(r, 'Responsable', 'responsable')),
    toStr(pickCol(r, 'Embudo de ventas', 'embudo')),
    f.d, f.m, f.y,
    toStr(pickCol(r, 'Última modificación el', 'Ultima modificacion el', 'ultima_modificacion')),
    toStr(pickCol(r, 'Modificado por', 'modificado_por')),
    toStr(pickCol(r, 'Etiquetas del lead', 'etiquetas')),
    toStr(pickCol(r, 'Nombre del cliente', 'nombre_cliente')),
    toStr(pickCol(r, 'Estado', 'estado')),
    null, null, null, // pipeline_id/status_id/responsible_user_id: no vienen en el Excel
  ];
}
const leadsDdl = (t) => `
  CREATE TABLE IF NOT EXISTS ${t} (
    id            BIGINT PRIMARY KEY,
    nombre_lead   TEXT, contacto_principal TEXT, responsable TEXT, embudo TEXT,
    dia_cr SMALLINT, mes_cr SMALLINT, anio_cr SMALLINT,
    ultima_modificacion TEXT, modificado_por TEXT, etiquetas TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS nombre_cliente TEXT;
  ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS estado TEXT;
  ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS pipeline_id BIGINT;
  ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS status_id BIGINT;
  ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS responsible_user_id BIGINT;
  CREATE INDEX IF NOT EXISTS ix_${t}_anio_mes ON ${t} (anio_cr, mes_cr);
  CREATE INDEX IF NOT EXISTS ix_${t}_pipeline ON ${t} (pipeline_id);
  ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS cuenta TEXT NOT NULL DEFAULT 'CIX';`;
// Filtro de tienda sobre los leads Realzza (embudo con sufijo PIURA/LIMA). Chiclayo además
// excluye la cuenta Piura/Lima: un lead suyo en un embudo sin sufijo (p.ej. el "Embudo de
// ventas" general antes de asignarse) no es de Chiclayo — solo sale en "todas".
function leadsTiendaSQL(tienda) {
  if (!tienda) return '';
  const base = sedeTiendaSQL('embudo', tienda);
  return tienda === 'REALZZA' ? `${base} AND COALESCE(cuenta,'CIX') <> 'PL'` : base;
}
const LEADS = {
  call:    { tabla: 'leads_kommo_call',    cargas: 'leads_kommo_call_cargas' },
  realzza: { tabla: 'leads_kommo_realzza', cargas: 'leads_kommo_realzza_cargas' },
};
// `modificado_por` es la base para decidir si un lead está "respondido" (Listado Kommo
// Realzza, Auditoría Kommo). Algunas sincronizaciones de Kommo devuelven ese campo en
// blanco para un lead que YA tenía un responsable real (p.ej. un cambio disparado por
// automatización del CRM, no por una persona) — si se sobreescribe sin más, un lead ya
// respondido vuelve a aparecer como "no respondido". Por eso NO se pisa con un valor
// vacío: solo se actualiza cuando Kommo trae un `modificado_por` con contenido real.
// La referencia al valor actual va calificada como "t.modificado_por" (ver el alias
// "AS t" en upsertLeadsChunk): sin calificar, Postgres la toma como ambigua entre la
// fila objetivo y EXCLUDED dentro de un INSERT ... ON CONFLICT con VALUES multi-fila
// (probado: el mismo UPDATE sin alias falla con "column reference is ambiguous" y
// rompía CADA upsert de la sincronización, sin escribir nada ni avisar bien el error).
const leadsSet = LEADS_COLS.slice(1).map(c => c === 'modificado_por'
  ? `modificado_por = COALESCE(NULLIF(EXCLUDED.modificado_por, ''), t.modificado_por)`
  : `${c} = EXCLUDED.${c}`
).join(', ') + ', updated_at = now()';
const leadsSchemaLista = {};
async function ensureLeadsSchema(canal) {
  const c = LEADS[canal];
  if (!pgPool || !c || leadsSchemaLista[canal]) return;
  await pgPool.query(`
    ${leadsDdl(c.tabla)}
    CREATE TABLE IF NOT EXISTS ${c.cargas} (
      id BIGSERIAL PRIMARY KEY, cargado_por TEXT, archivo TEXT, filas INTEGER,
      insertados INTEGER, actualizados INTEGER, creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
  leadsSchemaLista[canal] = true;
}
async function upsertLeadsChunk(client, tabla, chunk) {
  const params = [];
  const tuples = chunk.map((row, i) => {
    const base = i * LEADS_COLS.length; params.push(...row);
    return '(' + LEADS_COLS.map((_, j) => `$${base + j + 1}`).join(',') + ')';
  });
  const sql = `INSERT INTO ${tabla} AS t (${LEADS_COLS.join(',')}) VALUES ${tuples.join(',')}
    ON CONFLICT (id) DO UPDATE SET ${leadsSet} RETURNING (xmax = 0) AS inserted`;
  const { rows } = await client.query(sql, params);
  let inserted = 0; for (const r of rows) if (r.inserted) inserted++;
  return { inserted, updated: rows.length - inserted };
}
// ─────────────────────────────────────────────────────────────────────────────
// 🔌 KOMMO API — sincronización directa de leads (reemplaza la subida manual del
// Excel). Usa el token de larga duración de la integración privada "Conversaciones
// Koomo" (KOMMO_LONG_LIVED_TOKEN/KOMMO_SUBDOMAIN en el .env). Solo lee metadata del
// lead (quién, cuándo, en qué embudo/estado) — el CONTENIDO del chat sigue sin
// disponible hasta que Kommo vincule el canal de mensajería a esta integración.
// ─────────────────────────────────────────────────────────────────────────────
// Cuentas de Kommo de Realzza. Todas se guardan en leads_kommo_realzza (columna `cuenta`);
// la tienda sale del nombre del embudo (sufijo PIURA / LIMA; sin sufijo = Chiclayo).
//   · CIX = cuenta original (Chiclayo)       → KOMMO_LONG_LIVED_TOKEN / KOMMO_SUBDOMAIN
//   · PL  = cuenta aparte de Piura y Lima    → KOMMO_RZ_PL_TOKEN / KOMMO_RZ_PL_SUBDOMAIN
// marca = cargado_por de sus cargas: de ahí parte el próximo sync incremental de esa cuenta.
const KOMMO_CUENTAS = [
  { cuenta: 'CIX', nombre: 'Chiclayo',   tokenEnv: 'KOMMO_LONG_LIVED_TOKEN', subEnv: 'KOMMO_SUBDOMAIN',       marca: 'Sincronización Kommo API' },
  { cuenta: 'PL',  nombre: 'Piura/Lima', tokenEnv: 'KOMMO_RZ_PL_TOKEN',      subEnv: 'KOMMO_RZ_PL_SUBDOMAIN', marca: 'Sincronización Kommo API PL' },
];
const kommoCuentaCtx = new AsyncLocalStorage();   // cuenta activa durante un sync
const kommoCuentaConfigurada = (k) => !!(process.env[k.tokenEnv] && process.env[k.subEnv]);
async function kommoFetch(path, intento = 1) {
  const k = kommoCuentaCtx.getStore() || KOMMO_CUENTAS[0];
  const token = process.env[k.tokenEnv];
  const sub = process.env[k.subEnv];
  if (!token || !sub) throw new Error(`Kommo ${k.nombre} no configurado (faltan ${k.tokenEnv} / ${k.subEnv} en el .env).`);
  let resp;
  try {
    resp = await fetch(`https://${sub}.kommo.com${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    // Error de red (socket cerrado, timeout, DNS…) — normal en una sincronización
    // larga de miles de llamadas. Reintenta con backoff en vez de tirar todo el sync.
    if (intento <= 5) {
      await new Promise(r => setTimeout(r, intento * 1000));
      return kommoFetch(path, intento + 1);
    }
    throw e;
  }
  if (resp.status === 204) return null;
  // Rate-limit de Kommo (429) o error transitorio del lado del servidor: reintenta
  // con backoff en vez de tirar el sync completo por una sola llamada saturada.
  if ((resp.status === 429 || resp.status >= 500) && intento <= 5) {
    const espera = Number(resp.headers.get('Retry-After')) * 1000 || intento * 1000;
    await new Promise(r => setTimeout(r, espera));
    return kommoFetch(path, intento + 1);
  }
  if (!resp.ok) throw new Error(`Kommo API ${path} -> ${resp.status}`);
  return resp.json();
}
// unix seconds (Kommo) → {d,m,y,raw} en America/Lima (mismo criterio que ahoraLima() en gestion.js).
function kommoFechaLima(unixSeconds) {
  if (!unixSeconds) return { d: null, m: null, y: null, raw: '' };
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(unixSeconds * 1000));
  const p = {}; for (const x of parts) if (x.type !== 'literal') p[x.type] = x.value;
  const hh = p.hour === '24' ? '00' : p.hour;
  return { d: +p.day, m: +p.month, y: +p.year, raw: `${+p.day}/${+p.month}/${+p.year} ${hh}:${p.minute}` };
}
// Embudos (pipelines) + estados (statuses, por pipeline) + usuarios. SIEMPRE se
// piden frescos (sin caché): si alguien renombra un embudo en Kommo, el próximo
// sync debe reflejarlo de inmediato — son solo 2 llamadas extra, nada caro.
async function kommoMapas() {
  const [pipelinesRes, usersRes] = await Promise.all([
    kommoFetch('/api/v4/leads/pipelines'),
    kommoFetch('/api/v4/users?limit=250'),
  ]);
  const embudos = new Map(), estados = new Map();
  for (const p of pipelinesRes?._embedded?.pipelines || []) {
    embudos.set(p.id, p.name);
    for (const s of p._embedded?.statuses || []) estados.set(s.id, s.name);
  }
  const usuarios = new Map();
  for (const u of usersRes?._embedded?.users || []) usuarios.set(u.id, u.name);
  return { embudos, estados, usuarios };
}
// Corre `trabajador` sobre `items` con a lo más `limite` llamadas en paralelo a la
// vez (evita saturar el rate-limit de Kommo pidiendo todo de un solo golpe).
async function kommoConcurrente(items, limite, trabajador) {
  const resultados = new Array(items.length);
  let i = 0;
  async function siguiente() {
    while (i < items.length) {
      const idx = i++;
      resultados[idx] = await trabajador(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limite, items.length) }, siguiente));
  return resultados;
}
// Trae TODOS los leads que cumplan el filtro dado (query string de /api/v4/leads),
// paginando por ventanas de 5 páginas en paralelo hasta agotar resultados (una
// cuenta con decenas de miles de leads sería demasiado lenta pidiendo de a una).
// Kommo responde 204 (sin cuerpo) en la página siguiente a la última — kommoFetch
// devuelve null en ese caso, y ESO sí marca el final real de la paginación. Una
// página que falla (red caída, error tras agotar reintentos) es otra cosa: si se
// tratara igual que un 204, un solo fallo transitorio cortaría la sincronización
// ahí mismo y, como se pagina ordenando por updated_at desc, TODOS los leads más
// antiguos que esa página (incluido cualquiera que un asesor acabe de responder)
// quedarían sin traer — y como el próximo sync solo mira hacia adelante desde
// "ahora", jamás se recuperarían. Por eso una página fallida se marca aparte y NO
// corta el bucle: se pierde solo esa página puntual, pero se sigue agotando el
// resto de las páginas reales.
// `onLote(leadsDeEsaPagina)` se llama apenas cada página llega (no al final con
// todo junto): como Kommo ordena por updated_at desc, los leads más recientes
// (los que más importa ver "ya respondidos" — el mes actual, lo que un asesor
// contestó hoy) quedan guardados en la base dentro de los primeros segundos,
// mientras el resto de la cuenta se sigue trayendo por detrás. Es lo mismo
// trabajo de siempre, solo que "por etapas" en vez de esperar a juntarlo todo.
async function kommoListarLeadsPorFiltro(filtroQS, onLote) {
  const FALLO = Symbol('fallo');
  const VENTANA = 3;
  for (let base = 1; base <= 300; base += VENTANA) {
    const paginas = Array.from({ length: VENTANA }, (_, i) => base + i);
    const resultados = await kommoConcurrente(paginas, VENTANA, async p => {
      const data = await kommoFetch(`/api/v4/leads?${filtroQS}&with=contacts&limit=250&page=${p}`).catch(e => {
        console.error(`⚠️ Kommo: falló la página ${p} de la sincronización, se reintentará en la próxima corrida:`, e.message);
        return FALLO;
      });
      const lote = data !== FALLO ? (data?._embedded?.leads || []) : [];
      if (lote.length) await onLote(lote);
      return data;
    });
    let terminado = false;
    for (const data of resultados) {
      if (data === FALLO) continue;
      const lote = data?._embedded?.leads || [];
      if (!data || lote.length < 250) terminado = true;
    }
    if (terminado) break;
  }
}
// Resuelve el nombre real del cliente (contacto principal) en lotes de /api/v4/contacts
// (5 lotes en paralelo a la vez) y lo agrega como _nombreContacto en cada lead.
async function kommoResolverNombresContacto(leads) {
  const idsContacto = [...new Set(leads.map(l => l._embedded?.contacts?.[0]?.id).filter(Boolean))];
  const lotes = [];
  for (let i = 0; i < idsContacto.length; i += 100) lotes.push(idsContacto.slice(i, i + 100));
  const nombresContacto = new Map();
  await kommoConcurrente(lotes, 3, async lote => {
    const qs = lote.map(id => `filter[id][]=${id}`).join('&');
    const data = await kommoFetch(`/api/v4/contacts?${qs}&limit=250`);
    for (const c of data?._embedded?.contacts || []) nombresContacto.set(c.id, c.name);
  });
  return leads.map(l => ({ ...l, _nombreContacto: nombresContacto.get(l._embedded?.contacts?.[0]?.id) || '' }));
}
// Si se pasa [desdeUnix, hastaUnix] trae SOLO los leads con actividad en ese rango
// (sin importar cuándo fueron creados — así un lead viejo con una etiqueta o
// respuesta nueva se refresca igual). Sin rango, trae la cuenta completa (primer
// sync, o cuando se pide forzar un refresco total). `onLote` recibe cada página ya
// con el nombre del contacto resuelto, lista para guardar — paginar ordenando por
// updated_at en una cuenta con actividad constante puede repetir un lead en dos
// páginas si se reordena justo entre pedidos, pero guardarlo dos veces es
// inofensivo (es un upsert), así que ya no hace falta juntar todo para deduplicar.
async function kommoListarLeads(desdeUnix, hastaUnix, onLote) {
  const filtro = desdeUnix
    ? `filter[updated_at][from]=${desdeUnix}&filter[updated_at][to]=${hastaUnix}&order[updated_at]=desc`
    : 'order[updated_at]=desc';
  await kommoListarLeadsPorFiltro(filtro, async (lote) => {
    const conNombres = await kommoResolverNombresContacto(lote);
    await onLote(conNombres);
  });
}
// Timestamp (unix) de la última sincronización CONTRA LA API de Kommo (no cuenta
// las subidas manuales de Excel) — se usa como punto de partida para traer solo lo
// que cambió desde entonces, en vez de la cuenta completa cada vez.
async function kommoUltimoSyncUnix(c, marca = 'Sincronización Kommo API') {
  const { rows } = await pgPool.query(
    `SELECT EXTRACT(EPOCH FROM creado_en)::bigint AS t FROM ${c.cargas}
     WHERE cargado_por = $1 ORDER BY creado_en DESC LIMIT 1`, [marca]);
  return rows[0]?.t ? Number(rows[0].t) : 0;
}

function registrarLeads(canal, ruta) {
  const c = LEADS[canal];
  app.post(`/${ruta}/import`, upload.single('archivo'), async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    if (!req.file) return res.status(400).json({ success: false, message: 'No se recibió archivo (campo "archivo").' });
    try {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const raw = XLSX.utils.sheet_to_json(ws, { defval: '' });
      const byId = new Map();
      for (const r of raw) { const m = mapLeadRow(r); if (m) byId.set(m[0], m); }
      const rows = Array.from(byId.values());
      if (rows.length === 0) return res.status(400).json({ success: false, message: 'El archivo no tiene filas válidas (falta la columna ID).' });
      await ensureLeadsSchema(canal);
      const client = await pgPool.connect();
      let insertados = 0, actualizados = 0;
      try {
        await client.query('BEGIN');
        const CHUNK = 1000;
        for (let i = 0; i < rows.length; i += CHUNK) {
          const r = await upsertLeadsChunk(client, c.tabla, rows.slice(i, i + CHUNK));
          insertados += r.inserted; actualizados += r.updated;
        }
        await client.query(`INSERT INTO ${c.cargas} (cargado_por, archivo, filas, insertados, actualizados) VALUES ($1,$2,$3,$4,$5)`,
          [toStr(req.body && req.body.cargado_por), req.file.originalname || null, rows.length, insertados, actualizados]);
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
      res.json({ success: true, filas: rows.length, insertados, actualizados, updated_at: new Date().toISOString() });
    } catch (error) {
      console.error(`❌ Error en POST /${ruta}/import:`, error);
      res.status(500).json({ success: false, message: 'No se pudo importar el archivo.' });
    }
  });
  // Esta cuenta de Kommo es SOLO de Realzza — Call tiene su propia cuenta de Kommo
  // aparte (no esta) y sigue 100% con el Excel manual, sin tocar.
  if (canal === 'realzza') {
  // Una cuenta con decenas de miles de leads puede tardar varios MINUTOS en traerse
  // completa de Kommo — demasiado para que una sola petición HTTP la espere (Render/
  // Cloudflare la cortan mucho antes, y el navegador se queda "cargando" para
  // siempre sin saberlo). Por eso el POST de abajo solo DISPARA el trabajo y
  // responde al toque; el trabajo real corre en segundo plano y el front consulta
  // su avance con GET /sync-kommo/estado (polling) en vez de esperar la respuesta.
  let kommoSyncEstado = { enProgreso: false, inicio: null, resultado: null, error: null };

  // Guarda cada página apenas llega (ver kommoListarLeadsPorFiltro) en vez de
  // esperar a tener TODA la cuenta en memoria para recién ahí escribir en la base.
  // Dos ventajas: (1) como Kommo entrega lo más reciente primero, el mes actual —
  // lo que de verdad importa para saber quién ya respondió — queda guardado y
  // visible dentro de los primeros segundos, aunque el resto de la cuenta siga
  // trayéndose por detrás; (2) cada lote es su propio upsert corto, sin mantener
  // una sola transacción abierta por varios minutos esperando a Kommo entre medio
  // (el mismo problema de locks/statement_timeout que ya tuvimos con las
  // importaciones largas de ventas).
  // Sincroniza TODAS las cuentas configuradas (Chiclayo y, si tiene credenciales,
  // Piura/Lima) una tras otra, con los totales sumados. Si una cuenta falla, las demás
  // siguen y el error queda en resultado.errores.
  async function ejecutarSyncKommo(anio, mes, completo, cargadoPor) {
    let filas = 0, insertados = 0, actualizados = 0, eliminados = 0, incremental = true;
    const errores = [];
    for (const k of KOMMO_CUENTAS) {
      if (!kommoCuentaConfigurada(k)) continue;
      try {
        const r = await kommoCuentaCtx.run(k, () => ejecutarSyncKommoCuenta(k, anio, mes, completo,
          k.cuenta === 'CIX' ? cargadoPor : k.marca, { filas, insertados, actualizados }));
        filas += r.filas; insertados += r.insertados; actualizados += r.actualizados; eliminados += r.eliminados || 0;
        incremental = incremental && r.incremental;
      } catch (e) {
        console.error(`❌ Sync Kommo ${k.nombre}:`, e);
        errores.push(`${k.nombre}: ${e.message || 'error'}`);
        if (k.cuenta === 'CIX') throw e;   // la cuenta principal falla → el sync falla (como antes)
      }
    }
    return { filas, insertados, actualizados, eliminados, incremental, ...(errores.length ? { errores } : {}) };
  }
  async function ejecutarSyncKommoCuenta(k, anio, mes, completo, cargadoPor, previo) {
    const ahoraUnix = Math.floor(Date.now() / 1000);
    const MARGEN_SEG = 5 * 60; // margen por si el reloj o el proceso anterior se demoró
    const ultimoSyncUnix = completo ? 0 : await kommoUltimoSyncUnix(c, k.marca);
    const desdeUnix = ultimoSyncUnix ? Math.max(0, ultimoSyncUnix - MARGEN_SEG) : null;

    const mapas = await kommoMapas();
    let totalFilas = 0, insertados = 0, actualizados = 0, eliminados = 0;

    await kommoListarLeads(desdeUnix, ahoraUnix, async (lote) => {
      const rows = lote.map(l => {
        const creado = kommoFechaLima(l.created_at);
        const modificado = kommoFechaLima(l.updated_at);
        const tags = (l._embedded?.tags || []).map(t => t.name).join(', ');
        return [
          l.id,
          l.name || `Lead #${l.id}`,
          '',
          mapas.usuarios.get(l.responsible_user_id) || '',
          mapas.embudos.get(l.pipeline_id) || '',
          creado.d, creado.m, creado.y,
          modificado.raw,
          l.updated_by ? (mapas.usuarios.get(l.updated_by) || '') : '',
          tags,
          l._nombreContacto,
          mapas.estados.get(l.status_id) || '',
          l.pipeline_id || null,
          l.status_id || null,
          l.responsible_user_id || null,
        ];
      });
      const client = await pgPool.connect();
      try {
        const r = await upsertLeadsChunk(client, c.tabla, rows);
        insertados += r.inserted; actualizados += r.updated;
        await client.query(`UPDATE ${c.tabla} SET cuenta = $1 WHERE id = ANY($2::bigint[]) AND cuenta IS DISTINCT FROM $1`,
          [k.cuenta, rows.map(x => x[0])]);
      } finally { client.release(); }
      totalFilas += rows.length;
      // El front hace polling de esto: así ve el avance en vivo (filas/insertados/
      // actualizados subiendo) en vez de solo "en progreso" a ciegas por minutos.
      kommoSyncEstado = { ...kommoSyncEstado, cuenta: k.nombre, resultado: {
        filas: previo.filas + totalFilas, insertados: previo.insertados + insertados,
        actualizados: previo.actualizados + actualizados, incremental: !!desdeUnix } };
    });

    // Renombrar un embudo/estado/asesor en Kommo NO toca el updated_at de cada
    // lead dentro de él, así que un sync incremental nunca los vuelve a traer.
    // Por eso, SIEMPRE (con o sin leads nuevos) se refresca el texto de TODOS los
    // leads ya guardados contra el mapa de nombres recién pedido, por ID — una
    // sola vez al final, no por lote (es una pasada sobre la tabla entera).
    const client = await pgPool.connect();
    try {
      const remapear = async (columna, idCol, mapa) => {
        if (!mapa.size) return;
        await client.query(
          `UPDATE ${c.tabla} AS t SET ${columna} = m.nombre
           FROM (SELECT unnest($1::bigint[]) AS id, unnest($2::text[]) AS nombre) AS m
           WHERE t.${idCol} = m.id AND t.${columna} IS DISTINCT FROM m.nombre AND t.cuenta = $3`,
          [[...mapa.keys()], [...mapa.values()], k.cuenta]);
      };
      await remapear('embudo', 'pipeline_id', mapas.embudos);
      await remapear('estado', 'status_id', mapas.estados);
      await remapear('responsable', 'responsible_user_id', mapas.usuarios);
      // Embudo ELIMINADO en Kommo: sus leads ya no existen allá, pero un sync incremental
      // nunca se entera (no vuelven a aparecer). Se borran de la base los leads de esta
      // cuenta cuyo embudo ya no está en la lista actual de Kommo. Solo si la lista llegó
      // con datos (si Kommo respondió vacío por un error, no se toca nada). Los leads sin
      // pipeline_id (cargas antiguas por Excel) no se tocan.
      if (mapas.embudos.size) {
        const del = await client.query(
          `DELETE FROM ${c.tabla} WHERE cuenta = $1 AND pipeline_id IS NOT NULL AND NOT (pipeline_id = ANY($2::bigint[]))`,
          [k.cuenta, [...mapas.embudos.keys()]]);
        eliminados = del.rowCount || 0;
        if (eliminados) console.log(`🧹 Kommo ${k.nombre}: ${eliminados} leads de embudos eliminados en Kommo`);
      }
      // Se registra SIEMPRE (incluso con 0 filas) con el momento en que arrancó
      // este sync como marca de tiempo — así el próximo sync incremental sabe
      // desde dónde partir, sin importar si hubo cambios esta vez o no.
      await client.query(
        `INSERT INTO ${c.cargas} (cargado_por, archivo, filas, insertados, actualizados, creado_en) VALUES ($1,$2,$3,$4,$5, to_timestamp($6))`,
        [cargadoPor, `Kommo API ${k.cuenta === 'CIX' ? '' : k.nombre + ' '}${anio}-${String(mes).padStart(2, '0')}${desdeUnix ? ' (incremental)' : ' (completo)'}`, totalFilas, insertados, actualizados, ahoraUnix]);
    } finally { client.release(); }
    return { filas: totalFilas, insertados, actualizados, eliminados, incremental: !!desdeUnix };
  }

  // POST /{ruta}/sync-kommo?anio=&mes=&completo= — DISPARA la sincronización en
  // segundo plano y responde de inmediato (no espera a que termine). Sin
  // ?completo=1 trae solo lo que cambió desde la última corrida (sin importar el
  // mes en que fue creado el lead, para que una respuesta tardía en un lead viejo
  // también se refresque); con completo=1 (o si nunca se sincronizó) trae la cuenta
  // entera — tarda minutos en una cuenta grande, por eso el front debe consultar
  // GET /sync-kommo/estado en vez de esperar esta respuesta.
  app.post(`/${ruta}/sync-kommo`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    if (kommoSyncEstado.enProgreso) {
      return res.status(409).json({ success: false, message: 'Ya hay una sincronización en curso, espera a que termine.' });
    }
    try {
      await ensureLeadsSchema(canal);
      const hoy = new Date();
      const anio = parseInt(req.query.anio, 10) || hoy.getFullYear();
      const mes = parseInt(req.query.mes, 10) || (hoy.getMonth() + 1);
      const completo = !!req.query.completo;
      const cargadoPor = toStr(req.body && req.body.cargado_por) || 'Sincronización Kommo API';

      kommoSyncEstado = { enProgreso: true, inicio: new Date().toISOString(), resultado: null, error: null };
      ejecutarSyncKommo(anio, mes, completo, cargadoPor)
        .then(resultado => { kommoSyncEstado = { enProgreso: false, inicio: kommoSyncEstado.inicio, resultado, error: null }; })
        .catch(e => {
          console.error(`❌ Sincronización en segundo plano /${ruta}/sync-kommo:`, e);
          kommoSyncEstado = { enProgreso: false, inicio: kommoSyncEstado.inicio, resultado: null, error: e.message || 'Error desconocido.' };
        });

      res.json({ success: true, iniciado: true, message: 'Sincronización iniciada en segundo plano.' });
    } catch (error) {
      console.error(`❌ Error en POST /${ruta}/sync-kommo:`, error);
      res.status(500).json({ success: false, message: 'No se pudo iniciar la sincronización.' });
    }
  });
  // GET /{ruta}/sync-kommo/estado — para que el front haga polling del avance de la
  // sincronización en segundo plano en vez de esperar colgado la respuesta del POST.
  // Incluye SIEMPRE ultimaSincronizacionUnix (de la última corrida YA TERMINADA, esté
  // o no una nueva en curso) — así el front puede mostrar "hace X" sin depender de
  // confiar en el contador de una sincronización que podría estar yendo lenta.
  app.get(`/${ruta}/sync-kommo/estado`, async (req, res) => {
    let ultimaSincronizacionUnix = null;
    try { ultimaSincronizacionUnix = await kommoUltimoSyncUnix(c); } catch (e) { console.error('❌ kommoUltimoSyncUnix:', e); }
    const cuentas = KOMMO_CUENTAS.map(k => ({ cuenta: k.cuenta, nombre: k.nombre, configurada: kommoCuentaConfigurada(k) }));
    res.json({ success: true, ...kommoSyncEstado, ultimaSincronizacionUnix, cuentas });
  });
  // GET /{ruta}/inicio-cuenta?tienda= — fecha del PRIMER lead de esa tienda en la cuenta
  // Kommo Piura/Lima (null si aún no tiene leads). Desde esa fecha recién cuentan sus
  // gestiones/ventas en el embudo KOMMO del Listado (antes no existía la cuenta).
  app.get(`/${ruta}/inicio-cuenta`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureLeadsSchema(canal);
      const tienda = tiendaRzParam(req.query.tienda);
      if (tienda !== 'REALZZA PIURA' && tienda !== 'REALZZA LIMA') return res.json({ success: true, aplica: false, fecha: null });
      // Casi nunca cambia (fecha del primer lead de la cuenta) → caché (se limpia en cada sync).
      const rows = await cached(`leads-inicio|${canal}|${tienda}`, req.query.fresh, async () => (await pgPool.query(
        `SELECT MIN(make_date(anio_cr, mes_cr, dia_cr))::text AS fecha FROM ${c.tabla}
         WHERE cuenta = 'PL' AND anio_cr IS NOT NULL AND mes_cr IS NOT NULL AND dia_cr IS NOT NULL ${leadsTiendaSQL(tienda)}`)).rows);
      res.json({ success: true, aplica: true, fecha: rows[0]?.fecha || null });
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}/inicio-cuenta:`, error);
      res.status(500).json({ success: false, message: 'No se pudo obtener el inicio de la cuenta.' });
    }
  });
  // GET /{ruta}/listado?anio=&mes=&tienda= — listado de leads (ID, nombre del
  // cliente, embudo, estado, fechas, quién modificó) para ver de un vistazo si cada
  // lead está respondido (modificado_por vacío = sin responder).
  app.get(`/${ruta}/listado`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureLeadsSchema(canal);
      const cond = ['anio_cr IS NOT NULL', 'mes_cr IS NOT NULL'];
      const params = [];
      if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`anio_cr = $${params.length}`); }
      if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`mes_cr = $${params.length}`); }
      const tienda = tiendaRzParam(req.query.tienda);
      const filtroTienda = leadsTiendaSQL(tienda);
      const { rows } = await pgPool.query(
        `SELECT id, nombre_cliente, embudo, estado, responsable, etiquetas,
                (dia_cr || '/' || mes_cr || '/' || anio_cr) AS fecha_creacion,
                ultima_modificacion, modificado_por,
                (modificado_por IS NOT NULL AND TRIM(modificado_por) <> '') AS respondido
         FROM ${c.tabla} WHERE ${cond.join(' AND ')} ${filtroTienda}
         ORDER BY anio_cr DESC, mes_cr DESC, dia_cr DESC, id DESC`, params);
      res.json(rows);
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}/listado:`, error);
      res.status(500).json({ success: false, message: 'No se pudo obtener el listado.' });
    }
  });
  }
  app.get(`/${ruta}/estado`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureLeadsSchema(canal);
      const { rows } = await pgPool.query(`SELECT COUNT(*)::int AS total, MAX(updated_at) AS updated_at FROM ${c.tabla}`);
      const { rows: cargas } = await pgPool.query(`SELECT cargado_por, archivo, filas, insertados, actualizados, creado_en FROM ${c.cargas} ORDER BY id DESC LIMIT 1`);
      res.json({ success: true, total: rows[0].total, updated_at: rows[0].updated_at, ultimaCarga: cargas[0] || null });
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}/estado:`, error);
      res.status(500).json({ success: false, message: 'No se pudo obtener el estado.' });
    }
  });
  // Conteo de leads ingresados (para "Leads Ingresados"). Opcional ?anio=YYYY.
  // Con ?por=dia agrupa por día (para el gráfico de leads/día); si no, por mes.
  app.get(`/${ruta}`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureLeadsSchema(canal);
      // Realzza (Chiclayo/Piura/Lima): el Embudo de ventas de Kommo trae el nombre del
      // asesor seguido de 'PIURA'/'LIMA' cuando el lead es de esa tienda; sin sufijo =
      // Chiclayo. tiendaRzParam/sedeTiendaSQL son los mismos helpers de Ventas Realzza.
      const tienda = canal === 'realzza' ? tiendaRzParam(req.query.tienda) : '';
      const filtroTienda = leadsTiendaSQL(tienda);
      if (req.query.por === 'dia') {
        const params = []; let where = 'WHERE dia_cr IS NOT NULL AND mes_cr IS NOT NULL AND anio_cr IS NOT NULL';
        if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); where += ` AND anio_cr = $${params.length}`; }
        where += ` ${filtroTienda}`;
        const { rows } = await pgPool.query(
          `SELECT anio_cr AS anio, mes_cr AS mes, dia_cr AS dia, COUNT(*)::int AS total FROM ${c.tabla} ${where}
           GROUP BY anio_cr, mes_cr, dia_cr ORDER BY anio_cr, mes_cr, dia_cr`, params);
        return res.json(rows);
      }
      const params = []; let where = 'WHERE 1=1';
      if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); where += ` AND anio_cr = $${params.length}`; }
      where += ` ${filtroTienda}`;
      const { rows } = await pgPool.query(
        `SELECT anio_cr AS anio, mes_cr AS mes, COUNT(*)::int AS total FROM ${c.tabla} ${where}
         GROUP BY anio_cr, mes_cr ORDER BY anio_cr, mes_cr`, params);
      res.json(rows);
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}:`, error);
      res.status(500).json({ success: false, message: 'No se pudieron obtener los leads.' });
    }
  });
  // Leads EN DETALLE (fila por fila) de un mes — para Embudos de Gestión (embudo
  // KOMMO/LEADS): ASIGNADOS = # leads creados ese mes; CONTACTADOS = con "modificado_por".
  app.get(`/${ruta}/detalle`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureLeadsSchema(canal);
      const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
      const mes = parseInt(req.query.mes, 10) || (new Date().getMonth() + 1);
      const tienda = canal === 'realzza' ? tiendaRzParam(req.query.tienda) : '';
      const filtroTienda = leadsTiendaSQL(tienda);
      const { rows } = await pgPool.query(
        `SELECT id, nombre_lead, responsable, modificado_por, dia_cr FROM ${c.tabla} WHERE anio_cr = $1 AND mes_cr = $2 ${filtroTienda}`,
        [anio, mes]);
      res.json(rows);
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}/detalle:`, error);
      res.status(500).json({ success: false, message: 'No se pudieron obtener los leads.' });
    }
  });
  // GET /{ruta}/por-asesor?anioDesde=&mesDesde=&anioHasta=&mesHasta=&tienda= — leads
  // a cargo de cada asesor (columna Embudo de ventas) en el rango, con cuántos siguen
  // SIN RESPONDER (modificado_por vacío). Para el detalle de la Maduración de Leads.
  app.get(`/${ruta}/por-asesor`, async (req, res) => {
    if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
    try {
      await ensureLeadsSchema(canal);
      const cond = ['anio_cr IS NOT NULL', 'mes_cr IS NOT NULL'];
      const params = [];
      const anioDesde = parseInt(req.query.anioDesde, 10), mesDesde = parseInt(req.query.mesDesde, 10);
      const anioHasta = parseInt(req.query.anioHasta, 10), mesHasta = parseInt(req.query.mesHasta, 10);
      if (anioDesde && mesDesde) { params.push(anioDesde * 12 + (mesDesde - 1)); cond.push(`(anio_cr*12+(mes_cr-1)) >= $${params.length}`); }
      if (anioHasta && mesHasta) { params.push(anioHasta * 12 + (mesHasta - 1)); cond.push(`(anio_cr*12+(mes_cr-1)) <= $${params.length}`); }
      const tienda = canal === 'realzza' ? tiendaRzParam(req.query.tienda) : '';
      const filtroTienda = leadsTiendaSQL(tienda);
      const { rows } = await pgPool.query(
        `SELECT COALESCE(NULLIF(TRIM(embudo),''),'SIN ASESOR') AS asesor,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE modificado_por IS NULL OR TRIM(modificado_por) = '')::int AS sin_responder
         FROM ${c.tabla}
         WHERE ${cond.join(' AND ')} ${filtroTienda}
         GROUP BY 1 ORDER BY total DESC`, params);
      res.json(rows);
    } catch (error) {
      console.error(`❌ Error en GET /${ruta}/por-asesor:`, error);
      res.status(500).json({ success: false, message: 'No se pudieron obtener los leads por asesor.' });
    }
  });
}
registrarLeads('call', 'leads-kommo-call');
registrarLeads('realzza', 'leads-kommo-realzza');

// ─────────────────────────────────────────────────────────────────────────────
// 🔍 AUDITORÍA KOMMO (Realzza) — sortea una muestra de leads YA RESPONDIDOS por
// embudo, para revisar a mano (en el propio Kommo) si la respuesta fue adecuada.
// No se guarda día por día: cada "sorteo" crea un LOTE con sus leads elegidos al
// azar (mínimo N por embudo); cada lead del lote se revisa aparte (resultado +
// comentario + fotos de evidencia) y queda con su fecha de revisión.
// ─────────────────────────────────────────────────────────────────────────────
let auditoriaKommoListo = false;
async function ensureAuditoriaKommoSchema() {
  if (!pgPool || auditoriaKommoListo) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS auditoria_kommo_lotes (
      id BIGSERIAL PRIMARY KEY,
      tienda TEXT NOT NULL,
      anio INTEGER NOT NULL,
      mes INTEGER NOT NULL,
      cantidad_por_embudo INTEGER NOT NULL,
      creado_por TEXT,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_audklotes_tienda ON auditoria_kommo_lotes (tienda, anio, mes);
    CREATE TABLE IF NOT EXISTS auditoria_kommo_leads (
      id BIGSERIAL PRIMARY KEY,
      lote_id BIGINT NOT NULL REFERENCES auditoria_kommo_lotes(id) ON DELETE CASCADE,
      lead_id BIGINT NOT NULL,
      nombre_cliente TEXT,
      embudo TEXT,
      responsable TEXT,
      fecha_creacion_lead TEXT,
      resultado TEXT NOT NULL DEFAULT 'pendiente',
      comentario TEXT,
      fotos JSONB NOT NULL DEFAULT '[]',
      revisado_por TEXT,
      revisado_en TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS ix_audkleads_lote ON auditoria_kommo_leads (lote_id);
  `);
  auditoriaKommoListo = true;
}

// ── Supabase Storage (fotos de evidencia, bucket privado compartido con Registro
// Supervisor — misma cuenta, carpeta aparte "auditoria-kommo/"). ──
const AUDK_SB_URL = process.env.SUPABASE_URL || '';
const AUDK_SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const AUDK_BUCKET = 'supervisor-fotos';
const audkStorageOn = () => !!(AUDK_SB_URL && AUDK_SB_KEY);
const audkHeaders = (extra = {}) => ({ Authorization: `Bearer ${AUDK_SB_KEY}`, apikey: AUDK_SB_KEY, ...extra });
async function audkSubirFoto(dataUri, leadRowId, i) {
  if (typeof dataUri !== 'string' || !dataUri.startsWith('data:') || !audkStorageOn()) return dataUri;
  const m = /^data:(image\/\w+);base64,(.*)$/s.exec(dataUri);
  if (!m) return dataUri;
  const mime = m[1], buf = Buffer.from(m[2], 'base64');
  const ext = mime.split('/')[1] === 'jpeg' ? 'jpg' : mime.split('/')[1];
  const path = `auditoria-kommo/${leadRowId}/${i}-${Date.now()}.${ext}`;
  const r = await fetch(`${AUDK_SB_URL}/storage/v1/object/${AUDK_BUCKET}/${path}`, {
    method: 'POST', headers: audkHeaders({ 'Content-Type': mime, 'x-upsert': 'true' }), body: buf,
  });
  if (!r.ok) throw new Error('Storage upload ' + r.status);
  return path;
}
async function audkUrlFirmada(v) {
  if (typeof v !== 'string' || !esRutaFoto(v) || !audkStorageOn()) return v;
  try {
    const r = await fetch(`${AUDK_SB_URL}/storage/v1/object/sign/${AUDK_BUCKET}/${v}`, {
      method: 'POST', headers: audkHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ expiresIn: 7200 }),
    });
    if (!r.ok) return v;
    const j = await r.json();
    return j.signedURL ? `${AUDK_SB_URL}/storage/v1${j.signedURL}` : v;
  } catch { return v; }
}
const audkFirmarFotos = (arr) => Promise.all((arr || []).map(audkUrlFirmada));

// Mezcla Fisher-Yates in-place.
function barajar(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// POST /leads-kommo-realzza/auditoria/sortear — body: { tienda, anio, mes, cantidadPorEmbudo }
// Sortea N leads al azar de CADA embudo (solo entre los YA RESPONDIDOS del período/
// tienda elegidos) y crea un lote nuevo con ellos (resultado 'pendiente' hasta revisar).
app.post('/leads-kommo-realzza/auditoria/sortear', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const client = await pgPool.connect();
  try {
    await ensureAuditoriaKommoSchema();
    await ensureLeadsSchema('realzza');   // columna `cuenta` (filtro de tienda)
    const b = req.body || {};
    const anio = parseInt(b.anio, 10);
    const mes = parseInt(b.mes, 10);
    const cantidad = Math.max(1, parseInt(b.cantidadPorEmbudo, 10) || 5);
    const tienda = tiendaRzParam(b.tienda);
    if (!anio || !mes) return res.status(400).json({ success: false, message: 'Faltan anio/mes.' });
    const filtroTienda = leadsTiendaSQL(tienda);

    const { rows } = await pgPool.query(
      `SELECT id, nombre_cliente, embudo, responsable, (dia_cr || '/' || mes_cr || '/' || anio_cr) AS fecha_creacion_lead
       FROM leads_kommo_realzza
       WHERE anio_cr = $1 AND mes_cr = $2 AND modificado_por IS NOT NULL AND TRIM(modificado_por) <> '' ${filtroTienda}`,
      [anio, mes]);

    const porEmbudo = new Map();
    for (const r of rows) {
      const key = (r.embudo || '').toString().trim() || 'SIN EMBUDO';
      if (!porEmbudo.has(key)) porEmbudo.set(key, []);
      porEmbudo.get(key).push(r);
    }
    const elegidos = [];
    for (const leads of porEmbudo.values()) elegidos.push(...barajar([...leads]).slice(0, cantidad));
    if (!elegidos.length) return res.status(400).json({ success: false, message: 'No hay leads respondidos en ese período para sortear.' });

    const creadoPor = (req.usuario && (req.usuario.nombre || req.usuario.usuario)) || '';
    await client.query('BEGIN');
    const { rows: loteRows } = await client.query(
      `INSERT INTO auditoria_kommo_lotes (tienda, anio, mes, cantidad_por_embudo, creado_por)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, creado_en`,
      [tienda || 'TODAS', anio, mes, cantidad, creadoPor]);
    const loteId = loteRows[0].id;
    for (const l of elegidos) {
      await client.query(
        `INSERT INTO auditoria_kommo_leads (lote_id, lead_id, nombre_cliente, embudo, responsable, fecha_creacion_lead)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [loteId, l.id, l.nombre_cliente, l.embudo, l.responsable, l.fecha_creacion_lead]);
    }
    await client.query('COMMIT');
    res.json({ success: true, loteId, total: elegidos.length, embudos: porEmbudo.size });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ POST /leads-kommo-realzza/auditoria/sortear:', e);
    res.status(500).json({ success: false, message: 'No se pudo sortear la auditoría.' });
  } finally { client.release(); }
});

// GET /leads-kommo-realzza/auditoria/lotes?tienda=&anio=&mes= — histórico de lotes
// con su resumen (bien/mejorar/pendiente), más reciente primero.
app.get('/leads-kommo-realzza/auditoria/lotes', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAuditoriaKommoSchema();
    const cond = ['1=1']; const params = [];
    if (req.query.tienda) { params.push(tiendaRzParam(req.query.tienda) || String(req.query.tienda)); cond.push(`l.tienda = $${params.length}`); }
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`l.anio = $${params.length}`); }
    if (req.query.mes) { params.push(parseInt(req.query.mes, 10)); cond.push(`l.mes = $${params.length}`); }
    const { rows } = await pgPool.query(`
      SELECT l.id, l.tienda, l.anio, l.mes, l.cantidad_por_embudo, l.creado_por, l.creado_en,
        COUNT(k.id)::int AS total,
        COUNT(*) FILTER (WHERE k.resultado = 'bien')::int AS bien,
        COUNT(*) FILTER (WHERE k.resultado = 'mejorar')::int AS mejorar,
        COUNT(*) FILTER (WHERE k.resultado = 'pendiente')::int AS pendiente
      FROM auditoria_kommo_lotes l
      LEFT JOIN auditoria_kommo_leads k ON k.lote_id = l.id
      WHERE ${cond.join(' AND ')}
      GROUP BY l.id ORDER BY l.id DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /leads-kommo-realzza/auditoria/lotes:', e); res.status(500).json({ success: false, message: 'No se pudo obtener el histórico.' }); }
});

// GET /leads-kommo-realzza/auditoria/lotes/:id — detalle de un lote con sus leads.
// `fotos` queda tal cual (rutas crudas, para reenviarlas al guardar); `fotosUrl` trae
// las mismas ya firmadas (temporales, solo para mostrar la miniatura).
app.get('/leads-kommo-realzza/auditoria/lotes/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAuditoriaKommoSchema();
    const id = parseInt(req.params.id, 10);
    const { rows: lote } = await pgPool.query(`SELECT * FROM auditoria_kommo_lotes WHERE id = $1`, [id]);
    if (!lote.length) return res.status(404).json({ success: false, message: 'Lote no encontrado.' });
    const { rows: leads } = await pgPool.query(
      `SELECT * FROM auditoria_kommo_leads WHERE lote_id = $1 ORDER BY embudo, id`, [id]);
    for (const l of leads) l.fotosUrl = await audkFirmarFotos(l.fotos || []);
    res.json({ lote: lote[0], leads });
  } catch (e) { console.error('❌ GET /leads-kommo-realzza/auditoria/lotes/:id:', e); res.status(500).json({ success: false, message: 'No se pudo obtener el detalle.' }); }
});

// POST /leads-kommo-realzza/auditoria/lotes/:id/sincronizar — refresca nombre_cliente,
// embudo, responsable y fecha_creacion_lead de cada lead del lote contra el dato ACTUAL
// de leads_kommo_realzza (por si el lead cambió de embudo/asesor en Kommo después del
// sorteo, p.ej. una reasignación). No toca resultado/comentario/fotos/revisión.
app.post('/leads-kommo-realzza/auditoria/lotes/:id/sincronizar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAuditoriaKommoSchema();
    const id = parseInt(req.params.id, 10);
    const { rowCount } = await pgPool.query(`
      UPDATE auditoria_kommo_leads k
      SET nombre_cliente = l.nombre_cliente, embudo = l.embudo, responsable = l.responsable,
          fecha_creacion_lead = (l.dia_cr || '/' || l.mes_cr || '/' || l.anio_cr)
      FROM leads_kommo_realzza l
      WHERE k.lote_id = $1 AND l.id = k.lead_id`, [id]);
    res.json({ success: true, actualizados: rowCount });
  } catch (e) { console.error('❌ POST /leads-kommo-realzza/auditoria/lotes/:id/sincronizar:', e); res.status(500).json({ success: false, message: 'No se pudo sincronizar el lote.' }); }
});

// PUT /leads-kommo-realzza/auditoria/leads/:id — guarda la revisión de un lead.
// Body: { resultado, comentario, fotos }. `fotos` es el array COMPLETO que debe
// quedar: rutas ya subidas (se dejan igual) + fotos nuevas en base64 (se suben recién
// acá a Storage y se reemplazan por su ruta).
app.put('/leads-kommo-realzza/auditoria/leads/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAuditoriaKommoSchema();
    const id = parseInt(req.params.id, 10);
    const b = req.body || {};
    const resultado = ['bien', 'mejorar', 'pendiente'].includes(b.resultado) ? b.resultado : 'pendiente';
    const entrada = Array.isArray(b.fotos) ? b.fotos : [];
    // Solo fotos nuevas o las que ya son de ESTE lead.
    if (!entrada.every(f => esFotoNueva(f) || (esRutaFoto(f) && f.startsWith(`auditoria-kommo/${id}/`)))) {
      return res.status(400).json({ success: false, message: 'Una de las fotos no es válida. Usa JPG o PNG.' });
    }
    const fotos = await Promise.all(entrada.map((f, i) => audkStorageOn() ? audkSubirFoto(f, id, i) : f));
    const revisadoPor = (req.usuario && (req.usuario.nombre || req.usuario.usuario)) || '';
    const { rowCount } = await pgPool.query(
      `UPDATE auditoria_kommo_leads
       SET resultado = $1, comentario = $2, fotos = $3, revisado_por = $4, revisado_en = now()
       WHERE id = $5`,
      [resultado, b.comentario || null, JSON.stringify(fotos), revisadoPor, id]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'No encontrado.' });
    res.json({ success: true, fotos });
  } catch (e) { console.error('❌ PUT /leads-kommo-realzza/auditoria/leads/:id:', e); res.status(500).json({ success: false, message: 'No se pudo guardar la revisión.' }); }
});

// DELETE /leads-kommo-realzza/auditoria/leads/:id — quita un lead del lote (p.ej. si
// quedó de más en un embudo tras sincronizar, o se sorteó por error).
app.delete('/leads-kommo-realzza/auditoria/leads/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAuditoriaKommoSchema();
    const { rowCount } = await pgPool.query(`DELETE FROM auditoria_kommo_leads WHERE id = $1`, [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'No encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /leads-kommo-realzza/auditoria/leads/:id:', e); res.status(500).json({ success: false, message: 'No se pudo eliminar.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 📊 MARGEN DE VENTAS (reemplazo por codigo_cv; uno-a-muchos por producto)
// ─────────────────────────────────────────────────────────────────────────────
const MARGEN_COLS = [
  'codigo_cv', 'fecha', 'cliente', 'producto', 'marca', 'linea_producto',
  'cantidad', 'sede', 'linea_real', 'valor_venta', 'margen_total', 'tipo_producto', 'vendedor',
];
// Tipo de cada columna de MARGEN_COLS para comparar con lo guardado (ver _cambios.js).
const MARGEN_TIPOS = ['int', 'date', 'text', 'text', 'text', 'text',
  'num', 'text', 'text', 'num', 'num', 'text', 'text'];

let margenSchemaLista = false;
async function ensureMargenSchema() {
  if (!pgPool || margenSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS margen_ventas (
      id             BIGSERIAL PRIMARY KEY,
      codigo_cv      BIGINT,
      fecha          DATE,
      cliente        TEXT,
      producto       TEXT,
      marca          TEXT,
      linea_producto TEXT,
      cantidad       NUMERIC(14,2),
      sede           TEXT,
      linea_real     TEXT,
      valor_venta    NUMERIC(14,2),
      margen_total   NUMERIC(14,2),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE margen_ventas ADD COLUMN IF NOT EXISTS tipo_producto TEXT;
    ALTER TABLE margen_ventas ADD COLUMN IF NOT EXISTS vendedor TEXT;
    CREATE INDEX IF NOT EXISTS ix_margen_codigo ON margen_ventas (codigo_cv);
    CREATE INDEX IF NOT EXISTS ix_margen_sede   ON margen_ventas (sede);
    CREATE INDEX IF NOT EXISTS ix_margen_fecha  ON margen_ventas (fecha);
    CREATE TABLE IF NOT EXISTS margen_ventas_cargas (
      id           BIGSERIAL PRIMARY KEY,
      cargado_por  TEXT,
      archivo      TEXT,
      filas        INTEGER,
      codigos      INTEGER,
      reemplazados INTEGER,
      creado_en    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  margenSchemaLista = true;
}

function mapMargenRow(r) {
  const codigo = toInt(pickCol(r, 'CodigoCV', 'codigo_cv', 'CODIGOCV', 'Codigo CV'));
  if (codigo === null) return null;
  return [
    codigo,
    toFechaISO(pickCol(r, 'Fecha', 'fecha', 'FECHA')),
    toStr(pickCol(r, 'Cliente', 'cliente')),
    toStr(pickCol(r, 'Producto', 'producto')),
    toStr(pickCol(r, 'Marca', 'marca')),
    toStr(pickCol(r, 'LineaProducto', 'Linea Producto', 'linea_producto')),
    toNum(pickCol(r, 'Cantidad', 'cantidad')),
    toStr(pickCol(r, 'SEDE', 'Sede', 'sede')),
    toStr(pickCol(r, 'LINEA REAL', 'LineaReal', 'linea_real')),
    toNum(pickCol(r, 'VALOR VENTA', 'ValorVenta', 'valor_venta')),
    toNum(pickCol(r, 'MARGEN TOTAL', 'MargenTotal', 'margen_total')),
    toStr(pickCol(r, 'TipoProducto', 'Tipo Producto', 'TIPO PRODUCTO', 'tipo_producto')),
    toStr(pickCol(r, 'Vendedor', 'VENDEDOR', 'vendedor')),
  ];
}

async function insertMargenChunk(client, chunk) {
  const params = [];
  const tuples = chunk.map((row, i) => {
    const base = i * MARGEN_COLS.length;
    params.push(...row);
    return '(' + MARGEN_COLS.map((_, j) => `$${base + j + 1}`).join(',') + ')';
  });
  await client.query(`INSERT INTO margen_ventas (${MARGEN_COLS.join(',')}) VALUES ${tuples.join(',')}`, params);
}

// Estado del procesamiento en segundo plano del margen (in-memory, 1 solo proceso).
let margenJob = { procesando: false, error: null, startedAt: null, archivo: null };

// Procesa el Excel de margen (parse + reemplazo por CodigoCV) FUERA del ciclo HTTP.
// El import responde 202 al instante y esto corre en background → no lo mata el
// timeout del proxy (Cloudflare corta ~100s y ese 524 no trae CORS, el navegador
// lo confunde con un error de CORS).
async function procesarMargen(buffer, meta) {
  let wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  let raw = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  const rows = [];
  for (const r of raw) {
    const m = mapMargenRow(r);
    if (m) rows.push(m);
  }
  // Libera las estructuras pesadas del Excel antes de la fase de BD (baja el pico de memoria).
  wb = null; raw = null; buffer = null;
  if (rows.length === 0) {
    const e = new Error('El archivo no tiene filas válidas (falta la columna CodigoCV).');
    e.userMessage = e.message; throw e;
  }

  const codigos = Array.from(new Set(rows.map(r => r[0])));
  await ensureMargenSchema();
  const client = await pgPool.connect();
  let reemplazados = 0;
  try {
    await client.query('BEGIN');
    // Reemplazo por CodigoCV, pero SOLO de los códigos que cambiaron: antes se borraban y
    // reinsertaban los ~86k cada vez (agotaba el Disk IO de Supabase).
    const cambian = await cvsCambiados(client, 'margen_ventas', MARGEN_COLS, MARGEN_TIPOS, rows);
    const cvCambian = codigos.filter(cv => cambian.has(String(cv)));
    for (let i = 0; i < cvCambian.length; i += 10000) {
      const slice = cvCambian.slice(i, i + 10000);
      const del = await client.query('DELETE FROM margen_ventas WHERE codigo_cv = ANY($1::bigint[])', [slice]);
      reemplazados += del.rowCount;
    }
    // …y reinserta las filas de esos códigos. Chunk grande (13 cols → hasta ~5041 por el
    // límite de 65535 parámetros de Postgres) = muchos menos viajes a la BD.
    const aEscribir = rows.filter(r => cambian.has(String(r[0])));
    const CHUNK = 5000;
    for (let i = 0; i < aEscribir.length; i += CHUNK) {
      await insertMargenChunk(client, aEscribir.slice(i, i + CHUNK));
    }
    await client.query(
      `INSERT INTO margen_ventas_cargas (cargado_por, archivo, filas, codigos, reemplazados)
       VALUES ($1,$2,$3,$4,$5)`,
      [meta.cargado_por, meta.archivo, rows.length, codigos.length, reemplazados]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return { filas: rows.length, codigos: codigos.length, reemplazados };
}

app.post('/margen-ventas/import', upload.single('archivo'), (req, res) => {
  if (!pgPool) {
    return res.status(500).json({ success: false, message: 'Base de datos no configurada (falta DATABASE_URL).' });
  }
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No se recibió archivo (campo "archivo").' });
  }
  if (margenJob.procesando) {
    return res.status(409).json({ success: false, message: 'Ya hay una carga de margen en proceso. Espera a que termine.' });
  }

  const buffer = req.file.buffer;
  const meta = { archivo: req.file.originalname || null, cargado_por: toStr(req.body && req.body.cargado_por) };
  margenJob = { procesando: true, error: null, startedAt: Date.now(), archivo: meta.archivo };

  // Responde de inmediato; el frontend consulta /margen-ventas/estado hasta que termine.
  res.status(202).json({ success: true, procesando: true, message: 'Archivo recibido; procesando en segundo plano.' });

  procesarMargen(buffer, meta)
    .then(r => { console.log(`✅ Margen importado (bg): ${r.filas} filas / ${r.codigos} códigos`); margenJob.procesando = false; })
    .catch(err => {
      console.error('❌ Error procesando margen (bg):', err);
      margenJob.error = err.userMessage || 'No se pudo importar el archivo de margen.';
      margenJob.procesando = false;
    });
});

app.get('/margen-ventas/estado', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMargenSchema();
    const { rows } = await pgPool.query('SELECT COUNT(*)::int AS total, MAX(updated_at) AS updated_at FROM margen_ventas');
    const { rows: cargas } = await pgPool.query(
      'SELECT cargado_por, archivo, filas, codigos, reemplazados, creado_en FROM margen_ventas_cargas ORDER BY id DESC LIMIT 1'
    );
    res.json({
      success: true, total: rows[0].total, updated_at: rows[0].updated_at, ultimaCarga: cargas[0] || null,
      procesando: margenJob.procesando, error: margenJob.error,
    });
  } catch (error) {
    console.error('❌ Error en GET /margen-ventas/estado:', error);
    res.status(500).json({ success: false, message: 'No se pudo obtener el estado de margen.' });
  }
});

// Filtro anio/mes sobre margen_ventas.fecha como RANGO (usa ix_margen_fecha). Antes era
// EXTRACT(YEAR/MONTH FROM fecha) = x, que obliga a leer la tabla entera (~4 s por año).
// Solo mes sin año → se mantiene EXTRACT (no hay rango posible).
function rangoFechaMargen(q, params, cond) {
  const anio = q.anio ? parseInt(q.anio, 10) : null;
  const mes = q.mes ? parseInt(q.mes, 10) : null;
  if (anio && mes) {
    params.push(anio); const pa = params.length; params.push(mes); const pm = params.length;
    cond.push(`fecha >= make_date($${pa}, $${pm}, 1) AND fecha < make_date($${pa}, $${pm}, 1) + INTERVAL '1 month'`);
  } else if (anio) {
    params.push(anio); const pa = params.length;
    cond.push(`fecha >= make_date($${pa}, 1, 1) AND fecha < make_date($${pa} + 1, 1, 1)`);
  } else if (mes) {
    params.push(mes); cond.push(`EXTRACT(MONTH FROM fecha) = $${params.length}`);
  }
}

app.get('/margen-ventas', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMargenSchema();
    const cond = [];
    const params = [];
    rangoFechaMargen(req.query, params, cond);
    if (req.query.sede) { params.push(`%${String(req.query.sede)}%`); cond.push(`sede ILIKE $${params.length}`); }
    // Filtro por claves de sede normalizadas (igual que /ventas). margen_ventas.sede viene
    // SIN el prefijo 'SEDE RELENOR' (p. ej. 'FERREÑAFE'); la normalización lo cubre igual.
    if (req.query.sedekeys) {
      const keys = String(req.query.sedekeys).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (keys.length) { params.push(keys); cond.push(`regexp_replace(regexp_replace(lower(translate(sede,'ñÑ','nn')),'[^a-z0-9]','','g'),'^sederelenor','') = ANY($${params.length})`); }
    }
    // ?realzza=1 → solo lo que usa Ventas Realzza (sede Realzza o CV de ventas_realzza) y solo
    // las columnas que lee el módulo: el año completo de todas las sedes pesaba ~13 MB y
    // tardaba 14 s+ en frío, dejando el módulo en 0 mientras cargaba.
    const soloRz = String(req.query.realzza || '') === '1';
    if (soloRz) cond.push(`(sede ILIKE '%realzza%' OR codigo_cv IN (SELECT codigo_cv FROM ventas_realzza))`);
    const lite = soloRz || String(req.query.lite || '') === '1';   // ?lite=1: mismas columnas, todas las sedes
    const cols = lite ? 'codigo_cv, linea_real, valor_venta, margen_total, cliente, sede, fecha' : '*';
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const key = `margen-ventas|${soloRz ? 'rz' : lite ? 'lite' : ''}|${req.query.anio || ''}|${req.query.mes || ''}|${req.query.sede || ''}|${req.query.sedekeys || ''}`;
    const rows = await cached(key, req.query.fresh, async () =>
      (await pgPool.query(
        `SELECT ${cols} FROM margen_ventas ${where} ORDER BY fecha DESC NULLS LAST, codigo_cv DESC`, params
      )).rows);
    res.json(rows);
  } catch (error) {
    console.error('❌ Error en GET /margen-ventas:', error);
    res.status(500).json({ success: false, message: 'No se pudieron obtener los márgenes.' });
  }
});

// GET /productos?q= — distinct de ventas.productos para el dropdown de Logística
// (desplegable con búsqueda). Cachea la lista completa 1h en memoria y filtra en RAM;
// devuelve hasta 50 coincidencias. ~38k productos → cargar todo en el front es inviable.
let _productosCache = null, _productosTs = 0;
let _productosCargando = null;   // una sola carga a la vez (varias búsquedas en frío)
// La lista sale de un DISTINCT sobre las ~270k ventas (lee la tabla entera, ~7 s y mucho
// Disk IO): se guarda 6 h y, si ya hay una lista vieja, se sigue usando mientras se
// refresca en segundo plano (nadie espera y no se repite la consulta en paralelo).
const PRODUCTOS_TTL = 6 * 3600000;
async function listaProductos() {
  if (_productosCache && Date.now() - _productosTs < PRODUCTOS_TTL) return _productosCache;
  if (_productosCache) {
    if (!_productosCargando) {
      _productosCargando = cargarListaProductos()
        .catch(e => { console.error('⚠️ productos (refrescando):', e.message); return _productosCache; })
        .finally(() => { _productosCargando = null; });
    }
    return _productosCache;
  }
  if (_productosCargando) return _productosCargando;
  _productosCargando = cargarListaProductos().finally(() => { _productosCargando = null; });
  return _productosCargando;
}
async function cargarListaProductos() {
  const { rows } = await pgPool.query(
    `SELECT DISTINCT productos FROM ventas WHERE productos IS NOT NULL AND TRIM(productos) <> '' ORDER BY productos`);
  _productosCache = rows.map(r => r.productos);
  _productosTs = Date.now();
  return _productosCache;
}
app.get('/productos', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    // Lista en memoria fría (tras un despliegue o cada hora): en vez de hacer esperar al
    // usuario a que baje la lista completa (~16 s), se responde ESTA búsqueda en SQL (50
    // filas) y la lista completa se calienta en segundo plano para las siguientes.
    const fria = !_productosCache;   // vieja pero existente: se usa y se refresca aparte
    if (fria) {
      listaProductos().catch(e => console.error('⚠️ productos (calentando):', e.message));
      const like = `%${q.replace(/[%_\\]/g, m => '\\' + m)}%`;
      const { rows } = await pgPool.query(
        `SELECT DISTINCT productos FROM ventas WHERE productos IS NOT NULL AND TRIM(productos) <> ''
           AND productos ILIKE $1 ORDER BY productos LIMIT 50`, [like]);
      return res.json(rows.map(r => r.productos));
    }
    const all = await listaProductos();
    const out = (q ? all.filter(p => p.toLowerCase().includes(q)) : all).slice(0, 50);
    res.json(out);
  } catch (e) { console.error('❌ GET /productos:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 📊 AVANCE DE METAS (por sede) — módulo "Avance de Metas".
// GET /avance-sedes?anio=&mes=  → monto NETO + # operaciones por (sede, clase, moto)
//   clase  = PROPIO (entidad LEONCITO) | ALIADO (entidad ≠ LEONCITO)
//   es_moto= estado_tipo_producto contiene MOTO (MOTO TAXI / MOTO LINEAL)
//   neto   = ventas − NC arrastradas − incaut. arrastradas (mismas reglas que /ventas/evolutivo).
// El front arma: General (créditos NO moto) y Motos, cada uno propio/aliado.
// ═════════════════════════════════════════════════════════════════════════════
app.get('/avance-sedes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : 0;   // 0 = todo el año
    const key = `avance-sedes|v5|${anio}|${mes}`;
    const rows = await cached(key, req.query.fresh, async () => (await pgPool.query(`
      WITH ent AS NOT MATERIALIZED (
        SELECT sede,
          CASE WHEN UPPER(COALESCE(entidad,'')) = 'LEONCITO' THEN 'PROPIO' ELSE 'ALIADO' END AS clase,
          (UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto,
          estado_venta, monto_consolidado, anio_cv, mes_cv, anio_af, mes_af,
          codigo_cv, fecha_cv, regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni
        FROM ventas
      ),
      -- Mismo criterio que el Reporte Global: la venta cuenta SIEMPRE en su mes (aunque
      -- luego tenga NC) y cada NC/incautación resta en SU mes de afectación (mismo mes →
      -- netea a 0). # operaciones = ventas del periodo SIN las anuladas (NC/incaut./...). Antes se excluía del mes
      -- de venta toda venta hoy anulada Y además se restaba en su mes de afectación →
      -- doble descuento en los meses pasados.
      per AS MATERIALIZED (
        SELECT * FROM ent WHERE monto_consolidado > 0 AND anio_cv = $1 AND ($2 = 0 OR mes_cv = $2)
      ),${REFACT_CTE},
      ven AS (
        SELECT sede, clase, es_moto, SUM(monto_consolidado) AS monto,
               COUNT(*) FILTER (WHERE r.codigo_cv IS NULL) AS ops   -- sin las anuladas (ver REFACT_CTE)
        FROM per LEFT JOIN refact r USING (codigo_cv)
        GROUP BY sede, clase, es_moto
      ),
      nc AS (
        SELECT sede, clase, es_moto, SUM(monto_consolidado) AS monto FROM ent
        WHERE UPPER(COALESCE(estado_venta,'')) LIKE '%NOTA DE%' AND anio_af = $1 AND ($2 = 0 OR mes_af = $2)
        GROUP BY sede, clase, es_moto
      ),
      inc AS (
        SELECT sede, clase, es_moto, SUM(monto_consolidado) AS monto FROM ent
        WHERE UPPER(COALESCE(estado_venta,'')) LIKE '%INCAUTAC%' AND anio_af = $1 AND ($2 = 0 OR mes_af = $2)
        GROUP BY sede, clase, es_moto
      ),
      claves AS (
        SELECT sede, clase, es_moto FROM ven
        UNION SELECT sede, clase, es_moto FROM nc
        UNION SELECT sede, clase, es_moto FROM inc
      )
      SELECT k.sede, k.clase, k.es_moto,
        ROUND(COALESCE(ven.monto,0) - COALESCE(nc.monto,0) - COALESCE(inc.monto,0))::int AS neto,
        COALESCE(ven.ops,0)::int AS ops
      FROM claves k
      LEFT JOIN ven ON ven.sede=k.sede AND ven.clase=k.clase AND ven.es_moto=k.es_moto
      LEFT JOIN nc  ON nc.sede=k.sede  AND nc.clase=k.clase  AND nc.es_moto=k.es_moto
      LEFT JOIN inc ON inc.sede=k.sede AND inc.clase=k.clase AND inc.es_moto=k.es_moto
      WHERE COALESCE(k.sede,'') <> ''
      ORDER BY k.sede, k.es_moto, k.clase`, [anio, mes])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /avance-sedes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /avance-vendedor?anio=&mes= → neto por (sede, vendedor, clase PROPIO/ALIADO), con el
// mismo netting (NC/incaut. arrastradas). Para la tabla por vendedor del módulo Avance de Metas.
app.get('/avance-vendedor', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : 0;
    const rows = await cached(`avance-vendedor|v2|${anio}|${mes}`, req.query.fresh, async () => (await pgPool.query(`
      WITH ent AS NOT MATERIALIZED (
        SELECT sede, UPPER(TRIM(COALESCE(vendedor,''))) AS vendedor,
          CASE WHEN UPPER(COALESCE(entidad,'')) = 'LEONCITO' THEN 'PROPIO' ELSE 'ALIADO' END AS clase,
          estado_venta, monto_consolidado, anio_cv, mes_cv, anio_af, mes_af
        FROM ventas
      ),
      -- Venta en su mes (congelada) − NC/incaut. en su mes de afectación (ver /avance-sedes).
      ven AS (SELECT sede, vendedor, clase, SUM(monto_consolidado) AS monto FROM ent
        WHERE monto_consolidado > 0 AND anio_cv = $1 AND ($2 = 0 OR mes_cv = $2) GROUP BY sede, vendedor, clase),
      nc AS (SELECT sede, vendedor, clase, SUM(monto_consolidado) AS monto FROM ent
        WHERE UPPER(COALESCE(estado_venta,'')) LIKE '%NOTA DE%' AND anio_af = $1 AND ($2 = 0 OR mes_af = $2)
        GROUP BY sede, vendedor, clase),
      inc AS (SELECT sede, vendedor, clase, SUM(monto_consolidado) AS monto FROM ent
        WHERE UPPER(COALESCE(estado_venta,'')) LIKE '%INCAUTAC%' AND anio_af = $1 AND ($2 = 0 OR mes_af = $2)
        GROUP BY sede, vendedor, clase),
      claves AS (SELECT sede, vendedor, clase FROM ven UNION SELECT sede, vendedor, clase FROM nc UNION SELECT sede, vendedor, clase FROM inc)
      SELECT k.sede, k.vendedor, k.clase,
        ROUND(COALESCE(ven.monto,0) - COALESCE(nc.monto,0) - COALESCE(inc.monto,0))::int AS neto
      FROM claves k
      LEFT JOIN ven ON ven.sede=k.sede AND ven.vendedor=k.vendedor AND ven.clase=k.clase
      LEFT JOIN nc  ON nc.sede=k.sede  AND nc.vendedor=k.vendedor  AND nc.clase=k.clase
      LEFT JOIN inc ON inc.sede=k.sede AND inc.vendedor=k.vendedor AND inc.clase=k.clase
      WHERE COALESCE(k.sede,'') <> '' AND COALESCE(k.vendedor,'') <> ''
      ORDER BY k.sede, k.vendedor`, [anio, mes])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /avance-vendedor:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 🌎 REPORTE GLOBAL (módulo "Reporte Global") — consolidado por sede.
// GET /reporte-global?anio=&mes= → monto + # operaciones por (sede, entidad, es_moto).
//   entidad = tal cual (LEONCITO / GLOBAL GO / BRILLA / EFECTIVA); el front separa
//             aliados (≠LEONCITO) y motos (es_moto) propio(LEONCITO)/GLOBAL GO.
//   El mes de la VENTA (anio_cv/mes_cv/dia_cv) queda SIEMPRE fijo con su número real,
//   así se le aplique una nota de crédito/incautación después — ese mes ya cerró y no
//   se recalcula. Las tablas de este módulo (Aliados, Motos) muestran el BRUTO por mes de
//   venta tal cual aparece en el Excel importado (Carga Ventas) — sin restar notas de
//   crédito/incautaciones de ningún mes. neto/ops quedan iguales a monto_bruto/ops_bruto
//   (se mantienen ambos nombres por compatibilidad con el resto del código).
// ═════════════════════════════════════════════════════════════════════════════
// N° de operaciones "AL CIERRE DEL MES" — un mes cerrado NUNCA cambia:
//   · NO cuenta una venta anulada (NC/INCAUTACIÓN/ERROR DEL SISTEMA/MORAS MAL COBRADAS/
//     ANULADO) cuya afectación es del MISMO mes de la venta (al cerrar el mes ya no existía).
//   · Una NC que llega en un mes POSTERIOR no toca el mes de la venta (ahí sí contó).
//   · Por eso, la REFACTURACIÓN (re-venta al mismo cliente/tipo hasta 31 días después) de
//     una NC de un MES ANTERIOR no cuenta: la operación ya contó con la venta original.
// Los montos no cambian (venta en su mes − NC en su mes de afectación).
function ANULADA_SQL(col = 'estado_venta') {
  const e = `UPPER(COALESCE(${col},''))`;
  return `(${e} LIKE '%NOTA DE%' OR ${e} LIKE '%INCAUTAC%' OR ${e} LIKE '%ERROR DEL SISTEMA%'
           OR ${e} LIKE '%MORAS MAL COBRADAS%' OR ${e} LIKE '%ANULAD%')`;
}
// Anulada dentro del mismo mes de la venta (alias de la tabla ventas: p = prefijo 'v.' o '').
function ANULADA_MISMO_MES_SQL(p = '') {
  return `(${ANULADA_SQL(p + 'estado_venta')} AND ${p}anio_af = ${p}anio_cv AND ${p}mes_af = ${p}mes_cv)`;
}
// MATERIALIZED en nc_orig/per: sin él, Postgres inlinea el CTE y por CADA NC re-escanea
// ventas (19 s en /ventas-realzza/modulo); materializado hace un hash join por DNI (0,25 s).
// Refacturación de una NC de un mes anterior. `x` = alias con codigo_cv, fecha_cv, dni, es_moto.
const NC_ORIG_CTE = (anioParam) => `
      nc_orig AS MATERIALIZED (
        SELECT codigo_cv, fecha_cv, COALESCE(fecha_af, fecha_cv) AS fecha_nc,
               regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni,
               (UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto
        FROM ventas
        WHERE UPPER(COALESCE(estado_venta,'')) LIKE '%NOTA DE%' AND fecha_cv >= make_date(${anioParam}, 1, 1) - 183
      )`;
const REFACT_JOIN = (x) => `
        JOIN nc_orig o ON o.dni = ${x}.dni AND ${x}.dni <> '' AND o.es_moto = ${x}.es_moto AND o.codigo_cv <> ${x}.codigo_cv
         AND (o.fecha_cv < ${x}.fecha_cv OR (o.fecha_cv = ${x}.fecha_cv AND o.codigo_cv < ${x}.codigo_cv))
         AND ${x}.fecha_cv <= o.fecha_nc + 31
         AND date_trunc('month', o.fecha_nc) < date_trunc('month', ${x}.fecha_cv)`;
// `per` = CTE de las ventas del periodo (codigo_cv, fecha_cv, dni, es_moto). `refact` = las
// que NO cuentan: `LEFT JOIN refact r ... COUNT(*) FILTER (WHERE r.codigo_cv IS NULL)`.
const REFACT_CTE = `${NC_ORIG_CTE('$1')},
      refact AS (
        -- LATERAL + LIMIT: busca cada venta del periodo por su PK. Con "IN (SELECT ... FROM per)"
        -- el planificador estimaba 1 fila y hacía un semi-join de 27M comparaciones (año
        -- completo: 11,5 s → 0,3 s). Mismo resultado.
        SELECT p.codigo_cv FROM per p CROSS JOIN LATERAL (
          SELECT 1 FROM ventas v WHERE v.codigo_cv = p.codigo_cv AND ${ANULADA_MISMO_MES_SQL('v.')} LIMIT 1
        ) an
        UNION
        SELECT p.codigo_cv FROM per p ${REFACT_JOIN('p')}
      )`;

// Agrega `es_refacturacion` a filas de ventas ya leídas (por codigo_cv), con la MISMA regla
// que el Reporte Global: re-venta tras una NC de un mes anterior, también si cruza de año.
async function marcarRefacturaciones(filas) {
  const codigos = [...new Set(filas.map(f => f.codigo_cv).filter(Boolean))];
  if (!codigos.length) return filas;
  const { rows } = await pgPool.query(`
    WITH ${NC_ORIG_CTE('2024')},
    per AS MATERIALIZED (
      SELECT codigo_cv, fecha_cv, regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni,
             (UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto
      FROM ventas WHERE codigo_cv = ANY($1)
    )
    SELECT DISTINCT p.codigo_cv FROM per p ${REFACT_JOIN('p')}`, [codigos]);
  const refact = new Set(rows.map(x => x.codigo_cv));
  return filas.map(f => ({ ...f, es_refacturacion: refact.has(f.codigo_cv) }));
}

app.get('/reporte-global', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : 0;   // 0 = todo el año
    const dia = req.query.dia ? parseInt(req.query.dia, 10) : 0;   // 0 = sin tope de día (mes/año completo)
    const rows = await cached(`reporte-global|v5|${anio}|${mes}|${dia}`, req.query.fresh, async () => (await pgPool.query(`
      WITH ent AS NOT MATERIALIZED (
        SELECT sede,
          NULLIF(UPPER(TRIM(COALESCE(entidad,''))),'') AS entidad,
          (UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto,
          -- Para separar, en Motos por Sede, "Propio (Leoncito)" en Crédito (cuotas>0) vs
          -- Contado (cuotas=0) — mismo valor para la venta sea bruto o nc (es la misma fila).
          (COALESCE(cuotas,0) > 0) AS con_cuotas,
          monto_consolidado, anio_cv, mes_cv, dia_cv, anio_af, mes_af, dia_af,
          codigo_cv, fecha_cv, regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni,
          (UPPER(COALESCE(estado_venta,'')) LIKE '%NOTA DE%' OR UPPER(COALESCE(estado_venta,'')) LIKE '%INCAUTAC%') AS es_nc
        FROM ventas
        WHERE monto_consolidado > 0 AND COALESCE(sede,'') <> ''
      ),
      per AS MATERIALIZED (
        SELECT * FROM ent WHERE anio_cv = $1 AND ($2 = 0 OR mes_cv = $2) AND ($3 = 0 OR dia_cv <= $3)
      ),${REFACT_CTE},
      bruto AS (
        -- TODAS las ventas del periodo por su mes de VENTA (congelado), incluidas las que
        -- ya son NC/incautación a valor pleno — es el universo "monto_bruto"/"ops_bruto".
        -- ops_conteo = las mismas operaciones SIN las anuladas (NC/incautación/... ver REFACT_CTE).
        SELECT sede, entidad, es_moto, con_cuotas, SUM(monto_consolidado) AS monto, COUNT(*) AS ops,
               COUNT(*) FILTER (WHERE r.codigo_cv IS NULL) AS ops_conteo
        FROM per LEFT JOIN refact r USING (codigo_cv)
        GROUP BY sede, entidad, es_moto, con_cuotas
      ),
      nc AS (
        -- NC/incautaciones que afectan el periodo por su propio mes de AFECTACIÓN: si la
        -- NC es del mismo mes de la venta, netea exactamente esa venta (bruto − nc = 0 esa
        -- fila); si es de un mes posterior, resta "arrastrada" sin tocar el mes de venta.
        SELECT sede, entidad, es_moto, con_cuotas, SUM(monto_consolidado) AS monto, COUNT(*) AS ops
        FROM ent WHERE es_nc AND anio_af = $1 AND ($2 = 0 OR mes_af = $2) AND ($3 = 0 OR dia_af <= $3)
        GROUP BY sede, entidad, es_moto, con_cuotas
      ),
      claves AS (
        SELECT sede, entidad, es_moto, con_cuotas FROM bruto
        UNION SELECT sede, entidad, es_moto, con_cuotas FROM nc
      )
      SELECT k.sede, k.entidad, k.es_moto, k.con_cuotas,
        ROUND(COALESCE(b.monto,0) - COALESCE(n.monto,0))::int AS neto,
        (COALESCE(b.ops,0) - COALESCE(n.ops,0))::int AS ops,
        ROUND(COALESCE(b.monto,0))::int AS monto_bruto,
        COALESCE(b.ops,0)::int AS ops_bruto,
        COALESCE(b.ops_conteo,0)::int AS ops_conteo
      FROM claves k
      LEFT JOIN bruto b ON b.sede = k.sede AND b.entidad IS NOT DISTINCT FROM k.entidad AND b.es_moto = k.es_moto AND b.con_cuotas = k.con_cuotas
      LEFT JOIN nc    n ON n.sede = k.sede AND n.entidad IS NOT DISTINCT FROM k.entidad AND n.es_moto = k.es_moto AND n.con_cuotas = k.con_cuotas
      ORDER BY k.sede, k.entidad`, [anio, mes, dia])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /reporte-global:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /reporte-global-detalle?anio=&mes=&dia=&sede=sede1,sede2&entidad= → detalle de las
// VENTAS (bruto del periodo, sin netear NC/incautaciones) que arman una celda del cuadro
// "Aliados por Entidad × Sede": asesor, cliente, producto, monto y fecha, una fila por venta.
// `sede` admite varios valores separados por coma (variantes del mismo sedeKey, p.ej. "Motupe"
// y "SEDE RELENOR MOTUPE") — el front manda exactamente los textos de sede que agregó en el
// cuadro, así que el match es exacto (sin reimplementar la normalización de sede acá).
// `entidad` vacío/omitido = sin entidad (LEONCITO o nula).
// `entidad` (opcional): match exacto NULL-aware contra la columna. `soloMoto=1` (Motos
// por Sede) agrega el mismo filtro estado_tipo_producto LIKE '%MOTO%' que usa la
// agregación — si no, "Propio (Leoncito)" trae TODAS las ventas de esa entidad, no solo
// las motos. `marca`/`tipo` (Motos por Marca/Tipo × sede): mismas CASE WHEN que
// /reporte-global-motos, aplicadas como filtro — implican además "solo motos".
app.get('/reporte-global-detalle', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : 0;
    const dia = req.query.dia ? parseInt(req.query.dia, 10) : 0;
    const sedes = String(req.query.sede || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!sedes.length) return res.json([]);

    // Detalle de VENTAS: sin las anuladas en el mismo mes (se ven en el detalle de NC).
    const cond = ['monto_consolidado > 0', 'anio_cv = $1', '($2 = 0 OR mes_cv = $2)', '($3 = 0 OR dia_cv <= $3)', 'sede = ANY($4::text[])', `NOT ${ANULADA_MISMO_MES_SQL()}`];
    const params = [anio, mes, dia, sedes];

    if (req.query.entidad !== undefined) {
      const entidad = String(req.query.entidad || '').trim().toUpperCase();
      params.push(entidad);
      cond.push(`NULLIF(UPPER(TRIM(COALESCE(entidad,''))),'') IS NOT DISTINCT FROM NULLIF($${params.length},'')`);
    }
    // Motos por Sede: Propio (Leoncito) separado en Crédito (cuotas>0) / Contado (cuotas=0).
    if (req.query.conCuotas !== undefined) {
      params.push(req.query.conCuotas === '1' || req.query.conCuotas === 'true');
      cond.push(`(COALESCE(cuotas,0) > 0) = $${params.length}`);
    }
    const marca = req.query.marca ? String(req.query.marca).trim().toUpperCase() : '';
    const tipo = req.query.tipo ? String(req.query.tipo).trim().toUpperCase() : '';
    const soloMoto = marca || tipo || req.query.soloMoto === '1';
    if (soloMoto) cond.push(`UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%'`);
    if (marca || tipo) {
      if (marca) {
        params.push(marca);
        cond.push(`(CASE WHEN UPPER(COALESCE(productos,'')) LIKE '%WANXIN%' THEN 'WANXIN'
                         WHEN UPPER(COALESCE(productos,'')) LIKE '%SSENDA%' THEN 'SSENDA'
                         WHEN UPPER(COALESCE(productos,'')) LIKE '%MAQUIMOTORA%' THEN 'MAQUIMOTORA'
                         WHEN UPPER(COALESCE(productos,'')) LIKE '%SONLINK%' THEN 'SONLINK'
                         ELSE 'OTRAS' END) = $${params.length}`);
      }
      if (tipo) {
        params.push(tipo);
        cond.push(`(CASE WHEN UPPER(COALESCE(productos,'')) LIKE '%TRIMOTO DE CARGA%' THEN 'MOTO CARGUERA'
                         WHEN UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%LINEAL%' THEN 'MOTO LINEAL'
                         WHEN UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%TAXI%'
                           OR UPPER(COALESCE(productos,'')) LIKE '%TRIMOTO%' THEN 'MOTOTAXI'
                         ELSE 'OTRO' END) = $${params.length}`);
      }
    }

    // Además del detalle base: código CV, DNI, estado, la NC/incautación (con su fecha de
    // afectación y si cayó en un mes POSTERIOR al de la venta) y si la venta es una
    // REFACTURACIÓN (no cuenta como operación nueva en los conteos — ver REFACT_CTE).
    const { rows } = await pgPool.query(`
      WITH base AS (
        SELECT * FROM ventas WHERE ${cond.join(' AND ')}
      ),
      per AS MATERIALIZED (
        SELECT codigo_cv, fecha_cv, regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni,
               (UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%') AS es_moto
        FROM base
      ),${REFACT_CTE}
      SELECT b.codigo_cv, b.vendedor, b.cliente_venta AS cliente, b.doc_identidad AS dni, b.productos AS producto,
        COALESCE(NULLIF(TRIM(b.entidad),''), 'LEONCITO') AS entidad, b.estado_venta,
        CASE WHEN UPPER(COALESCE(b.productos,'')) LIKE '%WANXIN%' THEN 'WANXIN'
             WHEN UPPER(COALESCE(b.productos,'')) LIKE '%SSENDA%' THEN 'SSENDA'
             WHEN UPPER(COALESCE(b.productos,'')) LIKE '%MAQUIMOTORA%' THEN 'MAQUIMOTORA'
             WHEN UPPER(COALESCE(b.productos,'')) LIKE '%SONLINK%' THEN 'SONLINK'
             ELSE 'OTRAS' END AS marca,
        CASE WHEN UPPER(COALESCE(b.productos,'')) LIKE '%TRIMOTO DE CARGA%' THEN 'MOTO CARGUERA'
             WHEN UPPER(COALESCE(b.estado_tipo_producto,'')) LIKE '%LINEAL%' THEN 'MOTO LINEAL'
             WHEN UPPER(COALESCE(b.estado_tipo_producto,'')) LIKE '%TAXI%'
               OR UPPER(COALESCE(b.productos,'')) LIKE '%TRIMOTO%' THEN 'MOTOTAXI'
             ELSE 'OTRO' END AS tipo, b.sede,
        ROUND(b.monto_consolidado)::int AS monto, b.dia_cv, b.mes_cv, b.anio_cv,
        (UPPER(COALESCE(b.estado_venta,'')) LIKE '%NOTA DE%' OR UPPER(COALESCE(b.estado_venta,'')) LIKE '%INCAUTAC%') AS tiene_nc,
        b.dia_af, b.mes_af, b.anio_af,
        (b.anio_af IS NOT NULL AND (b.anio_af * 12 + b.mes_af) > (b.anio_cv * 12 + b.mes_cv)) AS nc_mes_posterior,
        (r.codigo_cv IS NOT NULL) AS es_refacturacion
      FROM base b LEFT JOIN refact r ON r.codigo_cv = b.codigo_cv
      ORDER BY b.anio_cv DESC, b.mes_cv DESC, b.dia_cv DESC, b.monto_consolidado DESC`,
      params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /reporte-global-detalle:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /reporte-global-motos?anio=&mes= → motos por (sede, credito, marca, tipo, vendedor),
//   NETO por mes de venta (congelado) − NC/incautaciones de su propio mes de afectación
//   (mismo criterio que /reporte-global y Ventas Campo). motos_bruto queda sin netear,
//   para poder mostrar/exportar ambos.
//   · credito: GLOBAL (entidad GLOBAL GO) / PROPIO (resto, principalmente LEONCITO).
//   · marca:   WANXIN / SSENDA / OTRAS (según el texto del producto).
//   · tipo:    MOTO CARGUERA (si el producto dice 'TRIMOTO DE CARGA'), MOTO LINEAL, MOTOTAXI.
//     OJO carguera: en estado_tipo_producto figura como 'MOTO TAXI'; se reclasifica por el
//     texto 'TRIMOTO DE CARGA' del producto (las mototaxis dicen 'TRIMOTO DE PASAJEROS').
app.get('/reporte-global-motos', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    const anio = parseInt(req.query.anio, 10) || new Date().getFullYear();
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : 0;
    const dia = req.query.dia ? parseInt(req.query.dia, 10) : 0;   // 0 = sin tope de día
    const rows = await cached(`reporte-global-motos|v5|${anio}|${mes}|${dia}`, req.query.fresh, async () => (await pgPool.query(`
      WITH ent AS NOT MATERIALIZED (
        SELECT
          CASE WHEN UPPER(COALESCE(entidad,'')) = 'GLOBAL GO' THEN 'GLOBAL' ELSE 'PROPIO' END AS credito,
          CASE WHEN UPPER(COALESCE(productos,'')) LIKE '%WANXIN%' THEN 'WANXIN'
               WHEN UPPER(COALESCE(productos,'')) LIKE '%SSENDA%' THEN 'SSENDA'
               WHEN UPPER(COALESCE(productos,'')) LIKE '%MAQUIMOTORA%' THEN 'MAQUIMOTORA'
               WHEN UPPER(COALESCE(productos,'')) LIKE '%SONLINK%' THEN 'SONLINK'
               ELSE 'OTRAS' END AS marca,
          CASE WHEN UPPER(COALESCE(productos,'')) LIKE '%TRIMOTO DE CARGA%' THEN 'MOTO CARGUERA'
               WHEN UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%LINEAL%' THEN 'MOTO LINEAL'
               WHEN UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%TAXI%'
                 OR UPPER(COALESCE(productos,'')) LIKE '%TRIMOTO%' THEN 'MOTOTAXI'
               ELSE 'OTRO' END AS tipo,
          COALESCE(NULLIF(TRIM(vendedor),''), '(sin vendedor)') AS vendedor,
          sede, anio_cv, mes_cv, dia_cv, anio_af, mes_af, dia_af,
          codigo_cv, fecha_cv, regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni, true AS es_moto,
          (UPPER(COALESCE(estado_venta,'')) LIKE '%NOTA DE%' OR UPPER(COALESCE(estado_venta,'')) LIKE '%INCAUTAC%') AS es_nc
        FROM ventas
        WHERE UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%' AND monto_consolidado > 0
      ),
      per AS MATERIALIZED (
        SELECT * FROM ent WHERE anio_cv = $1 AND ($2 = 0 OR mes_cv = $2) AND ($3 = 0 OR dia_cv <= $3)
      ),${REFACT_CTE},
      bruto AS (
        SELECT sede, credito, marca, tipo, vendedor, COUNT(*) AS motos,
               COUNT(*) FILTER (WHERE r.codigo_cv IS NULL) AS motos_conteo
        FROM per LEFT JOIN refact r USING (codigo_cv)
        GROUP BY sede, credito, marca, tipo, vendedor
      ),
      nc AS (
        SELECT sede, credito, marca, tipo, vendedor, COUNT(*) AS motos
        FROM ent WHERE es_nc AND anio_af = $1 AND ($2 = 0 OR mes_af = $2) AND ($3 = 0 OR dia_af <= $3)
        GROUP BY sede, credito, marca, tipo, vendedor
      ),
      claves AS (
        SELECT sede, credito, marca, tipo, vendedor FROM bruto
        UNION SELECT sede, credito, marca, tipo, vendedor FROM nc
      )
      SELECT k.sede, k.credito, k.marca, k.tipo, k.vendedor,
        (COALESCE(b.motos,0) - COALESCE(n.motos,0))::int AS motos,
        COALESCE(b.motos,0)::int AS motos_bruto,
        COALESCE(b.motos_conteo,0)::int AS motos_conteo
      FROM claves k
      LEFT JOIN bruto b ON b.sede=k.sede AND b.credito=k.credito AND b.marca=k.marca AND b.tipo=k.tipo AND b.vendedor=k.vendedor
      LEFT JOIN nc    n ON n.sede=k.sede AND n.credito=k.credito AND n.marca=k.marca AND n.tipo=k.tipo AND n.vendedor=k.vendedor
      ORDER BY k.sede, motos_bruto DESC`, [anio, mes, dia])).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /reporte-global-motos:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /margen-linea-sede?anio=&mes= → ventas/margen por (sede, línea real), desde margen_ventas.
// Para el cuadro "Margen por Línea Real × Sede" del Reporte Global. La sede viene SIN el
// prefijo 'SEDE RELENOR' (el front la normaliza igual que las demás).
app.get('/margen-linea-sede', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMargenSchema();
    const cond = [], params = [];
    rangoFechaMargen(req.query, params, cond);
    if (req.query.dia)  { params.push(parseInt(req.query.dia, 10));  cond.push(`EXTRACT(DAY FROM fecha) <= $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const rows = await cached(`margen-linea-sede|${req.query.anio || ''}|${req.query.mes || ''}|${req.query.dia || ''}`, req.query.fresh, async () =>
      (await pgPool.query(
        `SELECT COALESCE(NULLIF(TRIM(sede),''),'SIN SEDE') AS sede,
                COALESCE(NULLIF(UPPER(TRIM(linea_real)),''),'SIN LÍNEA') AS linea_real,
                ROUND(SUM(COALESCE(valor_venta,0)))::int AS valor_venta,
                ROUND(SUM(COALESCE(margen_total,0)))::int AS margen_total,
                COUNT(*)::int AS ops
         FROM margen_ventas ${where}
         GROUP BY 1, 2 ORDER BY 1, 3 DESC`, params)).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /margen-linea-sede:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /margen-producto?anio=&mes= → ventas por (tipo_producto, marca, sede), desde
// margen_ventas (1 fila por línea de producto, ya desglosado). Para el módulo
// "Ventas × Tipo de Producto": cantidad y monto vendido por tipo/marca/sede, filtrado
// por mes, para cruzar libremente en la grilla (agrupar por cualquiera de los 3).
app.get('/margen-producto', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMargenSchema();
    await ensureVentasSchema();
    await ensureCanalSchema('call');
    await ensureCanalSchema('realzza');
    const cond = [], params = [];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`EXTRACT(YEAR FROM m.fecha) = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`EXTRACT(MONTH FROM m.fecha) = $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const rows = await cached(`margen-producto|${req.query.anio || ''}|${req.query.mes || ''}`, req.query.fresh, async () =>
      (await pgPool.query(
        `SELECT COALESCE(NULLIF(TRIM(m.tipo_producto),''),'SIN TIPO') AS tipo_producto,
                COALESCE(NULLIF(UPPER(TRIM(m.marca)),''),'SIN MARCA') AS marca,
                COALESCE(NULLIF(TRIM(m.sede),''),'SIN SEDE') AS sede,
                COALESCE(NULLIF(UPPER(TRIM(COALESCE(m.vendedor, v.vendedor, vc.vendedor, vr.vendedor))),''),'SIN VENDEDOR') AS vendedor,
                ROUND(SUM(COALESCE(m.cantidad,0)))::int AS cantidad,
                ROUND(SUM(COALESCE(m.valor_venta,0)))::int AS monto,
                ROUND(SUM(COALESCE(m.margen_total,0)))::int AS margen_total,
                COUNT(*)::int AS ops
         FROM margen_ventas m
         LEFT JOIN ventas v ON v.codigo_cv = m.codigo_cv
         LEFT JOIN ventas_call vc ON vc.codigo_cv = m.codigo_cv
         LEFT JOIN ventas_realzza vr ON vr.codigo_cv = m.codigo_cv
         ${where}
         GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`, params)).rows);
    res.json(rows);
  } catch (e) { console.error('❌ GET /margen-producto:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// GET /ventas-linea-asesor?canal=CALL|REALZZA&anioDesde=&mesDesde=&anioHasta=&mesHasta=
//   Monto por ASESOR × MES × categoría de línea (MOTOS / MELAMINA / RESTO), para el
//   módulo "Ventas por Línea". Debe cuadrar con el monto que YA muestran los módulos
//   de referencia de cada canal, así que cada uno replica su fuente y sus reglas:
//   · CALL: lee `ventas_call` (el histórico consolidado que usa el módulo "Ventas"),
//     NO `ventas` directo — ventas_call ya incluye lo cerrado en Realzza pero
//     atribuido a un asesor de Call, y aplica sus propias reglas (excluye NAS,
//     excluye CC12/Brenda desde set-2026, solo excluye NOTA DE CRÉDITO — igual que
//     `ventas.component.ts`). El código de asesor es la columna `vendedor`.
//   · REALZZA: lee `ventas` (sede REALZZA STORE), con neteo de NC/incautaciones
//     arrastradas — igual que antes (ya validado).
//   · Categoría: se usa margen_ventas.linea_real cuando existe (preciso, meses
//     cerrados); si la venta aún no tiene margen (mes en curso, margen se actualiza
//     con rezago), se aproxima por producto — de ahí el mes marcado "proyección".
// ═════════════════════════════════════════════════════════════════════════════
app.get('/ventas-linea-asesor', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureVentasSchema();
    await ensureCanalSchema('call');
    const canal = (req.query.canal || 'CALL').toString().toUpperCase();
    const hoy = new Date();
    const anioDesde = parseInt(req.query.anioDesde, 10) || hoy.getFullYear();
    const mesDesde = parseInt(req.query.mesDesde, 10) || 1;
    const anioHasta = parseInt(req.query.anioHasta, 10) || hoy.getFullYear();
    const mesHasta = parseInt(req.query.mesHasta, 10) || (hoy.getMonth() + 1);
    const esRealzza = canal === 'REALZZA';
    // Tienda Realzza (Chiclayo/Piura/Lima) — opcional; sin ella trae las 3 juntas.
    const tienda = esRealzza ? tiendaRzParam(req.query.tienda) : '';
    const filtroTienda = tienda ? sedeTiendaSQL('v.sede', tienda) : '';

    // CASE de categoría (idéntico en ambas ramas): margen agregado por codigo_cv
    // (margen_ventas es por LÍNEA DE PRODUCTO, varias filas por venta — se agrega
    // ANTES de unir para no duplicar el monto real de la venta).
    const CAT_CASE = `
      CASE
        WHEN v_total IS NOT NULL AND COALESCE(v_motos,0) >= COALESCE(v_melamina,0)
             AND COALESCE(v_motos,0) >= (v_total - COALESCE(v_motos,0) - COALESCE(v_melamina,0)) AND COALESCE(v_motos,0) > 0
          THEN 'MOTOS'
        WHEN v_total IS NOT NULL AND COALESCE(v_melamina,0) > COALESCE(v_motos,0)
             AND COALESCE(v_melamina,0) >= (v_total - COALESCE(v_motos,0) - COALESCE(v_melamina,0)) AND COALESCE(v_melamina,0) > 0
          THEN 'MELAMINA'
        WHEN v_total IS NOT NULL THEN 'RESTO'
        WHEN UPPER(COALESCE(estado_tipo_producto,'')) LIKE '%MOTO%' THEN 'MOTOS'
        WHEN estado_tipo_producto = 'SKU'
          OR UPPER(COALESCE(productos,'')) ~ '(LEO SKU|DSK\\.|ROPERO|MODULAR|JUEGO DE (SALA|COMEDOR)|VELADOR|REPISA|APARADOR|COMODA|TARIMA|CABECERA)'
          THEN 'MELAMINA'
        ELSE 'RESTO'
      END`;

    const sql = esRealzza ? `
      WITH margen_cv AS (
        SELECT codigo_cv,
          SUM(valor_venta) FILTER (WHERE linea_real ILIKE '%motocic%')  AS v_motos,
          SUM(valor_venta) FILTER (WHERE linea_real ILIKE '%melamina%') AS v_melamina,
          SUM(valor_venta) AS v_total
        FROM margen_ventas
        -- solo las ventas que usa base (Realzza): evita agrupar todo margen_ventas
        WHERE codigo_cv IN (SELECT codigo_cv FROM ventas WHERE sede ILIKE '%REALZZA%')
        GROUP BY codigo_cv
      ),
      base AS (
        SELECT v.codigo_cv, v.estado_venta, v.monto_consolidado, v.anio_cv, v.mes_cv, v.anio_af, v.mes_af,
          UPPER(TRIM(v.vendedor)) AS asesor_key,
          mc.v_motos, mc.v_melamina, mc.v_total, v.estado_tipo_producto, v.productos
        FROM ventas v
        LEFT JOIN margen_cv mc ON mc.codigo_cv = v.codigo_cv
        WHERE v.sede ILIKE '%REALZZA%' ${filtroTienda}
      ),
      cat AS (SELECT *, ${CAT_CASE} AS categoria FROM base),
      ven AS (
        SELECT asesor_key, anio_cv AS anio, mes_cv AS mes, categoria,
          SUM(monto_consolidado) AS monto,
          COUNT(*) FILTER (WHERE NOT ${ANULADA_MISMO_MES_SQL()})::int AS ops
        FROM cat
        -- La venta cuenta en su mes (congelada, aunque luego tenga NC); la NC/incautación
        -- resta en SU mes de afectación (mismo mes → netea a 0) — igual que Ventas Campo.
        -- Antes: se excluía del mes de venta y además se restaba en el de afectación.
        WHERE monto_consolidado > 0 AND asesor_key IS NOT NULL
          AND (anio_cv, mes_cv) >= ($1::int, $2::int) AND (anio_cv, mes_cv) <= ($3::int, $4::int)
        GROUP BY 1, 2, 3, 4
      ),
      canc AS (
        SELECT asesor_key, anio_af AS anio, mes_af AS mes, categoria,
          SUM(monto_consolidado) AS monto, COUNT(*)::int AS ops
        FROM cat
        WHERE (UPPER(COALESCE(estado_venta,'')) LIKE '%NOTA DE%' OR UPPER(COALESCE(estado_venta,'')) LIKE '%INCAUTAC%')
          AND asesor_key IS NOT NULL
          AND (anio_af, mes_af) >= ($1::int, $2::int) AND (anio_af, mes_af) <= ($3::int, $4::int)
        GROUP BY 1, 2, 3, 4
      ),
      claves AS (SELECT asesor_key, anio, mes, categoria FROM ven UNION SELECT asesor_key, anio, mes, categoria FROM canc)
      SELECT k.asesor_key AS asesor, k.anio, k.mes, k.categoria,
        ROUND(COALESCE(v.monto,0) - COALESCE(c.monto,0))::int AS monto,
        COALESCE(v.ops,0)::int AS ops   -- al cierre del mes: sin anuladas del mismo mes
      FROM claves k
      LEFT JOIN ven  v ON v.asesor_key=k.asesor_key AND v.anio=k.anio AND v.mes=k.mes AND v.categoria=k.categoria
      LEFT JOIN canc c ON c.asesor_key=k.asesor_key AND c.anio=k.anio AND c.mes=k.mes AND c.categoria=k.categoria
      ORDER BY k.asesor_key, k.anio, k.mes`
      : `
      WITH margen_cv AS (
        SELECT codigo_cv,
          SUM(valor_venta) FILTER (WHERE linea_real ILIKE '%motocic%')  AS v_motos,
          SUM(valor_venta) FILTER (WHERE linea_real ILIKE '%melamina%') AS v_melamina,
          SUM(valor_venta) AS v_total
        FROM margen_ventas
        WHERE codigo_cv IN (SELECT codigo_cv FROM ventas_call)   -- solo las que usa base
        GROUP BY codigo_cv
      ),
      base AS (
        -- ventas_call = histórico consolidado (botón "Consolidar → Ventas Call"), la
        -- MISMA fuente que el módulo "Ventas". No tiene anio_af/mes_af reales (se
        -- congelan iguales a anio_cv/mes_cv al consolidar) → sin neteo de arrastradas,
        -- igual que ventas.component.ts (solo excluye NOTA DE CRÉDITO, no incautación).
        SELECT vc.codigo_cv, vc.estado_venta, vc.monto_consolidado, vc.anio_cv, vc.mes_cv,
          UPPER(TRIM(vc.vendedor)) AS asesor_key,
          mc.v_motos, mc.v_melamina, mc.v_total, vc.tipo_producto AS estado_tipo_producto, vc.productos
        FROM ventas_call vc
        LEFT JOIN margen_cv mc ON mc.codigo_cv = vc.codigo_cv
        WHERE UPPER(COALESCE(vc.vendedor,'')) NOT IN ('', 'NAS')
          AND NOT (UPPER(COALESCE(vc.vendedor,'')) = 'CC12' AND (vc.anio_cv > 2026 OR (vc.anio_cv = 2026 AND vc.mes_cv >= 9)))
      ),
      cat AS (SELECT *, ${CAT_CASE} AS categoria FROM base)
      SELECT asesor_key AS asesor, anio_cv AS anio, mes_cv AS mes, categoria,
        ROUND(SUM(monto_consolidado))::int AS monto, COUNT(*)::int AS ops
      FROM cat
      WHERE UPPER(COALESCE(estado_venta,'')) NOT IN ('NOTA DE CRÉDITO', 'NOTA DE CREDITO')
        AND monto_consolidado > 0
        AND (anio_cv, mes_cv) >= ($1::int, $2::int) AND (anio_cv, mes_cv) <= ($3::int, $4::int)
      GROUP BY 1, 2, 3, 4
      ORDER BY 1, 2, 3`;

    const rows = await cached(`ventas-linea-asesor|v3|${canal}|${anioDesde}|${mesDesde}|${anioHasta}|${mesHasta}|${tienda}`, req.query.fresh,
      async () => (await pgPool.query(sql, [anioDesde, mesDesde, anioHasta, mesHasta])).rows);

    // Meses "proyección": el mes aún no está cubierto del todo por margen_ventas
    // (se actualiza con rezago) → su Motos/Melamina se aproxima por texto, no exacto.
    const { rows: mvRows } = await pgPool.query(`SELECT MAX(fecha) AS ultima FROM margen_ventas`);
    const ultima = mvRows[0]?.ultima ? new Date(mvRows[0].ultima) : null;
    const mesesProyeccion = [];
    const totalDesde = anioDesde * 12 + (mesDesde - 1);
    const totalHasta = anioHasta * 12 + (mesHasta - 1);
    for (let t = totalDesde; t <= totalHasta; t++) {
      const a = Math.floor(t / 12), m = (t % 12) + 1;
      const finMes = new Date(a, m, 0);   // último día del mes
      if (!ultima || finMes > ultima) mesesProyeccion.push(`${a}-${String(m).padStart(2, '0')}`);
    }
    res.json({ rows, mesesProyeccion });
  } catch (e) { console.error('❌ GET /ventas-linea-asesor:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Metas editables por sede (cuadros General y Motos del módulo Avance de Metas).
// clave: '<YYYY-MM>:general:<sedeNorm>', '<YYYY-MM>:motos:<sedeNorm>'… (cada mes la suya). Las
// antiguas, sin mes, siguen valiendo de base para los meses en que no se puso otra.
let metasAvanceLista = false;
async function ensureMetasAvanceSchema() {
  if (!pgPool || metasAvanceLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS metas_avance_sede (
      id             BIGSERIAL PRIMARY KEY,
      clave          TEXT UNIQUE NOT NULL,
      meta           NUMERIC(14,2) NOT NULL DEFAULT 0,
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
  metasAvanceLista = true;
}
// GET /metas-avance → { <clave>: meta }
app.get('/metas-avance', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureMetasAvanceSchema();
    res.set('Cache-Control', 'no-store');
    const { rows } = await pgPool.query('SELECT clave, meta FROM metas_avance_sede');
    const map = {}; rows.forEach(r => { map[r.clave] = Number(r.meta); });
    res.json(map);
  } catch (e) { console.error('❌ GET /metas-avance:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
// PUT /metas-avance { clave, meta } → upsert (edición en la propia tabla del módulo).
app.put('/metas-avance', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const clave = String(req.body?.clave || '').trim();
  const meta = Number(req.body?.meta) || 0;
  if (!clave) return res.status(400).json({ success: false, message: 'Falta clave.' });
  try {
    await ensureMetasAvanceSchema();
    await pgPool.query(
      `INSERT INTO metas_avance_sede (clave, meta) VALUES ($1, $2)
       ON CONFLICT (clave) DO UPDATE SET meta = EXCLUDED.meta, actualizado_en = now()`, [clave, meta]);
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /metas-avance:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Concreción de Cartera por Sede (módulo nuevo) ────────────────────────────
// Guarda, mes a mes, la "base asignada" que se sube por Excel (misma cartera que
// Comparativo Cartera vs Ventas, pero PERSISTIDA) para poder ver la evolución de
// varios meses sin volver a subir el archivo cada vez. El cruce cartera↔ventas
// (quién convirtió, por sede) sigue haciéndose en el navegador, igual que en ese
// módulo; aquí solo se guarda la base y, una vez calculado el resultado de un mes
// que ya quedó en el pasado, se CONGELA (snapshot) para que una Nota de Crédito o
// incautación posterior no le cambie el número a un mes que ya cerró.
const DIA_CONGELAR = 6;   // mismo valor en concrecion-cartera.component.ts
let carteraMensualLista = false;
async function ensureCarteraMensualSchema() {
  if (!pgPool || carteraMensualLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cartera_mensual (
      id           BIGSERIAL PRIMARY KEY,
      anio         INT  NOT NULL,
      mes          INT  NOT NULL,
      dni          TEXT NOT NULL,
      vendedor     TEXT NOT NULL DEFAULT '',
      tipo_base    TEXT NOT NULL DEFAULT '',
      tipo_cliente TEXT NOT NULL DEFAULT '',
      sede         TEXT NOT NULL DEFAULT '',
      cargado_en   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_cartera_mensual_mes ON cartera_mensual (anio, mes);
    CREATE TABLE IF NOT EXISTS cartera_mensual_snapshot (
      id           BIGSERIAL PRIMARY KEY,
      anio         INT NOT NULL,
      mes          INT NOT NULL,
      sede         TEXT NOT NULL,
      asignados    INT NOT NULL DEFAULT 0,
      vendidos     INT NOT NULL DEFAULT 0,
      monto        NUMERIC(14,2) NOT NULL DEFAULT 0,
      congelado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (anio, mes, sede)
    );
  `);
  carteraMensualLista = true;
}

// GET /cartera-mensual/meses → [{anio, mes}] con base cargada, para el selector.
app.get('/cartera-mensual/meses', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCarteraMensualSchema();
    const { rows } = await pgPool.query(`SELECT DISTINCT anio, mes FROM cartera_mensual ORDER BY anio, mes`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cartera-mensual/meses:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /cartera-mensual?anio=&mes= → filas de la base asignada ese mes (para cruzar con ventas).
app.get('/cartera-mensual', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const anio = parseInt(req.query.anio, 10);
  const mes = parseInt(req.query.mes, 10);
  if (!anio || !mes) return res.status(400).json({ success: false, message: 'Faltan anio/mes.' });
  try {
    await ensureCarteraMensualSchema();
    const { rows } = await pgPool.query(
      `SELECT dni, vendedor, tipo_base AS "tipoBase", tipo_cliente AS "tipoCliente", sede
         FROM cartera_mensual WHERE anio = $1 AND mes = $2`, [anio, mes]);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cartera-mensual:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /cartera-mensual/import { anio, mes, filas:[{dni,vendedor,tipoBase,tipoCliente,sede}] }
// Reemplaza TODA la base de ese mes (volver a subir el Excel = reemplazo, no se acumula).
app.post('/cartera-mensual/import', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const anio = parseInt(req.body?.anio, 10);
  const mes = parseInt(req.body?.mes, 10);
  const filas = Array.isArray(req.body?.filas) ? req.body.filas : [];
  if (!anio || !mes) return res.status(400).json({ success: false, message: 'Faltan anio/mes.' });
  if (!filas.length) return res.status(400).json({ success: false, message: 'El archivo no tiene filas válidas.' });
  const COLS = ['anio', 'mes', 'dni', 'vendedor', 'tipo_base', 'tipo_cliente', 'sede'];
  const client = await pgPool.connect();
  try {
    await ensureCarteraMensualSchema();
    await client.query('BEGIN');
    await client.query('DELETE FROM cartera_mensual WHERE anio = $1 AND mes = $2', [anio, mes]);
    const CHUNK = 1000;
    for (let i = 0; i < filas.length; i += CHUNK) {
      const lote = filas.slice(i, i + CHUNK);
      const params = [];
      const tuples = lote.map((f, idx) => {
        const base = idx * COLS.length;
        params.push(anio, mes, toStr(f.dni) || '', toStr(f.vendedor) || '', toStr(f.tipoBase) || '', toStr(f.tipoCliente) || '', toStr(f.sede) || '');
        return '(' + COLS.map((_, j) => `$${base + j + 1}`).join(',') + ')';
      });
      await client.query(`INSERT INTO cartera_mensual (${COLS.join(',')}) VALUES ${tuples.join(',')}`, params);
    }
    // Si se vuelve a subir la base de un mes, el snapshot congelado (si lo había)
    // queda obsoleto: se borra para que se recalcule con la base nueva.
    await client.query('DELETE FROM cartera_mensual_snapshot WHERE anio = $1 AND mes = $2', [anio, mes]);
    await client.query('COMMIT');
    res.json({ success: true, filas: filas.length });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ POST /cartera-mensual/import:', e);
    res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  } finally { client.release(); }
});

// GET /cartera-mensual/snapshot?anio=&mes= → [{sede,asignados,vendidos,monto}] si ese mes
// ya quedó congelado (vacío si todavía no se congeló, ej. el mes en curso).
app.get('/cartera-mensual/snapshot', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const anio = parseInt(req.query.anio, 10);
  const mes = parseInt(req.query.mes, 10);
  if (!anio || !mes) return res.status(400).json({ success: false, message: 'Faltan anio/mes.' });
  try {
    await ensureCarteraMensualSchema();
    const { rows } = await pgPool.query(
      `SELECT sede, asignados, vendidos, monto::float8 AS monto
         FROM cartera_mensual_snapshot WHERE anio = $1 AND mes = $2`, [anio, mes]);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cartera-mensual/snapshot:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /cartera-mensual/snapshot { anio, mes, filas:[{sede,asignados,vendidos,monto}] }
// Congela el resultado de un mes que ya pasó. NUNCA pisa un snapshot que ya existe
// (ON CONFLICT DO NOTHING): una vez congelado, un mes no se vuelve a tocar salvo que
// se borre explícitamente (ej. al volver a subir la base de ese mes, ver /import).
app.post('/cartera-mensual/snapshot', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const anio = parseInt(req.body?.anio, 10);
  const mes = parseInt(req.body?.mes, 10);
  const filas = Array.isArray(req.body?.filas) ? req.body.filas : [];
  if (!anio || !mes) return res.status(400).json({ success: false, message: 'Faltan anio/mes.' });
  // Las últimas ventas del mes se cargan los primeros días del siguiente: congelar antes (o sin
  // ventas) dejaría el mes incompleto para siempre.
  if (Date.now() - 5 * 3600 * 1000 < Date.UTC(anio, mes, DIA_CONGELAR)) {
    return res.status(409).json({ success: false, message: `El mes se congela desde el día ${DIA_CONGELAR} del mes siguiente.` });
  }
  if (!filas.some(f => toInt(f.vendidos) > 0)) return res.status(409).json({ success: false, message: 'Sin ventas: el mes no se congela.' });
  try {
    await ensureCarteraMensualSchema();
    for (const f of filas) {
      await pgPool.query(
        `INSERT INTO cartera_mensual_snapshot (anio, mes, sede, asignados, vendidos, monto)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (anio, mes, sede) DO NOTHING`,
        [anio, mes, toStr(f.sede) || 'SIN SEDE', toInt(f.asignados) || 0, toInt(f.vendidos) || 0, toNum(f.monto) || 0]);
    }
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /cartera-mensual/snapshot:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Health ───────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({
  ok: true, service: 'ventas-service', db: !!pgPool, ts: new Date().toISOString(),
}));

module.exports = app;   // (Unificado) sin listen: escucha el server.js unificado
