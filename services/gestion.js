// ─────────────────────────────────────────────────────────────────────────────
// gestion-service — Microservicio Leoncito
// Extraído de sheets-api (strangler-fig). Bloque "gestión en BD" (Postgres/Neon):
//   • Registro de Gestión   → POST /gestion
//   • Control Supervisor     → POST/GET/PUT/DELETE /control-supervisor  (incl. fotos base64)
// Misma BD y mismas tablas (gestion, control_supervisor) que usaba el monolito.
// Timezone: marca_temporal se guarda como hora de Lima (ahoraLima), igual que antes.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
const express = require('express');
const compression = require('compression');
const { aplicarSeguridad, leerCuerpo, esFotoNueva, esRutaFoto, esDestinoPush, crearRequireAuth, firmarTokenServicio, aplicarReglas, bloquearRegistroNocturno, fueraDeHorarioRegistro } = require('./_security');
const { aplicarAlcance, registroPropio, filaPropia, cuerpoDeSuSede, cuerpoDeSuEquipo, tiendasDeJefatura } = require('./_alcance');
const ruge = require('./_ruge');
const panel = require('./_panel');
const exped = require('./_expedientes');
const pubmp = require('./_publicaciones');

const app = express();
const PORT = process.env.PORT || 4004;

app.use(compression());   // gzip: comprime las respuestas JSON (5-10× menos bytes)
aplicarSeguridad(app);    // trust proxy + helmet + CORS restringido + rate limit general
app.use(crearRequireAuth());   // todas las rutas de este servicio exigen sesión
app.use(leerCuerpo('20mb'));   // límite alto: el control del supervisor trae fotos en base64
// Quién puede hacer qué (validado aquí, no en el navegador). Los asesores registran; editar,
// borrar, sincronizar y los módulos de supervisión son de jefatura o de quien tenga el módulo.
aplicarReglas(app, [
  { rutas: ['/gestion/sync-sedes'], nivel: 'jefatura', modulos: ['control-gestion-sede'] },
  { rutas: ['/call-sedes/sync'], nivel: 'jefatura', modulos: ['control-call-sedes'] },
  { rutas: ['/gestion'], nivel: 'jefatura', metodos: ['PUT', 'DELETE'], modulos: ['gestion-sede'] },
  { rutas: ['/call-sedes'], nivel: 'jefatura', metodos: ['PUT', 'DELETE'], modulos: ['gestion-call-sedes'] },
  { rutas: ['/gestion-kommo'], nivel: 'jefatura', metodos: ['PUT', 'DELETE'], modulos: ['gestion-kommo'] },
  { rutas: ['/control-supervisor'], nivel: 'jefatura', modulos: ['registro-supervisor', 'control-supervisor', 'gestion-supervisor'] },
  { rutas: ['/cierre-diario'], nivel: 'jefatura', modulos: ['cierre-diario-realzza'], jefaturaRz: true },
  { rutas: ['/eval-vendedor', '/eval-soporte', '/ruge'], nivel: 'jefatura', modulos: ['evaluacion-vendedor'] },
  { rutas: ['/pizarra'], nivel: 'jefatura', modulos: ['pizarra-metas'] },
  { rutas: ['/bonos-manuales'], nivel: 'jefatura', modulos: ['pago-bonos'] },
  { rutas: ['/cartera-piso'], nivel: 'jefatura', modulos: ['avance-cartera', 'tendencia-cartera'] },
  { rutas: ['/productos-inventario'], nivel: 'jefatura', modulos: ['logistica-inventario'] },
  { rutas: ['/entregas'], nivel: 'jefatura', metodos: ['PUT', 'PATCH'], roles: ['chofer', 'almacenero'],
    modulos: ['logistica-entregas', 'logistica-calendario', 'logistica-despacho', 'logistica-rutas'] },
  { rutas: ['/entregas'], nivel: 'jefatura', metodos: ['DELETE'], modulos: ['logistica-entregas'] },
]);
// Tiendas Realzza: desde las 21:00 (Lima) no se registra gestión, KOMMO/market place, plantilla
// de cierre, marcas del cronograma ni el registro del supervisor (ver _security.js).
bloquearRegistroNocturno(app, ['/gestion', '/gestion-kommo', '/control-supervisor', '/cierre-diario', '/cronograma']);
// Qué puede LEER cada uno (ver _alcance.js). Un endpoint nuevo que no esté aquí responde 403
// a todos menos al administrador.
const MODS_LOGISTICA = ['logistica-registrar', 'logistica-entregas', 'logistica-calendario', 'logistica-despacho', 'logistica-rutas', 'logistica-inventario'];
const MODS_SUPERVISOR = ['registro-supervisor', 'control-supervisor', 'gestion-supervisor'];
const ENTREGA_PROPIA = (ids) => filaPropia('SELECT sede FROM entregas WHERE id::text = ANY($1)', { porSede: true, ...(ids ? { ids } : {}) });
const idsDelCuerpo = (req) => (Array.isArray(req.body?.ids) ? req.body.ids : []).map(x => parseInt(x, 10)).filter(Boolean);
aplicarAlcance(app, [
  { ruta: ['/health', '/recordatorios/mios', '/recordatorios/stream', '/push/clave-publica', '/cronograma/marcas'], modulos: ['*'], libre: true },   // propios de la sesión
  { ruta: '/mis-agendamientos', modulos: ['mi-panel'], libre: true },   // solo los del asesor de la sesión
  // Expedientes de motos: el asesor ve y marca solo los suyos (sale de la sesión); la jefatura Realzza
  // ve y verifica los de sus tiendas.
  { ruta: '/expedientes-moto/mios', modulos: ['mi-panel'], libre: true },
  { ruta: '/expedientes-moto/:cv', metodo: 'POST', modulos: ['mi-panel'],
    antes: async (req, ctx) => ctx.esMio(await vendedorDeVentaMoto(req.params.cv || req.path.split('/').pop())) },
  { ruta: '/expedientes-moto', modulos: ['panel-supervisor'], jefaturaRz: true, tiendaCap: true,
    forma: (d, ctx) => { const rows = ctx.propio ? [] : d.rows.filter(r => ctx.global || ctx.sedeOk(r.tienda, true)); return { ...d, rows, vendedores: exped.resumenPorVendedor(rows) }; } },
  { ruta: '/expedientes-moto/:cv/verificar', metodo: 'POST', modulos: ['panel-supervisor'], jefaturaRz: true, tiendaCap: true,
    antes: async (req, ctx) => !ctx.propio && (ctx.global || ctx.sedeOk(exped.tiendaDeSede(await sedeDeVentaMoto(req.path.split('/')[2])), true)) },
  // Publicaciones en Market Place: el asesor sube sus capturas (sale de la sesión); la jefatura
  // Realzza ve y valida las de sus tiendas.
  { ruta: '/publicaciones-mp/mias', modulos: ['mi-panel'], libre: true },
  { ruta: '/mi-ruge', modulos: ['mi-panel'], libre: true },   // Ruge Realzza: solo lo del asesor de la sesión
  { ruta: '/publicaciones-mp', metodo: 'POST', modulos: ['mi-panel'], libre: true },
  { ruta: '/publicaciones-mp/:id', metodo: 'DELETE', modulos: ['mi-panel'],
    antes: async (req, ctx) => ctx.esMio((await publicacionMp(req.path.split('/').pop()))?.asesor) },
  { ruta: '/publicaciones-mp', modulos: ['panel-supervisor'], jefaturaRz: true, tiendaCap: true,
    forma: (d, ctx) => { const ok = (x) => !ctx.propio && (ctx.global || ctx.sedeOk(x.tienda, true)); return { ...d, rows: d.rows.filter(ok), equipo: d.equipo.filter(ok) }; } },
  { ruta: '/publicaciones-mp/:id/revisar', metodo: 'POST', modulos: ['panel-supervisor'], jefaturaRz: true, tiendaCap: true,
    antes: async (req, ctx) => { const r = await publicacionMp(req.path.split('/')[2]); return !!r && !ctx.propio && (ctx.global || ctx.sedeOk(r.tienda, true)); } },
  { ruta: ['/recordatorios/:id/visto', '/push/suscribir', '/push/desuscribir', '/push/prueba', '/cronograma/marcas'], metodo: 'POST', modulos: ['*'] },
  { ruta: '/push/suscripciones', modulos: ['cierre-diario-realzza'], jefaturaRz: true,
    forma: (d, ctx) => (ctx.propio ? [] : d.filter(x => ctx.global || (x.tiendas || []).some(t => ctx.sedeOk(t, true)))) },
  { ruta: '/gestion', modulos: ['mi-panel', 'gestion-sede', 'control-gestion-sede', 'cierre-gestion-sedes', 'avance-cartera', 'tendencia-cartera'], asesor: 'asesor', sede: 'sede' },
  { ruta: '/evolucion', modulos: ['control-gestion-sede'], asesor: 'asesor', sede: 'sede',
    forma: (d, ctx, filtrar) => ({ porDia: filtrar(d.porDia), asesores: filtrar(d.asesores) }) },
  { ruta: '/call-sedes', modulos: ['mi-panel', 'cierre-gestion-sedes', 'control-call-sedes', 'evolucion-registros', 'embudos-gestion', 'gestion-call-sedes', 'agendamientos-sedes'],
    asesor: 'asesor', sede: 'sede', identidad: 'asesor', compartir: ['agendamientos-sedes'] },
  // Pizarra de Metas: una por sede y día; cada quien solo la de su(s) sede(s).
  { ruta: '/pizarra', modulos: ['pizarra-metas'], libre: true, antes: (req, ctx) => !ctx.propio && ctx.sedeOk(req.query.sede) },
  { ruta: '/pizarra', metodo: 'PUT', modulos: ['pizarra-metas'], antes: (req, ctx) => !ctx.propio && ctx.sedeOk(req.body?.sede) },
  { ruta: '/gestion-kommo', modulos: ['mi-panel', 'agendamientos-kommo', 'gestion-kommo', 'cierre', 'embudos-gestion', 'actividad-realzza', 'listado-kommo-realzza', 'registro-supervisor', 'control-supervisor'],
    asesor: ['asesor', 'ASESOR CONTACT', 'ASESOR REALZZA'], sede: ['sede', 'SEDE'], cap: true, compartir: ['agendamientos-kommo'] },
  { ruta: ['/gestion-kommo/embudo-mp', '/gestion-kommo/ventas-mp'], modulos: ['embudo-market-place'], tienda: 'tienda', libre: true },
  { ruta: '/gestion-kommo/lead-match', metodo: 'POST', modulos: ['maduracion-leads'] },
  { ruta: '/control-supervisor', modulos: MODS_SUPERVISOR, asesor: 'asesor', cap: true },
  // La Plantilla de Cierre se abre desde el Cronograma, que ve toda la jefatura Realzza.
  { ruta: ['/cierre-diario', '/cierre-diario/sugerido'], modulos: ['cierre-diario-realzza'], jefaturaRz: true, tienda: 'tienda', libre: true },
  // Panel de supervisión: lo abre toda la jefatura Realzza (sin asignar módulo); solo sus tiendas.
  { ruta: ['/panel-supervisor', '/panel-supervisor/agendamientos'], modulos: ['panel-supervisor'], jefaturaRz: true, tiendaCap: true,
    forma: (d, ctx) => ({ ...d, tiendas: ctx.propio ? [] : d.tiendas.filter(t => ctx.global || ctx.sedeOk(t.tienda, true)) }) },
  { ruta: '/eval-soporte', modulos: ['evaluacion-vendedor'], tiendaCap: true, asesor: 'vendedor', sede: 'tienda', rz: true, cap: true },
  { ruta: '/ruge/evaluaciones', modulos: ['evaluacion-vendedor'], tiendaCap: true, asesor: 'vendedor', sede: 'tienda', rz: true, cap: true },
  { ruta: '/ruge/gestion-mes', modulos: ['evaluacion-vendedor', 'cierre'], tiendaCap: true, asesor: 'asesor', cap: true },
  { ruta: '/ruge/supervisores', modulos: ['evaluacion-vendedor'], tiendaCap: true,
    forma: (d, ctx) => (ctx.global && !ctx.propio ? d : ruge.soloTiendas(d, (t) => !ctx.propio && ctx.sedeOk(t, true))) },
  { ruta: '/eval-vendedor', modulos: ['evaluacion-vendedor'], tiendaCap: true, asesor: 'vendedor', cap: true,
    forma: (d, ctx, filtrar) => {
      const suyos = (o) => Object.fromEntries(Object.entries(o || {}).filter(([v]) => filtrar([{ vendedor: v }]).length));
      return { ...d, tiendas: ctx.global ? null : ctx.tiendas, evaluaciones: filtrar(d.evaluaciones), soporte: suyos(d.soporte), embudo: suyos(d.embudo) };
    } },
  { ruta: '/bonos-manuales', modulos: ['pago-bonos'], asesor: 'asesor', cap: true },
  { ruta: '/cartera-piso/meses', modulos: ['tendencia-cartera', 'avance-cartera'], libre: true },
  { ruta: '/cartera-piso/:anio/:mes', modulos: ['tendencia-cartera', 'avance-cartera'], asesor: 'asesor', sede: 'sede' },
  { ruta: '/entregas', modulos: MODS_LOGISTICA, sede: 'sede', porSede: true },
  { ruta: '/productos-inventario', modulos: MODS_LOGISTICA, libre: true },
  // Registros: el asesor sale de la sesión.
  { ruta: '/gestion', metodo: 'POST', modulos: ['registro-gestion'], antes: registroPropio('asesor') },
  { ruta: '/call-sedes', metodo: 'POST', modulos: ['registro-market-place'], antes: registroPropio('asesor') },
  { ruta: '/gestion-kommo', metodo: 'POST', modulos: ['registro-kommo'], antes: registroPropio('asesor') },
  { ruta: '/gestion-cobranza', metodo: 'POST', modulos: ['registro-cobranza'], antes: registroPropio() },
  { ruta: '/entregas', metodo: 'POST', modulos: ['logistica-registrar', 'logistica-entregas'], antes: registroPropio() },
  { ruta: '/control-supervisor', metodo: 'POST', modulos: MODS_SUPERVISOR, antes: registroPropio() },
  // Ediciones: solo filas de su sede.
  { ruta: '/cierre-diario', metodo: 'POST', modulos: ['cierre-diario-realzza'], jefaturaRz: true, antes: cuerpoDeSuSede('tienda', true) },
  { ruta: ['/eval-vendedor', '/eval-soporte', '/ruge/evaluaciones', '/ruge/exclusiones'], metodo: 'POST', modulos: ['evaluacion-vendedor'], tiendaCap: true, antes: cuerpoDeSuEquipo('vendedor', 'tienda') },
  { ruta: '/ruge/exclusiones/:id', metodo: 'DELETE', modulos: ['evaluacion-vendedor'], tiendaCap: true,
    antes: filaPropia('SELECT tienda AS sede, vendedor AS asesor FROM ruge_exclusiones WHERE id::text = ANY($1)', { rz: true }) },
  { ruta: '/eval-soporte/:id', metodo: 'DELETE', modulos: ['evaluacion-vendedor'], tiendaCap: true,
    antes: filaPropia('SELECT tienda AS sede, vendedor AS asesor FROM eval_soporte WHERE id::text = ANY($1)', { rz: true, cap: true }) },
  { ruta: '/cartera-piso/:anio/:mes', metodo: 'PUT', modulos: ['tendencia-cartera', 'avance-cartera'], soloGlobal: true },
  { ruta: '/cartera-piso/:anio/:mes', metodo: 'DELETE', modulos: ['tendencia-cartera', 'avance-cartera'], soloGlobal: true },
  { ruta: '/bonos-manuales', metodo: 'POST', modulos: ['pago-bonos'], soloGlobal: true },
  ...['PUT', 'DELETE'].flatMap(metodo => [
    { ruta: '/gestion/:id', metodo, modulos: ['gestion-sede'], antes: filaPropia('SELECT sede, asesor FROM gestion WHERE id::text = ANY($1)') },
    { ruta: '/call-sedes/:id', metodo, modulos: ['gestion-call-sedes'], antes: filaPropia('SELECT sede, asesor FROM gestion_call_sedes WHERE id::text = ANY($1)') },
    { ruta: '/gestion-kommo/:id', metodo, modulos: ['gestion-kommo'], antes: filaPropia('SELECT sede, asesor FROM gestion_kommo WHERE id::text = ANY($1)', { cap: true }) },
    { ruta: '/control-supervisor/:id', metodo, modulos: MODS_SUPERVISOR, antes: filaPropia('SELECT NULL AS sede, asesor FROM control_supervisor WHERE id::text = ANY($1)', { cap: true }) },
    { ruta: '/bonos-manuales/:id', metodo, modulos: ['pago-bonos'], soloGlobal: true },
    { ruta: '/entregas/:id', metodo, modulos: MODS_LOGISTICA, antes: ENTREGA_PROPIA() },
  ]),
  { ruta: ['/entregas/entregar', '/entregas/reprogramar', '/entregas/asignar-vehiculo', '/entregas/asignar-almacenero'], metodo: 'PATCH', modulos: MODS_LOGISTICA, antes: ENTREGA_PROPIA(idsDelCuerpo) },
]);

// Token de SERVICIO para las llamadas internas a sheets.js (GET /data/sedes,
// /data/ferre) — no son llamadas de un usuario, pero sheets.js igual exige un
// JWT válido en todas sus rutas salvo login.
const TOKEN_SERVICIO = firmarTokenServicio();

const pgPool = require('./_db').pool;   // pool único compartido (ver _db.js)
// Sin este listener, un cliente IDLE del pool al que Supabase le corta la conexión dispara
// un 'error' no manejado que TUMBA TODO EL PROCESO (ver mismo fix en services/ventas.js).
if (pgPool) pgPool.on('error', (err) => console.error('⚠️ pgPool (gestion) error en cliente idle:', err.message));

// ── Helpers compartidos (portados idénticos del monolito) ────────────────────
// Fecha/hora actual en America/Lima como string (no se convierte a UTC al insertar).
function ahoraLima() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const p = {};
  for (const x of parts) if (x.type !== 'literal') p[x.type] = x.value;
  const hh = p.hour === '24' ? '00' : p.hour;
  return {
    ts: `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`,
    raw: `${+p.day}/${+p.month}/${+p.year} ${+hh}:${p.minute}:${p.second}`,
  };
}

// Construye el SET de un UPDATE a partir del body (ignora marca_temporal/id).
function construirUpdate(body, sheetToCol, colsSnake) {
  const sets = [], params = [];
  for (const [k, v] of Object.entries(body || {})) {
    const col = sheetToCol[k] || (colsSnake.includes(k) ? k : null);
    if (!col || col === 'marca_temporal' || col === 'marca_temporal_raw' || col === 'origen' || col === 'fotos') continue;
    params.push(v === '' ? null : v);
    sets.push(`${col} = $${params.length}`);
  }
  return { sets, params };
}

// La columna `fotos` guarda un JSON array. Tras migrar a Storage son RUTAS del bucket
// (p.ej. "123/0.jpg"); las filas antiguas podrían tener aún data-URIs base64.
function parseFotos(v) {
  if (!v) return [];
  try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; }
}

// ── Supabase Storage (fotos del supervisor, bucket privado) ──────────────────
// En la BD `fotos` guarda RUTAS; al leer se devuelven URLs firmadas (temporales).
const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const FOTOS_BUCKET = 'supervisor-fotos';
const storageOn = () => !!(SB_URL && SB_KEY);
const sbHeaders = (extra = {}) => ({ Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY, ...extra });

// Sube un data-URI base64 y devuelve su ruta en el bucket. Si no es base64 o no hay
// Storage configurado, devuelve el valor tal cual (compatibilidad hacia atrás).
async function subirFoto(dataUri, id, i) {
  if (typeof dataUri !== 'string' || !dataUri.startsWith('data:') || !storageOn()) return dataUri;
  const m = /^data:(image\/\w+);base64,(.*)$/s.exec(dataUri);
  if (!m) return dataUri;
  const mime = m[1], buf = Buffer.from(m[2], 'base64');
  const ext = mime.split('/')[1] === 'jpeg' ? 'jpg' : mime.split('/')[1];
  const path = `${id}/${i}.${ext}`;
  const r = await fetch(`${SB_URL}/storage/v1/object/${FOTOS_BUCKET}/${path}`, {
    method: 'POST', headers: sbHeaders({ 'Content-Type': mime, 'x-upsert': 'true' }), body: buf,
  });
  if (!r.ok) throw new Error('Storage upload ' + r.status);
  return path;
}
// Sube todas las fotos de un registro → array de rutas (o el base64 si no hay Storage).
async function subirFotos(arr, id) {
  if (!Array.isArray(arr) || !arr.length) return [];
  if (!storageOn()) return arr;
  const out = []; let i = 0;
  for (const d of arr) { out.push(await subirFoto(d, id, i)); i++; }
  return out;
}
// Ruta del bucket → URL firmada temporal (2 h). data:/http se devuelven igual.
async function urlFirmada(v) {
  if (typeof v !== 'string' || !esRutaFoto(v) || !storageOn()) return v;
  try {
    const r = await fetch(`${SB_URL}/storage/v1/object/sign/${FOTOS_BUCKET}/${v}`, {
      method: 'POST', headers: sbHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ expiresIn: 7200 }),
    });
    if (!r.ok) return v;
    const j = await r.json();
    return j.signedURL ? `${SB_URL}/storage/v1${j.signedURL}` : v;
  } catch { return v; }
}
const firmarFotos = (arr) => Promise.all((arr || []).map(urlFirmada));

// ─────────────────────────────────────────────────────────────────────────────
// 📝 REGISTRO DE GESTIÓN → tabla `gestion`
// ─────────────────────────────────────────────────────────────────────────────
let gestionSchemaLista = false;
async function ensureGestionSchema() {
  if (!pgPool || gestionSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion (
      id                  BIGSERIAL PRIMARY KEY,
      creado_en           TIMESTAMPTZ NOT NULL DEFAULT now(),
      registrado_por      TEXT,
      dni_cliente         TEXT NOT NULL,
      sede                TEXT NOT NULL,
      asesor              TEXT NOT NULL,
      tipo_gestion        TEXT NOT NULL,
      resultado           TEXT NOT NULL,
      motivo_contacto     TEXT,
      motivo_no_contacto  TEXT,
      fecha_compromiso    DATE,
      valor_venta         NUMERIC,
      producto_interes    TEXT,
      detalle_contacto    TEXT,
      celular_actualizado TEXT
    );
  `);
  // Columnas para migración/sincronización desde la hoja "sedes":
  //   marca_temporal   = fecha real de la gestión (del sheet; en app = creado_en)
  //   origen           = 'app' (registro por plataforma) | 'sheet' (importado del formulario)
  //   hash_row         = huella de la fila para no duplicar al re-sincronizar
  await pgPool.query(`ALTER TABLE gestion ADD COLUMN IF NOT EXISTS marca_temporal TIMESTAMP`);
  await pgPool.query(`ALTER TABLE gestion ADD COLUMN IF NOT EXISTS origen TEXT NOT NULL DEFAULT 'app'`);
  await pgPool.query(`ALTER TABLE gestion ADD COLUMN IF NOT EXISTS hash_row TEXT`);
  // Comentario cuando el motivo de contacto es "No desea -sin razón" (columna nueva
  // del formulario/hoja: 'DETALLE(COMENTARIO) NO DESEA SIN RAZON').
  await pgPool.query(`ALTER TABLE gestion ADD COLUMN IF NOT EXISTS detalle_no_desea TEXT`);
  // Celular Gestionado: número al que REALMENTE se llamó, obligatorio en TODA gestión
  // (a diferencia de celular_actualizado, que solo aplica en la rama "detalle"). Permite
  // saber con certeza qué número se gestionó en cada registro (Avance de Cartera → Intensidad).
  await pgPool.query(`ALTER TABLE gestion ADD COLUMN IF NOT EXISTS celular_gestionado TEXT`);
  // Comentario cuando el motivo (contacto o no contacto) es "Política FEM" (columna
  // nueva del formulario/hoja: 'DETALLE(COMENTARIO) POLITICA FEM').
  await pgPool.query(`ALTER TABLE gestion ADD COLUMN IF NOT EXISTS detalle_politica_fem TEXT`);
  await pgPool.query(`CREATE UNIQUE INDEX IF NOT EXISTS ux_gestion_hash ON gestion (hash_row) WHERE hash_row IS NOT NULL`);
  await pgPool.query(`CREATE INDEX IF NOT EXISTS ix_gestion_marca ON gestion (marca_temporal)`);
  // Parcial (casi vacío): filas sin marca_temporal → MAX(creado_en) instantáneo en sync-sedes.
  await pgPool.query(`CREATE INDEX IF NOT EXISTS ix_gestion_creado_sin_marca ON gestion (creado_en) WHERE marca_temporal IS NULL`);
  await pgPool.query(`CREATE INDEX IF NOT EXISTS ix_gestion_sede ON gestion (sede)`);
  // Índice por DÍA (marca_temporal::date) → el filtro por fecha de /gestion usa Index Scan
  // en vez de Seq Scan sobre las ~150k filas. (Ver GET /gestion.)
  await pgPool.query(`CREATE INDEX IF NOT EXISTS ix_gestion_marca_dia ON gestion ((marca_temporal::date))`);
  gestionSchemaLista = true;
}

app.post('/gestion', async (req, res) => {
  if (!pgPool) {
    return res.status(500).json({ success: false, message: 'Base de datos no configurada (falta DATABASE_URL).' });
  }
  const b = req.body || {};
  const requeridos = ['dni_cliente', 'celular_gestionado', 'sede', 'asesor', 'tipo_gestion', 'resultado'];
  for (const campo of requeridos) {
    if (!b[campo] || b[campo].toString().trim() === '') {
      return res.status(400).json({ success: false, message: `Falta el campo obligatorio: ${campo}.` });
    }
  }

  const norm = (v) => (v === undefined || v === null || v === '' ? null : v);
  const valorVenta = (b.valor_venta === '' || b.valor_venta === undefined || b.valor_venta === null)
    ? null
    : Number(String(b.valor_venta).replace(/[^0-9.]/g, '')) || null;

  try {
    await ensureGestionSchema();
    const q = `INSERT INTO gestion
      (registrado_por, dni_cliente, celular_gestionado, sede, asesor, tipo_gestion, resultado,
       motivo_contacto, motivo_no_contacto, fecha_compromiso, valor_venta,
       producto_interes, detalle_contacto, celular_actualizado, detalle_no_desea, detalle_politica_fem, marca_temporal)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, (now() AT TIME ZONE 'America/Lima')) RETURNING *`;
    const vals = [
      norm(b.registrado_por), b.dni_cliente, b.celular_gestionado, b.sede, b.asesor, b.tipo_gestion, b.resultado,
      norm(b.motivo_contacto), norm(b.motivo_no_contacto), norm(b.fecha_compromiso), valorVenta,
      norm(b.producto_interes), norm(b.detalle_contacto), norm(b.celular_actualizado), norm(b.detalle_no_desea), norm(b.detalle_politica_fem),
    ];
    const { rows } = await pgPool.query(q, vals);
    res.json({ success: true, gestion: rows[0] });
  } catch (error) {
    console.error('❌ Error en POST /gestion:', error);
    res.status(500).json({ success: false, message: 'No se pudo guardar la gestión.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔄 MIGRACIÓN/SINCRONIZACIÓN de la gestión de SEDES (hoja "sedes" → tabla gestion)
//   • Ferreñafe registra por la plataforma (POST /gestion, origen 'app').
//   • Las demás sedes usan el formulario; el botón "Sincronizar" copia lo NUEVO del
//     sheet a la BD (ON CONFLICT hash → idempotente). Control Gestión Sede lee la BD.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const SHEETS_API_URL = (process.env.SHEETS_API_URL || 'https://api-leoncito.onrender.com').replace(/\/+$/, '');
const SEDES_ASESOR_COLS = ['MOTUPE', 'OLMOS', 'FERREÑAFE', 'JAYANCA', 'MOCHUMI', 'MORROPE', 'LAMBAYEQUE', 'OYOTUN', 'CAYALTI', 'CHONGOYAPE'];
const txt = (v) => (v === undefined || v === null ? '' : String(v).trim());

function parseMarcaSheet(raw) {
  const m = txt(raw).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const dt = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0));
  return isNaN(dt) ? null : dt;
}
function parseFechaCompromiso(raw) {
  const v = txt(raw); if (!v) return null;
  let m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function asesorDeFila(row, sede) {
  const col = `ASESOR DE VENTA ${txt(sede).toUpperCase()}`;
  if (txt(row[col])) return txt(row[col]);
  for (const c of SEDES_ASESOR_COLS) { const v = txt(row[`ASESOR DE VENTA ${c}`]); if (v) return v; }
  return '';
}
// Nombres mal escritos en las opciones del formulario de sedes → nombre correcto del CAP.
// Se corrige al guardar; la huella (hash_row) usa el nombre tal cual viene, para no duplicar.
const CORRECCION_ASESOR_SEDES = {
  'ALVITES VILCACHAGUA MILUSKA KATIUZKA': 'ALVITES VILCACHAGUA MILIUSKA KATIUZCA',
};
const corregirAsesorSede = (v) => CORRECCION_ASESOR_SEDES[txt(v).toUpperCase().replace(/\s+/g, ' ')] || v;

function mapGestionSedeSheet(row) {
  const sede = txt(row['TIENDA SEDE']);
  const asesor = asesorDeFila(row, sede);
  const dni = txt(row['DNI CLIENTE']);
  const resultado = txt(row['RESULTADO DE GESTION']);
  const celular = txt(row['N° CELULAR ACTUALIZADO']);
  const celularGestionado = txt(row['CELULAR GESTIONADO']);
  const raw = txt(row['Marca temporal']);
  const valorNum = Number(txt(row['VALOR DE LA VENTA']).replace(/[^0-9.]/g, ''));
  return {
    marca_temporal: parseMarcaSheet(raw),
    dni_cliente: dni, celular_gestionado: celularGestionado || null, sede, asesor: corregirAsesorSede(asesor),
    tipo_gestion: txt(row['TIPO DE GESTION']),
    resultado,
    motivo_contacto: txt(row['MOTIVOS "CONTACTO EN LA GESTION"']) || null,
    motivo_no_contacto: txt(row['MOTIVOS "NO CONTACTO EN LA GESTION"']) || null,
    fecha_compromiso: parseFechaCompromiso(row['FECHA DE COMPROMISO O VISITA']),
    valor_venta: valorNum || null,
    producto_interes: txt(row['PRODUCTO DE INTERES']) || null,
    detalle_contacto: txt(row['DETALLE(COMENTARIO) CONTACTO']) || null,
    celular_actualizado: celular || null,
    detalle_no_desea: txt(row['DETALLE(COMENTARIO) NO DESEA SIN RAZON']) || null,
    detalle_politica_fem: txt(row['DETALLE(COMENTARIO) POLITICA FEM']) || null,
    hash_row: crypto.createHash('sha1').update([raw, dni, asesor, resultado, celular].join('|')).digest('hex'),
  };
}

// POST /gestion/sync-sedes — copia del sheet "sedes" a la BD solo lo NUEVO (ON CONFLICT hash).
app.post('/gestion/sync-sedes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSchema();
    // Rango del sync:
    //  · Explícito (?desde=&hasta=) → ese periodo.
    //  · ?full=1 → toda la hoja (re-migración completa; lento, solo casos puntuales).
    //  · Por defecto (sin params) → "TODO LO NUEVO": desde la última fecha en BD MENOS
    //    7 días, hasta hoy. El buffer de 7 días es CLAVE: los formularios llegan tarde
    //    para días previos (p. ej. respuestas de ayer por la noche) y, si el MAX ya avanzó
    //    a hoy, esos registros quedaban colgados para siempre. Re-leer la última semana es
    //    barato e idempotente (INSERT ON CONFLICT hash DO NOTHING) y recaptura los rezagados.
    let desde = req.query.desde ? String(req.query.desde) : null;
    let hasta = req.query.hasta ? String(req.query.hasta) : null;
    if (!desde && !hasta && !req.query.full) {
      const { rows: r } = await pgPool.query(
        // = MAX(COALESCE(marca_temporal, creado_en)) pero con dos MAX que usan índice
        // (ix_gestion_marca e ix_gestion_creado_sin_marca): antes recorría toda la tabla (1,3 s).
        `SELECT to_char((GREATEST((SELECT MAX(marca_temporal) FROM gestion),
                         (SELECT MAX(creado_en) AT TIME ZONE 'America/Lima' FROM gestion WHERE marca_temporal IS NULL)))::date
                         - INTERVAL '7 days', 'YYYY-MM-DD') AS d,
                to_char(now() AT TIME ZONE 'America/Lima', 'YYYY-MM-DD') AS hoy`);
      if (r[0].d) { desde = r[0].d; hasta = r[0].hoy; }   // BD vacía → sin rango = hoja completa (1ª migración)
    }
    const qs = [];
    if (desde) qs.push(`desde=${encodeURIComponent(desde)}`);
    if (hasta) qs.push(`hasta=${encodeURIComponent(hasta)}`);
    const url = `${SHEETS_API_URL}/data/sedes${qs.length ? '?' + qs.join('&') : ''}`;
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN_SERVICIO}` }, signal: AbortSignal.timeout(120000) });
    if (!resp.ok) throw new Error(`sheets-api /data/sedes -> ${resp.status}`);
    const data = await resp.json();
    const filas = (Array.isArray(data) ? data : [])
      .map(mapGestionSedeSheet)
      .filter(f => f.dni_cliente && f.sede && f.asesor && f.tipo_gestion && f.resultado);
    const COLS = ['marca_temporal', 'dni_cliente', 'celular_gestionado', 'sede', 'asesor', 'tipo_gestion', 'resultado',
      'motivo_contacto', 'motivo_no_contacto', 'fecha_compromiso', 'valor_venta', 'producto_interes',
      'detalle_contacto', 'celular_actualizado', 'detalle_no_desea', 'detalle_politica_fem', 'hash_row', 'origen'];
    let insertados = 0;
    const client = await pgPool.connect();
    try {
      const CHUNK = 500;
      for (let i = 0; i < filas.length; i += CHUNK) {
        const chunk = filas.slice(i, i + CHUNK);
        const params = [];
        const tuples = chunk.map((f, idx) => {
          const base = idx * COLS.length;
          params.push(f.marca_temporal, f.dni_cliente, f.celular_gestionado, f.sede, f.asesor, f.tipo_gestion, f.resultado,
            f.motivo_contacto, f.motivo_no_contacto, f.fecha_compromiso, f.valor_venta, f.producto_interes,
            f.detalle_contacto, f.celular_actualizado, f.detalle_no_desea, f.detalle_politica_fem, f.hash_row, 'sheet');
          return '(' + COLS.map((_, j) => `$${base + j + 1}`).join(',') + ')';
        });
        const r = await client.query(
          `INSERT INTO gestion (${COLS.join(',')}) VALUES ${tuples.join(',')}
           ON CONFLICT (hash_row) WHERE hash_row IS NOT NULL DO NOTHING`, params);
        insertados += r.rowCount;
      }
    } finally { client.release(); }
    res.json({ success: true, leidas: data.length, validas: filas.length, insertados, duplicados: filas.length - insertados, desde, hasta });
  } catch (e) {
    console.error('❌ POST /gestion/sync-sedes:', e);
    res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

// GET /gestion?desde=&hasta=&sede= — lista la gestión de sedes desde la BD (fuente única).
// ⚠️ La tabla `gestion` tiene cientos de miles de filas y crece a diario: sin límite de
// rango, un caller que olvide mandar desde/hasta (o los mande vacíos) tumba el proceso por
// "heap out of memory" (ya pasó: un componente del front pedía /gestion sin parámetros y
// cargaba la tabla entera). Por eso, si no viene un rango explícito, se acota por defecto
// a los últimos 60 días — nunca se sirve la tabla completa sin filtro.
app.get('/gestion', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSchema();
    res.set('Cache-Control', 'no-store');
    // Fecha efectiva = marca_temporal (hora local Lima). Todas las filas la tienen:
    // las del formulario traen la del sheet; las de plataforma se setean al insertar
    // (antes se hacía COALESCE con creado_en, pero esa expresión no era indexable → Seq
    // Scan). Ahora el filtro por `marca_temporal::date` usa el índice ix_gestion_marca_dia.
    const FECHA = `marca_temporal`;
    let desde = req.query.desde ? String(req.query.desde) : '';
    const hasta = req.query.hasta ? String(req.query.hasta) : '';
    if (!desde && !hasta) {
      const d = new Date(); d.setDate(d.getDate() - 30);
      desde = d.toISOString().slice(0, 10);
    }
    const cond = [], params = [];
    if (desde) { params.push(desde); cond.push(`${FECHA}::date >= $${params.length}`); }
    if (hasta) { params.push(hasta); cond.push(`${FECHA}::date <= $${params.length}`); }
    if (req.query.sede)  { params.push(`%${String(req.query.sede)}%`); cond.push(`sede ILIKE $${params.length}`); }
    // ?sedekeys=lambayeque,ferrenafe → claves normalizadas igual que sedeConfig.normalizar()
    // del frontend (minúsculas, sin tildes/ñ, solo a-z0-9). Evita bajar todas las sedes.
    if (req.query.sedekeys) {
      const keys = String(req.query.sedekeys).split(',').map(s => s.trim().toLowerCase()).filter(Boolean).slice(0, 30);
      if (keys.length) { params.push(keys); cond.push(`regexp_replace(translate(lower(sede), 'áéíóúüñ', 'aeiouun'), '[^a-z0-9]', '', 'g') = ANY($${params.length})`); }
    }
    // ?fem=1 → solo los registros con motivo "Política FEM" (gráfico comparativo de sedes).
    if (req.query.fem) cond.push(`'politica fem' IN (translate(lower(trim(motivo_contacto)), 'í', 'i'), translate(lower(trim(motivo_no_contacto)), 'í', 'i'))`);
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT id, ${FECHA} AS fecha, to_char(${FECHA}, 'DD/MM/YYYY HH24:MI:SS') AS marca,
              dni_cliente, celular_gestionado, sede, asesor, tipo_gestion, resultado,
              motivo_contacto, motivo_no_contacto, fecha_compromiso, valor_venta, producto_interes,
              detalle_contacto, celular_actualizado, detalle_no_desea, detalle_politica_fem, origen
       FROM gestion ${where} ORDER BY ${FECHA} DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /gestion:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /gestion/evolucion?desde=&hasta= — agregado por día+sede (llamadas/cartas, en SQL)
// + lista de (sede, asesor) distintos del rango. Para "Evolución por Rango" de Control
// Gestión Sede: antes ese gráfico pedía TODAS las filas crudas del rango (con "todo el
// año" son cientos de miles) y las contaba en el navegador → heap OOM. Acá se cuenta en
// SQL y se manda un puñado de filas (una por día×sede), sin importar qué tan largo sea
// el rango pedido.
app.get('/evolucion', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSchema();
    const desde = req.query.desde ? String(req.query.desde) : '';
    const hasta = req.query.hasta ? String(req.query.hasta) : '';
    if (!desde || !hasta) return res.status(400).json({ success: false, message: 'Faltan desde/hasta.' });
    const [porDia, asesores] = await Promise.all([
      pgPool.query(
        `SELECT to_char(marca_temporal::date, 'YYYY-MM-DD') AS dia, sede,
                COUNT(*) FILTER (WHERE tipo_gestion ILIKE '%llamada%')::int AS llamadas,
                COUNT(*) FILTER (WHERE tipo_gestion ILIKE '%carta%')::int AS cartas
         FROM gestion
         WHERE marca_temporal::date >= $1 AND marca_temporal::date <= $2
         GROUP BY marca_temporal::date, sede
         ORDER BY marca_temporal::date`, [desde, hasta]),
      pgPool.query(
        `SELECT DISTINCT sede, asesor FROM gestion
         WHERE marca_temporal::date >= $1 AND marca_temporal::date <= $2
           AND asesor IS NOT NULL AND asesor <> ''`, [desde, hasta]),
    ]);
    res.json({
      porDia: porDia.rows.map(r => ({ dia: r.dia, sede: r.sede, llamadas: r.llamadas, cartas: r.cartas })),
      asesores: asesores.rows,
    });
  } catch (e) { console.error('❌ GET /gestion/evolucion:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /gestion/:id — edita una gestión (módulo Gestión Sede, como gestion-call/realzza).
app.put('/gestion/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSchema();
    const b = req.body || {};
    const sets = [], vals = [];
    const editable = ['dni_cliente', 'celular_gestionado', 'sede', 'asesor', 'tipo_gestion', 'resultado', 'motivo_contacto',
      'motivo_no_contacto', 'producto_interes', 'detalle_contacto', 'celular_actualizado', 'detalle_no_desea', 'detalle_politica_fem'];
    for (const c of editable) if (b[c] !== undefined) { vals.push(String(b[c] ?? '').trim() || null); sets.push(`${c} = $${vals.length}`); }
    if (b.fecha_compromiso !== undefined) { vals.push(b.fecha_compromiso || null); sets.push(`fecha_compromiso = $${vals.length}`); }
    if (b.valor_venta !== undefined) { const n = Number(String(b.valor_venta).replace(/[^0-9.]/g, '')); vals.push(n || null); sets.push(`valor_venta = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    vals.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE gestion SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /gestion/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /gestion/:id — elimina una gestión de la BD (no solo visual).
app.delete('/gestion/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSchema();
    const { rowCount } = await pgPool.query('DELETE FROM gestion WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /gestion/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 📞 CALL SEDES / MARKET PLACE → tabla `gestion_call_sedes` (hoja "ferre")
//   Migración + sincronización (sheet→BD, hash dedupe) + registro por plataforma
//   (MARKET PLACE) + edición/eliminación. Mismo patrón que la gestión de sedes.
// ═════════════════════════════════════════════════════════════════════════════
const CCS_ASESOR_SEDES = ['FERREÑAFE', 'MOTUPE', 'CAYALTI', 'OYOTUN', 'CHONGOYAPE', 'LAMBAYEQUE'];
// [columna en BD, columna en el sheet]
const CCS_MAP = [
  ['sede', 'SEDE'], ['market_place', 'MARKET PLACE'], ['dni_cliente', 'DNI CLIENTE'],
  ['celular_gestionado', 'CELULAR GESTIONADO'], ['tipo_cliente', 'TIPO DE CLIENTE'],
  ['estado_gestion', 'ESTADO DE GESTIÓN'], ['medio_primer_contacto', 'MEDIO DE PRIMER CONTACTO'],
  ['resultado_gestion', 'RESULTADO DE GESTIÓN'], ['producto_interes', 'PRODUCTO INTERÉS'],
  ['motivo_interes', 'MOTIVO INTERÉS'], ['motivo_agendamiento', 'MOTIVO AGENDAMIENTO'],
  ['fecha_agendamiento', 'FECHA DE INTERÉS AGENDAMIENTO'], ['hora_agendamiento', 'HORA APROXIMADA INTERÉS AGENDAMIENTO'],
  ['comentario_agendamiento', 'COMENTARIO ADICIONAL AGENDAMIENTO'], ['fecha_derivacion', 'FECHA DE INTERÉS DERIVACIÓN'],
  ['hora_derivacion', 'HORA APROXIMADA INTERÉS DERIVACIÓN'], ['comentario_derivacion', 'COMENTARIO ADICIONAL DERIVACIÓN'],
  ['motivo_no_interes', 'MOTIVO NO INTERÉS'], ['comentario_no_interes', 'COMENTARIO ADICIONAL NO INTERES'],
  ['motivo_no_atendible', 'MOTIVO NO ATENDIBLE'], ['comentario_no_atendible', 'COMENTARIO ADICIONAL NO ATENDIBLE'],
  ['motivos_tercero', 'MOTIVOS TERCERO RELACIONADO'], ['fecha_rellamada', 'FECHA DE RE-LLAMADA'],
  ['hora_rellamada', 'HORA DE RELLAMADA'], ['numero_titular', 'NÚMERO TITULAR ACTUAL'],
  ['motivo_no_contacto', 'MOTIVO NO CONTACTO'], ['motivo_no_cierre', 'MOTIVO DE NO CIERRE'],
  ['comentario_venta_no_concretada', 'COMENTARIO VENTA NO CONCRETADA'], ['fecha_primer_contacto', 'FECHA PRIMER CONTACTO'],
];
let ccsSchemaLista = false;
async function ensureCallSedesSchema() {
  if (!pgPool || ccsSchemaLista) return;
  const cols = CCS_MAP.map(([c]) => `${c} TEXT`).join(',\n      ');
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion_call_sedes (
      id             BIGSERIAL PRIMARY KEY,
      creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
      marca_temporal TIMESTAMP,
      registrado_por TEXT,
      asesor         TEXT,
      ${cols},
      origen         TEXT NOT NULL DEFAULT 'app',
      hash_row       TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_ccs_hash ON gestion_call_sedes (hash_row) WHERE hash_row IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_ccs_marca ON gestion_call_sedes (marca_temporal);
    CREATE INDEX IF NOT EXISTS ix_ccs_marca_dia ON gestion_call_sedes ((marca_temporal::date));
    CREATE INDEX IF NOT EXISTS ix_ccs_sede  ON gestion_call_sedes (sede);
  `);
  ccsSchemaLista = true;
}
function asesorFerre(row, sede) {
  const col = `ASESOR ${txt(sede).toUpperCase()}`;
  if (txt(row[col])) return txt(row[col]);
  for (const s of CCS_ASESOR_SEDES) { const v = txt(row[`ASESOR ${s}`]); if (v) return v; }
  return '';
}
function mapCallSedeSheet(row) {
  // La sede puede venir en 'SEDE' o 'SEDE (1)'; si no, se deriva de la columna de asesor con valor.
  let sede = txt(row['SEDE']) || txt(row['SEDE (1)']);
  if (!sede) { for (const s of CCS_ASESOR_SEDES) { if (txt(row[`ASESOR ${s}`])) { sede = s; break; } } }
  const asesor = asesorFerre(row, sede);
  const raw = txt(row['Marca temporal']);
  const obj = { marca_temporal: parseMarcaSheet(raw), asesor };
  for (const [c, sh] of CCS_MAP) obj[c] = txt(row[sh]) || null;
  obj.sede = sede || null;   // sede resuelta (override del mapeo directo de 'SEDE')
  obj.hash_row = crypto.createHash('sha1')
    .update([raw, obj.dni_cliente || '', asesor, obj.estado_gestion || '', obj.celular_gestionado || ''].join('|')).digest('hex');
  return obj;
}
const CCS_INSERT_COLS = ['marca_temporal', 'asesor', ...CCS_MAP.map(([c]) => c), 'hash_row', 'origen'];

// POST /call-sedes/sync — copia del sheet "ferre" a la BD solo lo NUEVO (ON CONFLICT hash).
app.post('/call-sedes/sync', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCallSedesSchema();
    const resp = await fetch(`${SHEETS_API_URL}/data/ferre`, { headers: { Authorization: `Bearer ${TOKEN_SERVICIO}` }, signal: AbortSignal.timeout(120000) });
    if (!resp.ok) throw new Error(`sheets-api /data/ferre -> ${resp.status}`);
    const data = await resp.json();
    const filas = (Array.isArray(data) ? data : []).map(mapCallSedeSheet).filter(f => f.dni_cliente || f.asesor);
    let insertados = 0;
    const client = await pgPool.connect();
    try {
      // Solo AGREGA lo nuevo del formulario (dedupe por hash). NO borra nada: ni el
      // histórico del sheet ni lo registrado por plataforma (origen 'app').
      const CHUNK = 400;
      for (let i = 0; i < filas.length; i += CHUNK) {
        const chunk = filas.slice(i, i + CHUNK);
        const params = [];
        const tuples = chunk.map((f, idx) => {
          const base = idx * CCS_INSERT_COLS.length;
          CCS_INSERT_COLS.forEach(c => params.push(c === 'origen' ? 'sheet' : f[c]));
          return '(' + CCS_INSERT_COLS.map((_, j) => `$${base + j + 1}`).join(',') + ')';
        });
        const r = await client.query(
          `INSERT INTO gestion_call_sedes (${CCS_INSERT_COLS.join(',')}) VALUES ${tuples.join(',')}
           ON CONFLICT (hash_row) WHERE hash_row IS NOT NULL DO NOTHING`, params);
        insertados += r.rowCount;
      }
    } finally { client.release(); }
    res.json({ success: true, leidas: data.length, validas: filas.length, insertados, duplicados: filas.length - insertados });
  } catch (e) { console.error('❌ POST /call-sedes/sync:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Pizarra de Metas: lo que cada sede anota por día (antes quedaba solo en el navegador) ──
let pizarraSchemaLista = false;
async function ensurePizarraSchema() {
  if (!pgPool || pizarraSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS pizarra_metas (
      sede            TEXT NOT NULL,
      fecha           DATE NOT NULL,
      data            JSONB NOT NULL,
      actualizado_por TEXT,
      actualizado_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (sede, fecha)
    );`);
  pizarraSchemaLista = true;
}
/** { sede, fecha } válidos o null. La sede es su clave: 'ferrenafe', 'lambayeque'… */
const claveDePizarra = (o) => {
  const sede = txt(o?.sede).toLowerCase(), fecha = txt(o?.fecha);
  return /^[a-z0-9]{3,40}$/.test(sede) && /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? { sede, fecha } : null;
};
// GET /pizarra?sede=&fecha= → { data, actualizado_en } (data null = ese día no se llenó).
app.get('/pizarra', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const k = claveDePizarra(req.query);
  if (!k) return res.status(400).json({ success: false, message: 'Faltan sede y fecha.' });
  try {
    await ensurePizarraSchema();
    res.set('Cache-Control', 'no-store');
    const { rows } = await pgPool.query('SELECT data, actualizado_en FROM pizarra_metas WHERE sede = $1 AND fecha = $2', [k.sede, k.fecha]);
    res.json(rows[0] || { data: null, actualizado_en: null });
  } catch (e) { console.error('❌ GET /pizarra:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
// PUT /pizarra { sede, fecha, data } → guarda la pizarra completa de ese día.
app.put('/pizarra', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const k = claveDePizarra(req.body), data = req.body?.data;
  if (!k || !data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ success: false, message: 'Faltan sede, fecha o datos.' });
  try {
    await ensurePizarraSchema();
    await pgPool.query(
      `INSERT INTO pizarra_metas (sede, fecha, data, actualizado_por) VALUES ($1, $2, $3, $4)
       ON CONFLICT (sede, fecha) DO UPDATE SET data = EXCLUDED.data, actualizado_por = EXCLUDED.actualizado_por, actualizado_en = now()`,
      [k.sede, k.fecha, JSON.stringify(data), req.usuario?.usuario || null]);
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /pizarra:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /call-sedes?desde=&hasta=&sede= — lista call-sedes desde la BD (fuente única).
app.get('/call-sedes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCallSedesSchema();
    res.set('Cache-Control', 'no-store');
    // marca_temporal en todas las filas (sheet + app la setean al insertar) → filtro por
    // marca_temporal::date usa el índice ix_ccs_marca_dia (antes COALESCE = Seq Scan).
    const FECHA = `marca_temporal`;
    const cond = [], params = [];
    if (req.query.desde) { params.push(String(req.query.desde)); cond.push(`${FECHA}::date >= $${params.length}`); }
    if (req.query.hasta) { params.push(String(req.query.hasta)); cond.push(`${FECHA}::date <= $${params.length}`); }
    if (req.query.sede)   { params.push(`%${String(req.query.sede)}%`); cond.push(`sede ILIKE $${params.length}`); }
    if (req.query.asesor) { params.push(String(req.query.asesor).trim()); cond.push(`upper(trim(asesor)) = upper(trim($${params.length}))`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT id, to_char(${FECHA}, 'DD/MM/YYYY HH24:MI:SS') AS marca, asesor,
              ${CCS_MAP.map(([c]) => c).join(', ')}, origen
       FROM gestion_call_sedes ${where} ORDER BY ${FECHA} DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /call-sedes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /call-sedes — registro MARKET PLACE desde la plataforma (origen 'app').
app.post('/call-sedes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  if (!txt(b.asesor) || !txt(b.sede) || !txt(b.dni_cliente)) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, sede, dni_cliente).' });
  }
  try {
    await ensureCallSedesSchema();
    const cols = ['registrado_por', 'asesor'], vals = [txt(b.registrado_por) || null, txt(b.asesor)];
    for (const [c] of CCS_MAP) { cols.push(c); vals.push(b[c] !== undefined ? (txt(b[c]) || null) : null); }
    const ph = cols.map((_, i) => `$${i + 1}`).join(',');
    // marca_temporal se setea al insertar (hora Lima) → sale por fecha e indexa igual que el sheet.
    const { rows } = await pgPool.query(
      `INSERT INTO gestion_call_sedes (${cols.join(',')}, marca_temporal) VALUES (${ph}, (now() AT TIME ZONE 'America/Lima')) RETURNING id`, vals);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /call-sedes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /call-sedes/:id — edita; DELETE /call-sedes/:id — elimina (gestion-call-sedes editable).
app.put('/call-sedes/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCallSedesSchema();
    const b = req.body || {};
    const sets = [], vals = [];
    for (const c of ['asesor', ...CCS_MAP.map(([x]) => x)]) if (b[c] !== undefined) { vals.push(txt(b[c]) || null); sets.push(`${c} = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    vals.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE gestion_call_sedes SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Registro no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /call-sedes/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.delete('/call-sedes/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCallSedesSchema();
    const { rowCount } = await pgPool.query('DELETE FROM gestion_call_sedes WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Registro no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /call-sedes/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🕵️ CONTROL SUPERVISOR → tabla `control_supervisor`
// ─────────────────────────────────────────────────────────────────────────────
const CS_COLS = [
  'marca_temporal', 'marca_temporal_raw', 'registrado_por', 'tipo_control', 'asesor', 'tipo_base',
  'dni_cliente', 'celular', 'estado_gestion', 'fecha_publicacion', 'estado_mp',
  'mp_subtipo', 'cliente', 'estado_lead', 'comentario', 'fotos',
];

let csSchemaLista = false;
async function ensureControlSupervisorSchema() {
  if (!pgPool || csSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS control_supervisor (
      id                 BIGSERIAL PRIMARY KEY,
      marca_temporal     TIMESTAMP,
      marca_temporal_raw TEXT,
      registrado_por     TEXT,
      tipo_control       TEXT NOT NULL DEFAULT 'GESTION',
      asesor             TEXT,
      tipo_base          TEXT,
      dni_cliente        TEXT,
      celular            TEXT,
      estado_gestion     TEXT,
      fecha_publicacion  TEXT,
      estado_mp          TEXT,
      mp_subtipo         TEXT,
      cliente            TEXT,
      estado_lead        TEXT,
      comentario         TEXT,
      fotos              TEXT,
      creado_en          TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS tipo_control      TEXT NOT NULL DEFAULT 'GESTION';
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS fecha_publicacion TEXT;
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS estado_mp         TEXT;
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS mp_subtipo        TEXT;
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS cliente           TEXT;
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS estado_lead       TEXT;
    ALTER TABLE control_supervisor ADD COLUMN IF NOT EXISTS fotos             TEXT;
    CREATE INDEX IF NOT EXISTS ix_cs_marca  ON control_supervisor (marca_temporal);
    CREATE INDEX IF NOT EXISTS ix_cs_asesor ON control_supervisor (asesor);
    CREATE INDEX IF NOT EXISTS ix_cs_dni    ON control_supervisor (dni_cliente);
  `);
  csSchemaLista = true;
}

function csRowToJson(row) {
  return {
    id: row.id,
    marca_temporal: row.marca_temporal_raw || '',
    registrado_por: row.registrado_por || '',
    tipo_control: row.tipo_control || 'GESTION',
    asesor: row.asesor || '',
    tipo_base: row.tipo_base || '',
    dni_cliente: row.dni_cliente || '',
    celular: row.celular || '',
    estado_gestion: row.estado_gestion || '',
    fecha_publicacion: row.fecha_publicacion || '',
    estado_mp: row.estado_mp || '',
    mp_subtipo: row.mp_subtipo || '',
    cliente: row.cliente || '',
    estado_lead: row.estado_lead || '',
    comentario: row.comentario || '',
    fotos: parseFotos(row.fotos),
  };
}

// POST /control-supervisor — registra un control del supervisor (gestión o market place).
app.post('/control-supervisor', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  const tipo = (b.tipo_control || 'GESTION').toString().toUpperCase();
  if (tipo === 'MARKET_PLACE') {
    const sub = (b.mp_subtipo || 'MARKET PLACE').toString().toUpperCase();
    if (sub === 'KOMMO PLATAFORMA' || sub === 'MARKET PLACE GESTION') {
      if (!b.asesor || !b.estado_lead) {
        return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, estado del lead).' });
      }
    } else if (!b.asesor || !b.estado_mp) {
      return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, estado de publicación).' });
    }
  } else if (!b.dni_cliente || !b.estado_gestion) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (dni, estado de gestión).' });
  }
  if (b.fotos != null && !(Array.isArray(b.fotos) && b.fotos.every(esFotoNueva))) {
    return res.status(400).json({ success: false, message: 'Una de las fotos no es válida. Vuelve a adjuntarla.' });
  }
  try {
    await ensureControlSupervisorSchema();
    const t = ahoraLima();
    const valorDe = {
      marca_temporal: t.ts, marca_temporal_raw: t.raw,
      registrado_por: b.registrado_por, tipo_control: tipo, asesor: b.asesor, tipo_base: b.tipo_base,
      dni_cliente: b.dni_cliente, celular: b.celular, estado_gestion: b.estado_gestion,
      fecha_publicacion: b.fecha_publicacion, estado_mp: b.estado_mp,
      mp_subtipo: b.mp_subtipo, cliente: b.cliente, estado_lead: b.estado_lead,
      comentario: b.comentario,
      fotos: null,   // se guardan después con su RUTA en Storage (necesitamos el id)
    };
    const params = CS_COLS.map(c => { const v = valorDe[c]; return v === undefined || v === '' ? null : v; });
    const ph = CS_COLS.map((_, i) => `$${i + 1}`).join(',');
    const { rows } = await pgPool.query(
      `INSERT INTO control_supervisor (${CS_COLS.join(',')}) VALUES (${ph}) RETURNING id`, params);
    const id = rows[0].id;
    // Fotos → Supabase Storage (rutas). Sin Storage configurado, cae al base64 (fallback).
    if (Array.isArray(b.fotos) && b.fotos.length) {
      const paths = await subirFotos(b.fotos, id);
      await pgPool.query('UPDATE control_supervisor SET fotos = $2 WHERE id = $1', [id, JSON.stringify(paths)]);
    }
    res.json({ success: true, id, marca_temporal: valorDe.marca_temporal_raw });
  } catch (e) {
    console.error('❌ POST /control-supervisor:', e);
    res.status(500).json({ success: false, message: 'No se pudo guardar el control.' });
  }
});

// GET /control-supervisor?desde=&hasta= — controles del supervisor por rango de fechas.
// ⚠️ Sin filtro, firma la URL de las fotos de TODO el histórico (una llamada a Supabase
// Storage por foto) — de ahí la demora de ~18s medida sin desde/hasta. Se acota por
// defecto a los últimos 90 días.
app.get('/control-supervisor', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureControlSupervisorSchema();
    let desde = req.query.desde ? String(req.query.desde) : '';
    const hasta = req.query.hasta ? String(req.query.hasta) : '';
    if (!desde && !hasta) {
      const d = new Date(); d.setDate(d.getDate() - 90);
      desde = d.toISOString().slice(0, 10);
    }
    const cond = []; const params = [];
    if (desde) { params.push(`${desde} 00:00:00`); cond.push(`marca_temporal >= $${params.length}`); }
    if (hasta) { params.push(`${hasta} 23:59:59`); cond.push(`marca_temporal <= $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT * FROM control_supervisor ${where} ORDER BY marca_temporal DESC NULLS LAST`, params);
    // Las fotos vienen como rutas del bucket → se firman (URL temporal) para el navegador.
    const out = await Promise.all(rows.map(async row => {
      const j = csRowToJson(row);
      if (j.fotos.length) j.fotos = await firmarFotos(j.fotos);
      return j;
    }));
    res.json(out);
  } catch (e) {
    console.error('❌ GET /control-supervisor:', e);
    res.status(500).json({ success: false, message: 'No se pudieron obtener los controles.' });
  }
});

// Mapa clave → columna BD (para editar; no toca marca_temporal/id).
const CS_SHEET_TO_COL = {
  registrado_por: 'registrado_por', tipo_control: 'tipo_control', asesor: 'asesor', tipo_base: 'tipo_base',
  dni_cliente: 'dni_cliente', celular: 'celular', estado_gestion: 'estado_gestion',
  fecha_publicacion: 'fecha_publicacion', estado_mp: 'estado_mp',
  mp_subtipo: 'mp_subtipo', cliente: 'cliente', estado_lead: 'estado_lead', comentario: 'comentario',
};

// PUT /control-supervisor/:id — edita un control.
app.put('/control-supervisor/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureControlSupervisorSchema();
    const { sets, params } = construirUpdate(req.body, CS_SHEET_TO_COL, CS_COLS);
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    params.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE control_supervisor SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Control no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /control-supervisor/:id', e); res.status(500).json({ success: false, message: 'No se pudo actualizar.' }); }
});

// DELETE /control-supervisor/:id — elimina un control.
app.delete('/control-supervisor/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureControlSupervisorSchema();
    const { rowCount } = await pgPool.query('DELETE FROM control_supervisor WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Control no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /control-supervisor/:id', e); res.status(500).json({ success: false, message: 'No se pudo eliminar.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🧲 GESTIÓN KOMMO → tabla `gestion_kommo` (UNA sola tabla para Leoncito + Realzza)
// Reemplaza el Google Form KOMMO: el registro va directo a BD. `canal` distingue
// LEONCITO vs REALZZA; los campos comunes se unifican y cada canal tiene los suyos.
// GET soporta ?shape=sheet para devolver con los nombres de columna del sheet
// (DNI CLIENTE / DNI CLIENTE REALZZA, MARKET PLACE L/R, …) y no romper a los
// consumidores actuales (Maduración, Control Supervisor, Mi Panel) en la transición.
// ─────────────────────────────────────────────────────────────────────────────
const GK_COLS = [
  'marca_temporal', 'marca_temporal_raw', 'registrado_por', 'canal',
  'tienda', 'fecha_lead_asignado', 'nombre_cliente', 'asesor', 'sede',
  'dni_cliente', 'celular_gestionado', 'tipo_cliente', 'estado_gestion', 'resultado_gestion', 'market_place',
  'mk_presupuesto',   // MK - Presupuesto (SI | NO)
  // Leoncito
  'producto_interes', 'motivo_interes', 'motivo_agendamiento',
  'fecha_interes_agend', 'hora_interes_agend', 'comentario_agend',
  'fecha_interes_deriv', 'hora_interes_deriv', 'comentario_deriv',
  'motivo_no_interes', 'comentario_adicional', 'motivo_no_atendible', 'comentario_na', 'motivo_no_contacto',
  // Realzza
  'motivo_no_cierre', 'comentario_venta_no_concretada',
  // Origen del registro: 'sheet' (migrado del Google Form) | 'dashboard' (nuevo)
  'origen',
];
let gkSchemaLista = false;
async function ensureGestionKommoSchema() {
  if (!pgPool || gkSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion_kommo (
      id                 BIGSERIAL PRIMARY KEY,
      creado_en          TIMESTAMPTZ NOT NULL DEFAULT now(),
      marca_temporal     TIMESTAMP,
      marca_temporal_raw TEXT,
      registrado_por     TEXT,
      canal              TEXT NOT NULL,
      tienda TEXT, fecha_lead_asignado TEXT, nombre_cliente TEXT, asesor TEXT, sede TEXT,
      dni_cliente TEXT, celular_gestionado TEXT, tipo_cliente TEXT, estado_gestion TEXT,
      resultado_gestion TEXT, market_place TEXT,
      producto_interes TEXT, motivo_interes TEXT, motivo_agendamiento TEXT,
      fecha_interes_agend TEXT, hora_interes_agend TEXT, comentario_agend TEXT,
      fecha_interes_deriv TEXT, hora_interes_deriv TEXT, comentario_deriv TEXT,
      motivo_no_interes TEXT, comentario_adicional TEXT, motivo_no_atendible TEXT,
      comentario_na TEXT, motivo_no_contacto TEXT,
      motivo_no_cierre TEXT, comentario_venta_no_concretada TEXT,
      origen TEXT NOT NULL DEFAULT 'dashboard'
    );
    ALTER TABLE gestion_kommo ADD COLUMN IF NOT EXISTS origen TEXT NOT NULL DEFAULT 'dashboard';
    ALTER TABLE gestion_kommo ADD COLUMN IF NOT EXISTS mk_presupuesto TEXT;
    CREATE INDEX IF NOT EXISTS ix_gk_marca  ON gestion_kommo (marca_temporal);
    CREATE INDEX IF NOT EXISTS ix_gk_origen ON gestion_kommo (origen);
    CREATE INDEX IF NOT EXISTS ix_gk_canal  ON gestion_kommo (canal);
    CREATE INDEX IF NOT EXISTS ix_gk_dni    ON gestion_kommo (dni_cliente);
    CREATE INDEX IF NOT EXISTS ix_gk_asesor ON gestion_kommo (asesor);
  `);
  gkSchemaLista = true;
}

// Mapa clave → columna (para editar). Las claves = mismos nombres snake de GK_COLS.
const GK_SHEET_TO_COL = {};
GK_COLS.forEach(c => { GK_SHEET_TO_COL[c] = c; });

// Fila BD → shape del SHEET KOMMO (para compatibilidad con los consumidores actuales).
function gkRowToSheet(r) {
  const esR = (r.canal || '').toString().toUpperCase() === 'REALZZA';
  return {
    'Marca temporal': r.marca_temporal_raw || '',
    'TIENDA': r.tienda || '',
    'FECHA DE LEAD ASIGNADO': r.fecha_lead_asignado || '',
    'NOMBRE CLIENTE': r.nombre_cliente || '',
    'ASESOR CONTACT': esR ? '' : (r.asesor || ''),
    'SEDE': r.sede || '',
    'DNI CLIENTE': esR ? '' : (r.dni_cliente || ''),
    'CELULAR GESTIONADO': esR ? '' : (r.celular_gestionado || ''),
    'TIPO DE CLIENTE': r.tipo_cliente || '',
    'ESTADO DE GESTIÓN': esR ? '' : (r.estado_gestion || ''),
    'RESULTADO DE GESTIÓN': r.resultado_gestion || '',
    'PRODUCTO INTERÉS': r.producto_interes || '',
    'MOTIVO INTERÉS': r.motivo_interes || '',
    'MOTIVO AGENDAMIENTO': r.motivo_agendamiento || '',
    'FECHA DE INTERÉS AGENDAMIENTO': r.fecha_interes_agend || '',
    'HORA APROXIMADA INTERÉS AGENDAMIENTO': r.hora_interes_agend || '',
    'COMENTARIO ADICIONAL AGENDAMIENTO': r.comentario_agend || '',
    'FECHA DE INTERÉS DERIVACIÓN': r.fecha_interes_deriv || '',
    'HORA APROXIMADA INTERÉS DERIVACIÓN': r.hora_interes_deriv || '',
    'COMENTARIO ADICIONAL DERIVACIÓN': r.comentario_deriv || '',
    'MOTIVO NO INTERÉS': r.motivo_no_interes || '',
    'COMENTARIO ADICIONAL': r.comentario_adicional || '',
    'MOTIVO NO ATENDIBLE': r.motivo_no_atendible || '',
    'COMENTARIO ADICIONAL NA': r.comentario_na || '',
    'MOTIVO NO CONTACTO': r.motivo_no_contacto || '',
    'ASESOR REALZZA': esR ? (r.asesor || '') : '',
    'DNI CLIENTE REALZZA': esR ? (r.dni_cliente || '') : '',
    'CELULAR GESTIONADO REALZZA': esR ? (r.celular_gestionado || '') : '',
    'ESTADO DE GESTIÓN REALZZA': esR ? (r.estado_gestion || '') : '',
    'MARKET PLACE L': esR ? '' : (r.market_place || ''),
    'MARKET PLACE R': esR ? (r.market_place || '') : '',
    'MK - PRESUPUESTO': r.mk_presupuesto || '',
    'MOTIVO DE NO CIERRE': r.motivo_no_cierre || '',
    'COMENTARIO VENTA NO CONCRETADA': r.comentario_venta_no_concretada || '',
    id: r.id,
  };
}

// POST /gestion-kommo — registra una gestión KOMMO (Leoncito o Realzza).
app.post('/gestion-kommo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  const canal = (b.canal || '').toString().toUpperCase();
  if (canal !== 'LEONCITO' && canal !== 'REALZZA') {
    return res.status(400).json({ success: false, message: 'canal debe ser LEONCITO o REALZZA.' });
  }
  // DNI o celular: basta con uno (en Kommo / Market Place el cliente muchas veces no da DNI).
  if (!b.asesor || (!b.dni_cliente && !b.celular_gestionado) || !b.estado_gestion) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, DNI o celular, estado_gestion).' });
  }
  try {
    await ensureGestionKommoSchema();
    const t = ahoraLima();
    const valorDe = { ...b, canal, origen: b.origen || 'dashboard', marca_temporal: t.ts, marca_temporal_raw: t.raw };
    const params = GK_COLS.map(c => { const v = valorDe[c]; return v === undefined || v === '' ? null : v; });
    const ph = GK_COLS.map((_, i) => `$${i + 1}`).join(',');
    const { rows } = await pgPool.query(
      `INSERT INTO gestion_kommo (${GK_COLS.join(',')}) VALUES (${ph}) RETURNING id`, params);
    res.json({ success: true, id: rows[0].id, marca_temporal: t.raw });
  } catch (e) {
    console.error('❌ POST /gestion-kommo:', e);
    res.status(500).json({ success: false, message: 'No se pudo guardar la gestión KOMMO.' });
  }
});

// GET /gestion-kommo?canal=&desde=&hasta=&asesor=&shape=sheet
// ⚠️ Sin ningún filtro (ni siquiera lead-mes/año), esta tabla ya pesa >14MB y crece a
// diario: se acota por defecto a los últimos 90 días para evitar el mismo riesgo de heap
// OOM que /gestion-call y /gestion-realzza (getSheetKOMMO() la llama sin filtro alguno).
// ?ctrlDesde=&ctrlHasta= (Control Supervisor): solo las gestiones de los DNI que el supervisor
// controló en ese rango (todo su historial, para hallar la última gestión anterior al control).
// Antes se bajaban 90 días completos de Realzza + KOMMO (~43 MB).
function condDeControles(q, params, cond) {
  const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (!ok(q.ctrlDesde) || !ok(q.ctrlHasta)) return false;
  params.push(`${q.ctrlDesde} 00:00:00`); const a = params.length;
  params.push(`${q.ctrlHasta} 23:59:59`); const b = params.length;
  // Con y sin el cero inicial: hay controles guardados con el DNI en 7 dígitos (01234567 → 1234567).
  cond.push(`regexp_replace(dni_cliente, '\\D', '', 'g') IN (
    SELECT unnest(ARRAY[d, ltrim(d, '0'), lpad(ltrim(d, '0'), GREATEST(8, length(ltrim(d, '0'))), '0')])
    FROM (SELECT DISTINCT regexp_replace(dni_cliente, '\\D', '', 'g') AS d FROM control_supervisor
      WHERE marca_temporal >= $${a} AND marca_temporal <= $${b}) c WHERE ltrim(d, '0') <> '')`);
  return true;
}

app.get('/gestion-kommo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionKommoSchema();
    let desde = req.query.desde ? String(req.query.desde) : '';
    let hasta = req.query.hasta ? String(req.query.hasta) : '';
    const deControles = !!(req.query.ctrlDesde && req.query.ctrlHasta);
    if (!deControles && !desde && !hasta && !req.query.canal && !req.query.asesor && !req.query.sede && !(req.query.leadMes && req.query.leadAnio)) {
      const d = new Date(); d.setDate(d.getDate() - 90);
      desde = d.toISOString().slice(0, 10);
    }
    const cond = []; const params = [];
    if (req.query.canal)  { params.push(String(req.query.canal).toUpperCase()); cond.push(`UPPER(canal) = $${params.length}`); }
    // Sede dentro del canal Realzza: 'REALZZA PIURA'/'REALZZA LIMA' exactas, o 'REALZZA'
    // (Chiclayo/histórico) con ?sede=REALZZA que EXCLUYE las otras tiendas explícitas.
    if (req.query.sede) {
      const sedeQ = String(req.query.sede).trim().toUpperCase();
      if (sedeQ === 'REALZZA') {
        cond.push(`(sede IS NULL OR UPPER(sede) NOT IN ('REALZZA PIURA','REALZZA LIMA'))`);
      } else {
        params.push(sedeQ); cond.push(`UPPER(sede) = $${params.length}`);
      }
    }
    if (desde)  { params.push(`${desde} 00:00:00`); cond.push(`marca_temporal >= $${params.length}`); }
    if (hasta)  { params.push(`${hasta} 23:59:59`); cond.push(`marca_temporal <= $${params.length}`); }
    if (req.query.asesor) { params.push(String(req.query.asesor).trim()); cond.push(`asesor ILIKE $${params.length}`); }
    // Filtro por FECHA DE LEAD ASIGNADO (texto d/m/aaaa) por mes+año — para Embudos.
    if (req.query.leadMes && req.query.leadAnio) {
      params.push(parseInt(req.query.leadMes, 10)); const pm = params.length;
      params.push(parseInt(req.query.leadAnio, 10)); const pa = params.length;
      cond.push(`(fecha_lead_asignado ~ '^\\d{1,2}/\\d{1,2}/\\d{4}' AND split_part(fecha_lead_asignado,'/',2)::int = $${pm} AND split_part(fecha_lead_asignado,'/',3)::int = $${pa})`);
    }
    if (deControles) condDeControles(req.query, params, cond);
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT * FROM gestion_kommo ${where} ORDER BY marca_temporal DESC NULLS LAST`, params);
    const mapFn = req.query.shape === 'sheet'
      ? gkRowToSheet
      : (r) => ({ ...r, marca_temporal: r.marca_temporal_raw || '' });
    // Streaming por lotes: no materializa el array completo ni el string gigante
    // (evita OOM con miles de filas). compression() lo gzipa al vuelo.
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.write('[');
    let first = true; let buf = [];
    const filas = res.locals.filtrar ? res.locals.filtrar(rows, mapFn) : null;   // solo lo que puede ver
    const total = filas ? filas.length : rows.length;
    for (let i = 0; i < total; i++) {
      buf.push(JSON.stringify(filas ? filas[i] : mapFn(rows[i])));
      if (buf.length >= 500) { res.write((first ? '' : ',') + buf.join(',')); first = false; buf = []; }
    }
    if (buf.length) res.write((first ? '' : ',') + buf.join(','));
    res.write(']');
    res.end();
  } catch (e) {
    console.error('❌ GET /gestion-kommo:', e);
    res.status(500).json({ success: false, message: 'No se pudieron obtener las gestiones KOMMO.' });
  }
});

// POST /gestion-kommo/lead-match — cruce por DNI en SQL para la Maduración de Leads.
// Body: { canal: 'LEONCITO'|'REALZZA', soloMP?: bool, dnis: [...] }.
// Devuelve { <dni>: ym } con ym = anio*12+(mes-1) de la FECHA DE LEAD ASIGNADO más
// ANTIGUA por DNI. Evita descargar todo el KOMMO al navegador (se agrega en la BD).
app.post('/gestion-kommo/lead-match', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionKommoSchema();
    const b = req.body || {};
    const canal = (b.canal || '').toString().toUpperCase();
    if (canal !== 'LEONCITO' && canal !== 'REALZZA') {
      return res.status(400).json({ success: false, message: 'canal debe ser LEONCITO o REALZZA.' });
    }
    const dnis = Array.isArray(b.dnis) ? [...new Set(b.dnis.map(d => String(d).replace(/\D/g, '')).filter(Boolean))] : [];
    if (!dnis.length) return res.json({});
    const cond = [`canal = $1`, `fecha_lead_asignado ~ '^\\d{1,2}/\\d{1,2}/\\d{4}'`];
    const params = [canal];
    if (b.soloMP) cond.push(`UPPER(TRIM(market_place)) IN ('SI','SÍ')`);
    // Realzza (Chiclayo/Piura/Lima): aquí SÍ hay columna `sede` propia (viene del
    // formulario de Registro Kommo), a diferencia del Excel masivo que solo trae el
    // Embudo de ventas — se filtra directo por sede, sin necesidad de parsear nombres.
    if (canal === 'REALZZA') {
      const tienda = (b.tienda || '').toString().trim().toUpperCase();
      if (tienda === 'REALZZA PIURA') cond.push(`UPPER(sede) LIKE '%PIURA%'`);
      else if (tienda === 'REALZZA LIMA') cond.push(`UPPER(sede) LIKE '%LIMA%'`);
      else if (tienda === 'REALZZA') cond.push(`UPPER(sede) NOT LIKE '%PIURA%' AND UPPER(sede) NOT LIKE '%LIMA%'`);
    }
    params.push(dnis);
    const sql = `
      SELECT regexp_replace(dni_cliente, '\\D', '', 'g') AS dni,
             MIN(split_part(fecha_lead_asignado,'/',3)::int * 12 + (split_part(fecha_lead_asignado,'/',2)::int - 1)) AS ym
      FROM gestion_kommo
      WHERE ${cond.join(' AND ')}
        AND regexp_replace(dni_cliente, '\\D', '', 'g') = ANY($${params.length})
      GROUP BY 1`;
    const { rows } = await pgPool.query(sql, params);
    const out = {};
    for (const r of rows) out[r.dni] = r.ym;
    res.json(out);
  } catch (e) {
    console.error('❌ POST /gestion-kommo/lead-match:', e);
    res.status(500).json({ success: false, message: 'No se pudo cruzar los leads.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 📋 PLANTILLA DE CIERRE DIARIO — Realzza (Chiclayo/Piura/Lima)
// Lo que la jefatura envía a las 8:00 p.m. Una fila por (fecha, tienda), upsert.
// GET /cierre-diario/sugerido calcula los valores desde la BD para pre-llenar.
// ─────────────────────────────────────────────────────────────────────────────
const CD_CAMPOS = ['mkp_presupuesto', 'mkp_organico', 'kommos_dia', 'interesados_dia', 'clientes_hot',
  'ventas_dia', 'monto_dia', 'unidades_mes', 'monto_mes', 'ticket_prom_mes'];
let cdSchemaLista = false;
async function ensureCierreDiarioSchema() {
  if (!pgPool || cdSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cierre_diario_realzza (
      id BIGSERIAL PRIMARY KEY,
      fecha DATE NOT NULL,
      tienda TEXT NOT NULL,
      mkp_presupuesto INTEGER, mkp_organico INTEGER, kommos_dia INTEGER, interesados_dia INTEGER,
      clientes_hot INTEGER, ventas_dia INTEGER, monto_dia NUMERIC(14,2), unidades_mes INTEGER,
      monto_mes NUMERIC(14,2), ticket_prom_mes NUMERIC(14,2),
      clientes_hot_detalle TEXT, observaciones TEXT,
      sugerido JSONB,
      registrado_por TEXT, creado_en TIMESTAMPTZ NOT NULL DEFAULT now(), actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (fecha, tienda)
    );
  `);
  cdSchemaLista = true;
}
function cdTienda(t) {
  const x = String(t || '').trim().toUpperCase();
  return x === 'REALZZA PIURA' || x === 'REALZZA LIMA' ? x : 'REALZZA';
}
// Condición SQL por tienda sobre gestion_kommo.sede y ventas_realzza.sede.
function cdCondKommo(t) {
  if (t === 'REALZZA PIURA') return `UPPER(COALESCE(sede,'')) LIKE '%PIURA%'`;
  if (t === 'REALZZA LIMA') return `UPPER(COALESCE(sede,'')) LIKE '%LIMA%'`;
  return `UPPER(COALESCE(sede,'')) NOT LIKE '%PIURA%' AND UPPER(COALESCE(sede,'')) NOT LIKE '%LIMA%'`;
}
function cdCondVentas(t) {
  if (t === 'REALZZA PIURA') return `UPPER(COALESCE(sede,'')) LIKE '%PIURA%'`;
  if (t === 'REALZZA LIMA') return `UPPER(COALESCE(sede,'')) LIKE '%LIMA%'`;
  return `(UPPER(COALESCE(sede,'')) LIKE '%REALZZA STORE%' OR UPPER(COALESCE(sede,'')) LIKE '%CHICLAYO%')`;
}
const CD_VENTA_VALIDA = `UPPER(COALESCE(estado_venta,'')) NOT LIKE '%NOTA DE%' AND UPPER(COALESCE(estado_venta,'')) NOT LIKE '%INCAUTAC%'
  AND UPPER(COALESCE(estado_venta,'')) NOT LIKE '%ANULAD%' AND COALESCE(monto_consolidado,0) > 0`;

async function cdSugerido(fecha, tienda) {
  const k = await pgPool.query(`
    SELECT
      COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(market_place,''))) IN ('SI','SÍ') AND UPPER(TRIM(COALESCE(mk_presupuesto,''))) IN ('SI','SÍ'))::int AS mkp_presupuesto,
      COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(market_place,''))) IN ('SI','SÍ') AND UPPER(TRIM(COALESCE(mk_presupuesto,''))) NOT IN ('SI','SÍ'))::int AS mkp_organico,
      COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(market_place,''))) NOT IN ('SI','SÍ'))::int AS kommos_dia,
      COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(resultado_gestion,''))) = 'INTERESADO')::int AS interesados_dia
    FROM gestion_kommo
    WHERE UPPER(canal) = 'REALZZA' AND marca_temporal >= $1::date AND marca_temporal < ($1::date + 1) AND ${cdCondKommo(tienda)}`, [fecha]);
  const v = await pgPool.query(`
    SELECT
      COUNT(*) FILTER (WHERE fecha_cv = $1::date)::int AS ventas_dia,
      COALESCE(SUM(monto_consolidado) FILTER (WHERE fecha_cv = $1::date),0)::float AS monto_dia,
      COUNT(*)::int AS unidades_mes,
      COALESCE(SUM(monto_consolidado),0)::float AS monto_mes
    FROM ventas_realzza
    WHERE fecha_cv >= date_trunc('month', $1::date) AND fecha_cv <= $1::date AND ${CD_VENTA_VALIDA} AND ${cdCondVentas(tienda)}`, [fecha]);
  const r = { ...k.rows[0], ...v.rows[0] };
  r.ticket_prom_mes = r.unidades_mes ? Math.round((r.monto_mes / r.unidades_mes) * 100) / 100 : 0;
  r.clientes_hot = null;
  return r;
}

// GET /cierre-diario/sugerido?fecha=aaaa-mm-dd&tienda=
app.get('/cierre-diario/sugerido', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const fecha = String(req.query.fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ success: false, message: 'fecha (aaaa-mm-dd) es obligatoria.' });
    await ensureGestionKommoSchema();
    res.json(await cdSugerido(fecha, cdTienda(req.query.tienda)));
  } catch (e) { console.error('❌ GET /cierre-diario/sugerido', e); res.status(500).json({ success: false, message: 'No se pudo calcular el cierre sugerido.' }); }
});

// GET /cierre-diario?desde=&hasta=&tienda=  → cierres guardados (historial)
app.get('/cierre-diario', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCierreDiarioSchema();
    const cond = []; const params = [];
    if (req.query.desde) { params.push(String(req.query.desde).slice(0, 10)); cond.push(`fecha >= $${params.length}`); }
    if (req.query.hasta) { params.push(String(req.query.hasta).slice(0, 10)); cond.push(`fecha <= $${params.length}`); }
    if (req.query.tienda) { params.push(cdTienda(req.query.tienda)); cond.push(`tienda = $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(`
      SELECT id, to_char(fecha,'YYYY-MM-DD') AS fecha, tienda, ${CD_CAMPOS.join(', ')}, clientes_hot_detalle, observaciones,
             sugerido, registrado_por, creado_en, actualizado_en
      FROM cierre_diario_realzza ${where} ORDER BY fecha DESC, tienda`, params);
    rows.forEach(r => ['monto_dia', 'monto_mes', 'ticket_prom_mes'].forEach(c => { if (r[c] != null) r[c] = Number(r[c]); }));
    res.json(rows);
  } catch (e) { console.error('❌ GET /cierre-diario', e); res.status(500).json({ success: false, message: 'No se pudieron obtener los cierres.' }); }
});

// POST /cierre-diario — guarda (o reemplaza) el cierre del día de una tienda.
app.post('/cierre-diario', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCierreDiarioSchema();
    const b = req.body || {};
    const fecha = String(b.fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ success: false, message: 'fecha (aaaa-mm-dd) es obligatoria.' });
    const tienda = cdTienda(b.tienda);
    const num = (v) => v === '' || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v);
    // Los datos del SISTEMA se recalculan aquí (no se pueden editar desde fuera); solo
    // clientes_hot, el cierre del día, el avance del mes y los textos vienen de la jefatura.
    await ensureGestionKommoSchema();
    const sis = await cdSugerido(fecha, tienda);
    // Editables por la jefatura: clientes HOT y el cierre del día (ventas y S/).
    // (2026-12-12) también el avance del mes (unidades y S/); el ticket se recalcula con lo editado.
    const EDITABLES = ['clientes_hot', 'ventas_dia', 'monto_dia', 'unidades_mes', 'monto_mes'];
    const ed = {};
    CD_CAMPOS.forEach(c => { ed[c] = EDITABLES.includes(c) ? num(b[c]) : num(sis[c]); });
    if (ed.unidades_mes == null) ed.unidades_mes = num(sis.unidades_mes);
    if (ed.monto_mes == null) ed.monto_mes = num(sis.monto_mes);
    ed.ticket_prom_mes = ed.unidades_mes ? Math.round(((ed.monto_mes || 0) / ed.unidades_mes) * 100) / 100 : 0;
    const vals = CD_CAMPOS.map(c => ed[c]);
    b.sugerido = sis;
    const quien = (req.usuario && (req.usuario.nombre || req.usuario.usuario)) || b.registrado_por || null;
    const cols = ['fecha', 'tienda', ...CD_CAMPOS, 'clientes_hot_detalle', 'observaciones', 'sugerido', 'registrado_por'];
    const params = [fecha, tienda, ...vals, b.clientes_hot_detalle || null, b.observaciones || null,
      b.sugerido ? JSON.stringify(b.sugerido) : null, quien];
    const ph = cols.map((_, i) => `$${i + 1}`).join(',');
    const upd = cols.slice(2).map(c => `${c} = EXCLUDED.${c}`).join(', ');
    const { rows } = await pgPool.query(`
      INSERT INTO cierre_diario_realzza (${cols.join(',')}) VALUES (${ph})
      ON CONFLICT (fecha, tienda) DO UPDATE SET ${upd}, actualizado_en = now()
      RETURNING id`, params);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /cierre-diario', e); res.status(500).json({ success: false, message: 'No se pudo guardar el cierre.' }); }
});

// POST /cronograma/marcas — los checks del cronograma diario de reportes de la jefatura
// (antes solo quedaban en el navegador). Body: { fecha, marcas: [{ corte, item, hecho }] }.
// Quién marca sale de la sesión (JWT), nunca del body. Lo lee Pulso comercial.
app.post('/cronograma/marcas', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const u = req.usuario || {};
  const usuario = String(u.usuario || '').trim();
  const fecha = String(req.body?.fecha || '').slice(0, 10);
  const marcas = Array.isArray(req.body?.marcas) ? req.body.marcas.slice(0, 60) : [];
  if (!usuario || !/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !marcas.length) return res.status(400).json({ success: false, message: 'Solicitud inválida.' });
  // Solo el día en curso: una pantalla abierta desde ayer no debe cambiar los reportes de ayer.
  if (fecha !== ahoraLima().ts.slice(0, 10)) return res.status(409).json({ success: false, message: 'Ese día ya cerró. Actualiza la página.' });
  try {
    for (const m of marcas) {
      const corte = String(m.corte || '').slice(0, 20);
      const item = parseInt(m.item, 10);
      if (!corte || !(item >= 0 && item < 20)) continue;
      await pgPool.query(
        `INSERT INTO cronograma_realzza_marcas (fecha, usuario, nombre, sede, corte, item, hecho, marcado_en)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (fecha, usuario, corte, item) DO UPDATE
           SET hecho = EXCLUDED.hecho,
               marcado_en = CASE WHEN cronograma_realzza_marcas.hecho = EXCLUDED.hecho THEN cronograma_realzza_marcas.marcado_en ELSE now() END`,
        [fecha, usuario, u.nombre || null, u.sede || null, corte, item, m.hecho !== false]);
    }
    res.json({ success: true });
  } catch (e) {
    if (e.code === '42P01') return res.json({ success: true, guardado: false });   // tabla aún no creada
    console.error('❌ POST /cronograma/marcas:', e.message); res.status(500).json({ success: false, message: 'No se pudo guardar.' });
  }
});

// GET /cronograma/marcas?fecha=YYYY-MM-DD — las marcas PROPIAS del día (usuario del JWT, nunca
// de la query) para que los checks se vean en cualquier equipo/celular, no solo en el
// navegador donde se marcaron.
app.get('/cronograma/marcas', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const usuario = String(req.usuario?.usuario || '').trim();
  const fecha = String(req.query.fecha || '').slice(0, 10);
  if (!usuario || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ success: false, message: 'Solicitud inválida.' });
  try {
    const { rows } = await pgPool.query(
      `SELECT corte, item, hecho FROM cronograma_realzza_marcas WHERE fecha = $1 AND usuario = $2`, [fecha, usuario]);
    res.json(rows);
  } catch (e) {
    if (e.code === '42P01') return res.json([]);
    console.error('❌ GET /cronograma/marcas:', e.message); res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

// GET /gestion-kommo/embudo-mp?desde=&hasta=&tienda=
// Embudo de MARKET PLACE Realzza: cada registro KOMMO con MARKET PLACE = SI en el rango
// (por día de registro) + su presupuesto (MK - PRESUPUESTO), resultado y — si el cliente
// compró — la PRIMERA venta MARKET PLACE en ventas_realzza por DNI.
// (2026-12-14) Venta = MISMA definición que Embudos de Gestión: tipo_base MARKET PLACE /
// MARKET PLACE PRESUPUESTO, sin NOTA DE CRÉDITO y monto > 0 (los cascos de regalo van en 0).
// Solo ventas cuya fecha cae en el rango; se acepta la venta hasta 3 días ANTES del registro
// (registro tardío del asesor).
const MP_DIAS_REGISTRO_TARDIO = 3;
app.get('/gestion-kommo/embudo-mp', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionKommoSchema();
    const desde = String(req.query.desde || '').slice(0, 10);
    const hasta = String(req.query.hasta || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
      return res.status(400).json({ success: false, message: 'desde y hasta (aaaa-mm-dd) son obligatorios.' });
    }
    const params = [`${desde} 00:00:00`, `${hasta} 23:59:59`];
    const cond = [`UPPER(g.canal) = 'REALZZA'`, `UPPER(TRIM(g.market_place)) IN ('SI','SÍ')`,
      `g.marca_temporal >= $1`, `g.marca_temporal <= $2`];
    const tienda = String(req.query.tienda || '').trim().toUpperCase();
    if (tienda === 'REALZZA PIURA') cond.push(`UPPER(COALESCE(g.sede,'')) LIKE '%PIURA%'`);
    else if (tienda === 'REALZZA LIMA') cond.push(`UPPER(COALESCE(g.sede,'')) LIKE '%LIMA%'`);
    else if (tienda === 'REALZZA') cond.push(`UPPER(COALESCE(g.sede,'')) NOT LIKE '%PIURA%' AND UPPER(COALESCE(g.sede,'')) NOT LIKE '%LIMA%'`);
    const sql = `
      WITH g AS (
        SELECT g.*, regexp_replace(COALESCE(g.dni_cliente,''), '\\D', '', 'g') AS dni_n
        FROM gestion_kommo g WHERE ${cond.join(' AND ')}
      ), v AS (
        SELECT regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') AS dni_n,
               codigo_cv, fecha_cv, monto_consolidado, productos, sede, vendedor, tipo_base
        FROM ventas_realzza
        WHERE fecha_cv >= $1::date AND fecha_cv <= $2::date   -- solo ventas DEL periodo (igual que Embudos)
          AND UPPER(COALESCE(tipo_base,'')) LIKE 'MARKET PLACE%'
          AND UPPER(COALESCE(estado_venta,'')) NOT LIKE '%NOTA DE%'
          AND COALESCE(monto_consolidado,0) > 0
          AND regexp_replace(COALESCE(doc_identidad,''), '\\D', '', 'g') IN (SELECT dni_n FROM g WHERE dni_n <> '')
      )
      , x AS (
        SELECT g.*, vv.codigo_cv, vv.fecha_cv, vv.monto_consolidado, vv.productos, vv.sede AS v_sede, vv.vendedor AS v_vendedor, vv.tipo_base AS v_tipo_base,
               -- Una venta se atribuye a UN solo registro: el INTERESADO más cercano antes de la
               -- venta (si ninguno fue interesado, el último registro). Así no se duplica cuando el
               -- mismo cliente tiene varios registros (otro asesor, otro día, reingreso).
               ROW_NUMBER() OVER (PARTITION BY vv.codigo_cv
                 ORDER BY (UPPER(TRIM(COALESCE(g.resultado_gestion,''))) = 'INTERESADO') DESC,
                          g.marca_temporal DESC, g.id DESC) AS rn_cv
        FROM g
        LEFT JOIN LATERAL (
          SELECT * FROM v WHERE g.dni_n <> '' AND v.dni_n = g.dni_n AND v.fecha_cv >= g.marca_temporal::date - ${MP_DIAS_REGISTRO_TARDIO}
          ORDER BY v.fecha_cv, v.codigo_cv LIMIT 1
        ) vv ON true
      )
      SELECT x.id, to_char(x.marca_temporal,'YYYY-MM-DD') AS fecha, to_char(x.marca_temporal,'HH24:MI') AS hora,
             x.asesor, x.sede, x.dni_n AS dni, x.nombre_cliente, x.celular_gestionado, x.tipo_cliente,
             x.estado_gestion, x.resultado_gestion, x.mk_presupuesto, x.producto_interes, x.motivo_no_cierre,
             CASE WHEN x.rn_cv = 1 THEN x.codigo_cv END AS codigo_cv,
             CASE WHEN x.rn_cv = 1 THEN to_char(x.fecha_cv,'YYYY-MM-DD') END AS fecha_venta,
             CASE WHEN x.rn_cv = 1 THEN x.monto_consolidado::float END AS monto_venta,
             CASE WHEN x.rn_cv = 1 THEN x.productos END AS productos_venta,
             CASE WHEN x.rn_cv = 1 THEN x.v_sede END AS sede_venta,
             CASE WHEN x.rn_cv = 1 THEN x.v_vendedor END AS vendedor_venta,
             CASE WHEN x.rn_cv = 1 THEN x.v_tipo_base END AS tipo_base_venta
      FROM x
      ORDER BY x.marca_temporal, x.id`;
    const { rows } = await pgPool.query(sql, params);
    res.json(rows);
  } catch (e) {
    console.error('❌ GET /gestion-kommo/embudo-mp:', e);
    res.status(500).json({ success: false, message: 'No se pudo armar el embudo de Market Place.' });
  }
});

// GET /gestion-kommo/ventas-mp?desde=&hasta=&tienda=
// Las ventas MARKET PLACE del periodo por FECHA DE VENTA — mismo número que Embudos de
// Gestión: ventas_realzza con tipo_base MARKET PLACE (sin presupuesto) / MARKET PLACE
// PRESUPUESTO (con), sin NOTA DE CRÉDITO y monto > 0. Para auditar el mapeo, cada venta
// trae el registro Kommo MARKET PLACE de su DNI (90 días antes hasta 3 días después de la
// venta; prioriza INTERESADO y el más cercano) y cuántos registros Kommo NO-MP tiene ese DNI.
app.get('/gestion-kommo/ventas-mp', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionKommoSchema();
    const desde = String(req.query.desde || '').slice(0, 10);
    const hasta = String(req.query.hasta || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
      return res.status(400).json({ success: false, message: 'desde y hasta (aaaa-mm-dd) son obligatorios.' });
    }
    const tienda = String(req.query.tienda || '').trim().toUpperCase();
    let condT = '';
    if (tienda === 'REALZZA PIURA') condT = `AND UPPER(COALESCE(r.sede,'')) LIKE '%PIURA%'`;
    else if (tienda === 'REALZZA LIMA') condT = `AND UPPER(COALESCE(r.sede,'')) LIKE '%LIMA%'`;
    else if (tienda === 'REALZZA') condT = `AND UPPER(COALESCE(r.sede,'')) NOT LIKE '%PIURA%' AND UPPER(COALESCE(r.sede,'')) NOT LIKE '%LIMA%'`;
    const { rows } = await pgPool.query(`
      WITH v AS (
        SELECT r.codigo_cv, r.fecha_cv, r.sede, r.vendedor, r.tipo_base, r.monto_consolidado, r.productos, r.estado_venta,
               regexp_replace(COALESCE(r.doc_identidad,''), '\\D', '', 'g') AS dni
        FROM ventas_realzza r
        WHERE r.fecha_cv >= $1::date AND r.fecha_cv <= $2::date
          AND UPPER(COALESCE(r.tipo_base,'')) LIKE 'MARKET PLACE%'
          AND UPPER(COALESCE(r.estado_venta,'')) NOT LIKE '%NOTA DE%'
          AND COALESCE(r.monto_consolidado,0) > 0 ${condT}
      )
      SELECT v.codigo_cv, to_char(v.fecha_cv,'YYYY-MM-DD') AS fecha_venta, v.sede, v.vendedor, v.tipo_base,
             v.monto_consolidado::float AS monto, v.productos, v.estado_venta, v.dni, vt.cliente_venta AS cliente,
             g.id AS reg_id, to_char(g.marca_temporal,'YYYY-MM-DD') AS reg_fecha, g.asesor AS reg_asesor,
             g.mk_presupuesto AS reg_presupuesto, g.resultado_gestion AS reg_resultado, g.origen AS reg_origen,
             (SELECT COUNT(*)::int FROM gestion_kommo k
               WHERE v.dni <> '' AND regexp_replace(COALESCE(k.dni_cliente,''), '\\D', '', 'g') = v.dni
                 AND UPPER(TRIM(COALESCE(k.market_place,''))) NOT IN ('SI','SÍ')) AS regs_no_mp
      FROM v
      LEFT JOIN ventas vt ON vt.codigo_cv = v.codigo_cv
      LEFT JOIN LATERAL (
        SELECT k.* FROM gestion_kommo k
        WHERE v.dni <> '' AND regexp_replace(COALESCE(k.dni_cliente,''), '\\D', '', 'g') = v.dni
          AND UPPER(TRIM(COALESCE(k.market_place,''))) IN ('SI','SÍ')
          AND k.marca_temporal::date BETWEEN v.fecha_cv - 90 AND v.fecha_cv + ${MP_DIAS_REGISTRO_TARDIO}
        ORDER BY (UPPER(TRIM(COALESCE(k.resultado_gestion,''))) = 'INTERESADO') DESC,
                 abs(k.marca_temporal::date - v.fecha_cv), k.id DESC
        LIMIT 1
      ) g ON true
      ORDER BY v.fecha_cv, v.codigo_cv`, [desde, hasta]);
    res.json(rows);
  } catch (e) {
    console.error('❌ GET /gestion-kommo/ventas-mp:', e);
    res.status(500).json({ success: false, message: 'No se pudieron obtener las ventas de Market Place.' });
  }
});

// PUT /gestion-kommo/:id — edita una gestión.
app.put('/gestion-kommo/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionKommoSchema();
    const { sets, params } = construirUpdate(req.body, GK_SHEET_TO_COL, GK_COLS);
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    params.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE gestion_kommo SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /gestion-kommo/:id', e); res.status(500).json({ success: false, message: 'No se pudo actualizar.' }); }
});

// DELETE /gestion-kommo/:id — elimina una gestión.
app.delete('/gestion-kommo/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionKommoSchema();
    const { rowCount } = await pgPool.query('DELETE FROM gestion_kommo WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /gestion-kommo/:id', e); res.status(500).json({ success: false, message: 'No se pudo eliminar.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 💰 GESTIÓN DE COBRANZA — registro por plataforma (tabla gestion_cobranza)
let cobranzaLista = false;
async function ensureCobranza() {
  if (!pgPool || cobranzaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion_cobranza (
      id BIGSERIAL PRIMARY KEY,
      registrado_por  TEXT,
      dni_cliente     TEXT,
      nombre_cliente  TEXT,
      celular         TEXT,
      monto_adeudado  NUMERIC(14,2),
      estado_contacto TEXT,
      motivo_no_pago  TEXT,
      quien_respondio TEXT,
      comentario_tercero TEXT,
      resultado_gestion  TEXT,
      fecha_compromiso   TEXT,
      monto_pagar     NUMERIC(14,2),
      observaciones   TEXT,
      origen          TEXT NOT NULL DEFAULT 'app',
      creado_en       TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_cobranza_dni  ON gestion_cobranza (dni_cliente);
    CREATE INDEX IF NOT EXISTS ix_cobranza_fecha ON gestion_cobranza (creado_en);`);
  cobranzaLista = true;
}

// POST /gestion-cobranza — registra una gestión de cobranza desde la plataforma.
app.post('/gestion-cobranza', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCobranza();
    const b = req.body || {};
    const dni = String(b.dni_cliente || '').replace(/\D/g, '');
    if (!dni) return res.status(400).json({ success: false, message: 'Falta el DNI del cliente.' });
    if (!b.estado_contacto) return res.status(400).json({ success: false, message: 'Falta el estado de contacto.' });
    const num = v => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return isFinite(n) ? n : 0; };
    const txt = v => { const s = String(v ?? '').trim(); return s || null; };
    const { rows } = await pgPool.query(
      `INSERT INTO gestion_cobranza
         (registrado_por, dni_cliente, nombre_cliente, celular, monto_adeudado,
          estado_contacto, motivo_no_pago, quien_respondio, comentario_tercero,
          resultado_gestion, fecha_compromiso, monto_pagar, observaciones, origen)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'app') RETURNING id`,
      [txt(b.registrado_por), dni, txt(b.nombre_cliente), txt(b.celular), num(b.monto_adeudado),
       txt(b.estado_contacto), txt(b.motivo_no_pago), txt(b.quien_respondio), txt(b.comentario_tercero),
       txt(b.resultado_gestion), txt(b.fecha_compromiso), num(b.monto_pagar), txt(b.observaciones)]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /gestion-cobranza:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /gestion-cobranza?desde&hasta&dni — lista (para un futuro módulo de control).
app.get('/gestion-cobranza', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    res.set('Cache-Control', 'no-store');
    await ensureCobranza();
    const FECHA = `creado_en AT TIME ZONE 'America/Lima'`;
    const cond = [], params = [];
    if (req.query.desde) { params.push(String(req.query.desde)); cond.push(`${FECHA}::date >= $${params.length}`); }
    if (req.query.hasta) { params.push(String(req.query.hasta)); cond.push(`${FECHA}::date <= $${params.length}`); }
    if (req.query.dni)   { params.push(String(req.query.dni).replace(/\D/g, '')); cond.push(`dni_cliente = $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT id, registrado_por, dni_cliente, nombre_cliente, celular, monto_adeudado,
              estado_contacto, motivo_no_pago, quien_respondio, comentario_tercero,
              resultado_gestion, fecha_compromiso, monto_pagar, observaciones,
              to_char(${FECHA}, 'DD/MM/YYYY HH24:MI:SS') AS marca
       FROM gestion_cobranza ${where} ORDER BY creado_en DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /gestion-cobranza:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 📦 LOGÍSTICA — CONTROL DE ENTREGAS (tabla entregas)
//   Planificación de entregas (DNI + producto + fecha + sede) con estado
//   PENDIENTE→ENTREGADO. El nombre del cliente es OPCIONAL (las ventas no siempre
//   están facturadas); el cruce con ventas se hace luego por DNI si se requiere.
// ═════════════════════════════════════════════════════════════════════════════
let entregasLista = false;
async function ensureEntregas() {
  if (!pgPool || entregasLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS entregas (
      id BIGSERIAL PRIMARY KEY,
      dni_cliente     TEXT NOT NULL,
      cliente_nombre  TEXT,
      producto        TEXT NOT NULL,
      codigo_cv       TEXT,
      fecha_entrega   DATE NOT NULL,
      sede            TEXT,
      celular         TEXT,
      direccion       TEXT,
      coordenadas     TEXT,
      vehiculo        TEXT,
      observacion     TEXT,
      estado          TEXT NOT NULL DEFAULT 'PENDIENTE',
      motivo_anulacion TEXT,
      motivo_reprogramacion TEXT,
      veces_reprogramada INT NOT NULL DEFAULT 0,
      registrado_por  TEXT,
      entregado_por   TEXT,
      fecha_entregado TIMESTAMPTZ,
      creado_en       TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE entregas ADD COLUMN IF NOT EXISTS motivo_anulacion TEXT;
    ALTER TABLE entregas ADD COLUMN IF NOT EXISTS coordenadas TEXT;
    ALTER TABLE entregas ADD COLUMN IF NOT EXISTS motivo_reprogramacion TEXT;
    ALTER TABLE entregas ADD COLUMN IF NOT EXISTS veces_reprogramada INT NOT NULL DEFAULT 0;
    ALTER TABLE entregas ADD COLUMN IF NOT EXISTS vehiculo TEXT;
    ALTER TABLE entregas ADD COLUMN IF NOT EXISTS almacenero TEXT;
    CREATE INDEX IF NOT EXISTS ix_entregas_vehiculo ON entregas (vehiculo);
    CREATE INDEX IF NOT EXISTS ix_entregas_fecha  ON entregas (fecha_entrega);
    CREATE INDEX IF NOT EXISTS ix_entregas_sede   ON entregas (sede);
    CREATE INDEX IF NOT EXISTS ix_entregas_estado ON entregas (estado);
    CREATE INDEX IF NOT EXISTS ix_entregas_dni    ON entregas (dni_cliente);`);
  entregasLista = true;
}
const nz = (v) => { const s = String(v ?? '').trim(); return s || null; };

// POST /entregas — planifica una entrega.
app.post('/entregas', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const b = req.body || {};
    const dni = String(b.dni_cliente || '').replace(/\D/g, '');
    if (!dni) return res.status(400).json({ success: false, message: 'Falta el DNI del cliente.' });
    if (!nz(b.producto))      return res.status(400).json({ success: false, message: 'Falta el producto.' });
    if (!nz(b.fecha_entrega)) return res.status(400).json({ success: false, message: 'Falta la fecha de entrega.' });
    const { rows } = await pgPool.query(
      `INSERT INTO entregas
         (dni_cliente, cliente_nombre, producto, codigo_cv, fecha_entrega, sede,
          celular, direccion, coordenadas, observacion, registrado_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [dni, nz(b.cliente_nombre), nz(b.producto), nz(b.codigo_cv), b.fecha_entrega, nz(b.sede),
       nz(b.celular), nz(b.direccion), nz(b.coordenadas), nz(b.observacion), nz(b.registrado_por)]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /entregas:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /entregas?desde&hasta&sede&estado&dni — lista (calendario / pendientes / reporte).
app.get('/entregas', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    res.set('Cache-Control', 'no-store');
    await ensureEntregas();
    const cond = [], params = [];
    if (req.query.desde)  { params.push(String(req.query.desde)); cond.push(`fecha_entrega >= $${params.length}`); }
    if (req.query.hasta)  { params.push(String(req.query.hasta)); cond.push(`fecha_entrega <= $${params.length}`); }
    if (req.query.sede)   { params.push(`%${String(req.query.sede)}%`); cond.push(`sede ILIKE $${params.length}`); }
    if (req.query.estado) { params.push(String(req.query.estado).toUpperCase()); cond.push(`UPPER(estado) = $${params.length}`); }
    if (req.query.dni)    { params.push(String(req.query.dni).replace(/\D/g, '')); cond.push(`dni_cliente = $${params.length}`); }
    if (req.query.vehiculo) { params.push(String(req.query.vehiculo).toUpperCase()); cond.push(`UPPER(COALESCE(vehiculo,'')) = $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT id, dni_cliente, cliente_nombre, producto, codigo_cv,
              to_char(fecha_entrega, 'YYYY-MM-DD') AS fecha_entrega, sede, celular, direccion, coordenadas, vehiculo, almacenero,
              observacion, estado, motivo_anulacion, motivo_reprogramacion, veces_reprogramada, registrado_por, entregado_por,
              to_char(fecha_entregado AT TIME ZONE 'America/Lima', 'DD/MM/YYYY HH24:MI') AS fecha_entregado,
              (estado = 'PENDIENTE' AND fecha_entrega < (now() AT TIME ZONE 'America/Lima')::date) AS vencida
       FROM entregas ${where} ORDER BY fecha_entrega, id`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /entregas:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PATCH /entregas/entregar — marca varias como ENTREGADO (flujo de checks + Guardar).
// body { ids:[...], entregado_por, entregado?:bool } (entregado:false = desmarcar).
app.patch('/entregas/entregar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const b = req.body || {};
    const ids = Array.isArray(b.ids) ? b.ids.map(x => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'No se indicaron entregas.' });
    const marcar = b.entregado !== false;
    const { rowCount } = await pgPool.query(
      marcar
        ? `UPDATE entregas SET estado='ENTREGADO', entregado_por=$2, fecha_entregado=now(), actualizado_en=now() WHERE id = ANY($1)`
        : `UPDATE entregas SET estado='PENDIENTE', entregado_por=NULL, fecha_entregado=NULL, actualizado_en=now() WHERE id = ANY($1)`,
      marcar ? [ids, nz(b.entregado_por)] : [ids]);
    res.json({ success: true, actualizados: rowCount });
  } catch (e) { console.error('❌ PATCH /entregas/entregar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PATCH /entregas/reprogramar — nueva fecha + motivo para varias entregas (cliente no
// ubicado, solicitó otra fecha, etc.). Suma 1 a veces_reprogramada y vuelve a PENDIENTE.
app.patch('/entregas/reprogramar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const b = req.body || {};
    const ids = Array.isArray(b.ids) ? b.ids.map(x => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'No se indicaron entregas.' });
    if (!nz(b.fecha_entrega)) return res.status(400).json({ success: false, message: 'Falta la nueva fecha.' });
    if (!nz(b.motivo)) return res.status(400).json({ success: false, message: 'Falta el motivo.' });
    const { rowCount } = await pgPool.query(
      `UPDATE entregas SET fecha_entrega = $2, motivo_reprogramacion = $3,
              veces_reprogramada = veces_reprogramada + 1, estado = 'PENDIENTE',
              actualizado_en = now()
       WHERE id = ANY($1)`,
      [ids, b.fecha_entrega, nz(b.motivo)]);
    res.json({ success: true, actualizados: rowCount });
  } catch (e) { console.error('❌ PATCH /entregas/reprogramar:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PATCH /entregas/asignar-vehiculo — asigna (o quita) el carro de reparto a varias
// entregas. vehiculo ∈ {AZUL, VERDE, NARANJA} o vacío/null para desasignar.
app.patch('/entregas/asignar-vehiculo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const b = req.body || {};
    const ids = Array.isArray(b.ids) ? b.ids.map(x => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'No se indicaron entregas.' });
    const veh = nz(b.vehiculo) ? String(b.vehiculo).toUpperCase() : null;
    const { rowCount } = await pgPool.query(
      `UPDATE entregas SET vehiculo = $2, actualizado_en = now() WHERE id = ANY($1)`, [ids, veh]);
    res.json({ success: true, actualizados: rowCount });
  } catch (e) { console.error('❌ PATCH /entregas/asignar-vehiculo:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PATCH /entregas/asignar-almacenero — asigna (o quita) el almacenero a varias entregas
// (p. ej. todas las de un carro). almacenero = nombre del usuario o vacío/null para quitar.
app.patch('/entregas/asignar-almacenero', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const b = req.body || {};
    const ids = Array.isArray(b.ids) ? b.ids.map(x => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'No se indicaron entregas.' });
    const { rowCount } = await pgPool.query(
      `UPDATE entregas SET almacenero = $2, actualizado_en = now() WHERE id = ANY($1)`, [ids, nz(b.almacenero)]);
    res.json({ success: true, actualizados: rowCount });
  } catch (e) { console.error('❌ PATCH /entregas/asignar-almacenero:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /entregas/:id — editar / reprogramar.
app.put('/entregas/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const id = parseInt(req.params.id, 10);
    const b = req.body || {};
    const campos = [], params = [];
    const set = (col, val) => { params.push(val); campos.push(`${col} = $${params.length}`); };
    if (b.cliente_nombre !== undefined) set('cliente_nombre', nz(b.cliente_nombre));
    if (b.producto !== undefined)       set('producto', nz(b.producto));
    if (b.fecha_entrega !== undefined)  set('fecha_entrega', b.fecha_entrega);
    if (b.sede !== undefined)           set('sede', nz(b.sede));
    if (b.celular !== undefined)        set('celular', nz(b.celular));
    if (b.direccion !== undefined)      set('direccion', nz(b.direccion));
    if (b.coordenadas !== undefined)    set('coordenadas', nz(b.coordenadas));
    if (b.vehiculo !== undefined)       set('vehiculo', nz(b.vehiculo));
    if (b.observacion !== undefined)    set('observacion', nz(b.observacion));
    if (b.estado !== undefined)         set('estado', String(b.estado).toUpperCase());
    if (b.motivo_anulacion !== undefined) set('motivo_anulacion', nz(b.motivo_anulacion));
    if (!campos.length) return res.status(400).json({ success: false, message: 'Nada que actualizar.' });
    params.push(id);
    const { rowCount } = await pgPool.query(
      `UPDATE entregas SET ${campos.join(', ')}, actualizado_en = now() WHERE id = $${params.length}`, params);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Entrega no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /entregas/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /entregas/:id
app.delete('/entregas/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureEntregas();
    const { rowCount } = await pgPool.query('DELETE FROM entregas WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Entrega no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /entregas/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 📦 INVENTARIO DE PRODUCTOS (lista importada de Excel) → alimenta el combo de
//    "Producto a entregar" en Registro de Entregas (búsqueda + multi-selección).
// ═════════════════════════════════════════════════════════════════════════════
let inventarioLista = false;
async function ensureInventario() {
  if (!pgPool || inventarioLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS productos_inventario (
      id BIGSERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_prodinv_nombre ON productos_inventario ((lower(trim(nombre))));`);
  inventarioLista = true;
}

// POST /productos-inventario/bulk { productos: [...], reemplazar?:bool } — inserta la lista
// del Excel (evita duplicados por nombre). Si reemplazar=true, borra todo antes.
app.post('/productos-inventario/bulk', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureInventario();
    const b = req.body || {};
    const nombres = [...new Set((Array.isArray(b.productos) ? b.productos : [])
      .map(x => String(x ?? '').trim()).filter(Boolean))];
    if (!nombres.length) return res.status(400).json({ success: false, message: 'No se recibieron productos.' });
    const client = await pgPool.connect();
    let insertados = 0;
    try {
      await client.query('BEGIN');
      if (b.reemplazar) await client.query('TRUNCATE productos_inventario RESTART IDENTITY');
      const CHUNK = 500;
      for (let i = 0; i < nombres.length; i += CHUNK) {
        const chunk = nombres.slice(i, i + CHUNK);
        const vals = chunk.map((_, j) => `($${j + 1})`).join(',');
        const r = await client.query(
          `INSERT INTO productos_inventario (nombre) VALUES ${vals}
           ON CONFLICT ((lower(trim(nombre)))) DO NOTHING`, chunk);
        insertados += r.rowCount;
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    const { rows: tot } = await pgPool.query('SELECT COUNT(*)::int n FROM productos_inventario');
    res.json({ success: true, recibidos: nombres.length, insertados, duplicados: nombres.length - insertados, total: tot[0].n });
  } catch (e) { console.error('❌ POST /productos-inventario/bulk:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /productos-inventario?q=&limit= — lista/búsqueda de productos (nombres).
app.get('/productos-inventario', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureInventario();
    const cond = [], params = [];
    if (req.query.q) { params.push(`%${String(req.query.q).trim()}%`); cond.push(`nombre ILIKE $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const lim = Math.min(parseInt(req.query.limit, 10) || 5000, 20000);
    const { rows } = await pgPool.query(
      `SELECT id, nombre FROM productos_inventario ${where} ORDER BY nombre LIMIT ${lim}`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /productos-inventario:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /productos-inventario/:id — elimina un producto del inventario.
app.delete('/productos-inventario/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureInventario();
    const { rowCount } = await pgPool.query('DELETE FROM productos_inventario WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Producto no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /productos-inventario/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 💰 PAGO DE BONOS — bonos manuales (extra al bono calculado automáticamente de
// Ventas Call / Ventas Realzza). Tipo libre (Bono Logístico, Bono Efectiva, Bono
// Global Supervisor, u otro que se cree desde la pantalla); monto fijo que el
// admin/gerente ingresa cada mes — no se calcula ni se repite solo.
// ─────────────────────────────────────────────────────────────────────────────
let bmSchemaLista = false;
async function ensureBonosManualesSchema() {
  if (!pgPool || bmSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS bonos_manuales (
      id          BIGSERIAL PRIMARY KEY,
      asesor      TEXT NOT NULL,
      canal       TEXT NOT NULL,   -- CALL / REALZZA CHICLAYO / REALZZA PIURA / REALZZA LIMA
      anio        SMALLINT NOT NULL,
      mes         SMALLINT NOT NULL,
      tipo        TEXT NOT NULL,   -- "Bono Logístico", "Bono Efectiva", "Bono Global Supervisor", ...
      monto       NUMERIC(10,2) NOT NULL DEFAULT 0,
      comentario  TEXT,
      creado_por  TEXT,
      creado_en   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_bonos_manuales_periodo ON bonos_manuales (anio, mes, canal);
  `);
  bmSchemaLista = true;
}

// GET /bonos-manuales?anio=&mes=&canal= — lista del período (y canal, si se indica).
app.get('/bonos-manuales', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureBonosManualesSchema();
    const cond = [], params = [];
    if (req.query.anio) { params.push(parseInt(req.query.anio, 10)); cond.push(`anio = $${params.length}`); }
    if (req.query.mes)  { params.push(parseInt(req.query.mes, 10));  cond.push(`mes = $${params.length}`); }
    if (req.query.canal) { params.push(String(req.query.canal)); cond.push(`canal = $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT id, asesor, canal, anio, mes, tipo, monto, comentario, creado_por, creado_en
       FROM bonos_manuales ${where} ORDER BY creado_en DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /bonos-manuales:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /bonos-manuales — crea un bono manual.
app.post('/bonos-manuales', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  if (!b.asesor || !b.canal || !b.anio || !b.mes || !b.tipo) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, canal, anio, mes, tipo).' });
  }
  try {
    await ensureBonosManualesSchema();
    const { rows } = await pgPool.query(
      `INSERT INTO bonos_manuales (asesor, canal, anio, mes, tipo, monto, comentario, creado_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [String(b.asesor).trim(), String(b.canal).trim(), parseInt(b.anio, 10), parseInt(b.mes, 10),
       String(b.tipo).trim(), Number(b.monto) || 0, b.comentario ? String(b.comentario).trim() : null,
       req.usuario?.nombre || req.usuario?.usuario || null]);   // quién lo creó: sale de la sesión
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /bonos-manuales:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /bonos-manuales/:id — edita tipo/monto/comentario.
app.put('/bonos-manuales/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureBonosManualesSchema();
    const b = req.body || {};
    const sets = [], vals = [];
    if (b.tipo !== undefined) { vals.push(String(b.tipo).trim()); sets.push(`tipo = $${vals.length}`); }
    if (b.monto !== undefined) { vals.push(Number(b.monto) || 0); sets.push(`monto = $${vals.length}`); }
    if (b.comentario !== undefined) { vals.push(b.comentario ? String(b.comentario).trim() : null); sets.push(`comentario = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    vals.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE bonos_manuales SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Bono no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /bonos-manuales/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /bonos-manuales/:id
app.delete('/bonos-manuales/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureBonosManualesSchema();
    const { rowCount } = await pgPool.query('DELETE FROM bonos_manuales WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Bono no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /bonos-manuales/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Recordatorios de Pulso comercial ─────────────────────────────────────────
// Pulso (la app del administrador) deja recordatorios en pulso_recordatorios; el panel
// del asesor los consulta aquí y los muestra en grande. Cada asesor solo ve los SUYOS:
// el nombre sale de su sesión (JWT), nunca del request.
const vendedorDeSesion = (req) => String(req.usuario?.vendedor || '').toUpperCase().trim();

// GET /recordatorios/mios → recordatorios sin ver de las últimas 14 h (máx. 3)
app.get('/recordatorios/mios', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const vendedor = vendedorDeSesion(req);
  if (!vendedor) return res.json({ success: true, data: [] });
  try {
    const { rows } = await pgPool.query(
      `SELECT id, titulo, mensaje, detalle, origen, creado_en
         FROM pulso_recordatorios
        WHERE asesor = $1 AND visto_en IS NULL AND creado_en > now() - interval '14 hours'
        ORDER BY id DESC LIMIT 3`, [vendedor]);
    res.json({ success: true, data: rows });
  } catch (e) {
    // Si la tabla aún no existe (Pulso no instalado) no se rompe el panel
    if (e.code === '42P01') return res.json({ success: true, data: [] });
    console.error('❌ GET /recordatorios/mios:', e.message); res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

// POST /recordatorios/:id/visto → el asesor confirma que lo leyó
app.post('/recordatorios/:id/visto', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const vendedor = vendedorDeSesion(req);
  const id = parseInt(req.params.id, 10);
  if (!vendedor || !id) return res.status(400).json({ success: false, message: 'Solicitud inválida.' });
  try {
    const { rowCount } = await pgPool.query(
      'UPDATE pulso_recordatorios SET visto_en = now() WHERE id = $1 AND asesor = $2 AND visto_en IS NULL', [id, vendedor]);
    res.json({ success: true, actualizado: rowCount > 0 });
  } catch (e) { console.error('❌ POST /recordatorios/:id/visto:', e.message); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /mis-agendamientos → agendamientos PENDIENTES del asesor logueado (Mi Panel):
// de hoy, atrasados y próximos, de Gestión + KOMMO + Market Place de los últimos 120 días.
// Sale de la lista solo al registrar una gestión posterior del mismo cliente (DNI o celular,
// de cualquier asesor) o si ya compró. Mismo criterio que Cierre de Gestión → "Atención de
// agendamientos": una gestión del mismo día a menos de 60 min es la misma llamada (p. ej. el
// registro de otro teléfono), salvo que ya haya llegado la hora pactada.
// El asesor sale de la sesión; solo el administrador puede pedir otro con ?asesor=.
const MA_AGENDAR = 'CONSULTARÁ - AGENDAR PARA RESPUESTA (INTERNO)';
const MA_DIAS = 120;
const maDni = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return /[1-9]/.test(d) && d.length >= 6 ? d : ''; };
const maCel = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 9 && /[1-9]/.test(d) ? d.slice(-9) : ''; };
const maFecha = (v) => {
  const m = String(v ?? '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
};
const maHora = (v) => {
  const m = String(v ?? '').trim().toLowerCase().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '';
  let h = +m[1];
  if (/p\.?\s*m/.test(String(v).toLowerCase()) && h < 12) h += 12;
  if (/a\.?\s*m/.test(String(v).toLowerCase()) && h === 12) h = 0;
  if (h < 8) h += 12;   // "03:30" sin a. m./p. m. = 3:30 de la tarde (nadie agenda de madrugada)
  return h < 24 ? `${String(h).padStart(2, '0')}:${m[2]}` : '';
};
/** Pendientes de uno o varios asesores (nombres en mayúsculas). */
async function agendamientosPendientes(asesores) {
    const hoy = ahoraLima().ts.slice(0, 10);
    await ensureGestionKommoSchema();
    const TS = `to_char(marca_temporal, 'YYYY-MM-DD HH24:MI:SS') AS ts`;
    const desde = new Date(Date.parse(`${hoy}T00:00:00Z`) - MA_DIAS * 86400000).toISOString().slice(0, 10);
    const ag = (await pgPool.query(`
      SELECT UPPER(TRIM(asesor_realzza)) AS asesor, 'REALZZA' AS ambito, 'GESTIÓN' AS fuente, id, ${TS}, dni_cliente, celular_gestionado, NULL AS nombre_cliente,
             producto_interes, motivo_agendamiento, fecha_interes_agendamiento AS fecha, hora_interes_agendamiento AS hora,
             comentario_agendamiento AS comentario, jsonb_build_object('tipo_base', tipo_base) AS previo
        FROM gestion_realzza
       WHERE UPPER(TRIM(asesor_realzza)) = ANY($1) AND UPPER(TRIM(motivo_interes)) = $2 AND marca_temporal >= $3::date
      UNION ALL
      SELECT UPPER(TRIM(asesor_contact)), 'CALL', 'GESTIÓN', id, ${TS}, dni_cliente, celular_gestionado, NULL,
             producto_interes, motivo_agendamiento, fecha_interes_agendamiento, hora_interes_agendamiento, comentario_agendamiento,
             jsonb_build_object('sede', sede, 'kommo', kommo, 'tipo_cliente', tipo_cliente)
        FROM gestion_call
       WHERE UPPER(TRIM(asesor_contact)) = ANY($1) AND UPPER(TRIM(motivo_interes)) = $2 AND marca_temporal >= $3::date
      UNION ALL
      SELECT UPPER(TRIM(asesor)), CASE WHEN UPPER(canal) = 'REALZZA' THEN 'REALZZA' ELSE 'CALL' END,
             CASE WHEN UPPER(TRIM(market_place)) IN ('SI', 'SÍ') THEN 'MARKET PLACE' ELSE 'KOMMO' END, id, ${TS},
             dni_cliente, celular_gestionado, nombre_cliente, producto_interes, motivo_agendamiento,
             fecha_interes_agend, hora_interes_agend, comentario_agend,
             jsonb_build_object('sede', sede, 'tipo_cliente', tipo_cliente, 'market_place', market_place,
               'mk_presupuesto', mk_presupuesto, 'fecha_lead_asignado', fecha_lead_asignado)
        FROM gestion_kommo
       WHERE UPPER(TRIM(asesor)) = ANY($1) AND UPPER(TRIM(motivo_interes)) = $2 AND marca_temporal >= $3::date
      ORDER BY ts DESC`, [asesores, MA_AGENDAR, desde])).rows;

    // Un cliente = un pendiente por asesor: vale su agendamiento más reciente.
    const vistos = new Set(), lista = [];
    for (const r of ag) {
      const dni = maDni(r.dni_cliente), cel = maCel(r.celular_gestionado);
      const claves = [dni && `${r.asesor}|d${dni}`, cel && `${r.asesor}|c${cel}`].filter(Boolean);
      if (!claves.length || !claves.some(k => vistos.has(k))) lista.push({ ...r, dni, cel });
      claves.forEach(k => vistos.add(k));
    }
    if (!lista.length) return { hoy, rows: [] };

    const dnis = [...new Set(lista.map(r => r.dni).filter(Boolean))], cels = [...new Set(lista.map(r => r.cel).filter(Boolean))];
    const primero = lista.reduce((m, r) => (r.ts < m ? r.ts : m), lista[0].ts);
    const DEL_CLIENTE = `marca_temporal > $1::timestamp AND (regexp_replace(dni_cliente, '\\D', '', 'g') = ANY($2)
         OR RIGHT(regexp_replace(celular_gestionado, '\\D', '', 'g'), 9) = ANY($3))`;
    const [gestiones, nombres, ventas] = await Promise.all([
      pgPool.query(`
        SELECT 'REALZZA' AS ambito, ${TS}, UPPER(TRIM(asesor_realzza)) AS asesor, dni_cliente, celular_gestionado FROM gestion_realzza WHERE ${DEL_CLIENTE}
        UNION ALL SELECT 'CALL', ${TS}, UPPER(TRIM(asesor_contact)), dni_cliente, celular_gestionado FROM gestion_call WHERE ${DEL_CLIENTE}
        UNION ALL SELECT '', ${TS}, UPPER(TRIM(asesor)), dni_cliente, celular_gestionado FROM gestion_kommo WHERE ${DEL_CLIENTE}`, [primero, dnis, cels]),
      pgPool.query(`
        SELECT regexp_replace(dni_cliente, '\\D', '', 'g') AS dni, MAX(TRIM(nombre_cliente)) AS nombre FROM gestion_kommo
         WHERE regexp_replace(dni_cliente, '\\D', '', 'g') = ANY($1) AND COALESCE(TRIM(nombre_cliente), '') <> '' GROUP BY 1`, [dnis]),
      pgPool.query(`
        SELECT regexp_replace(doc_identidad, '\\D', '', 'g') AS dni, MAX(TRIM(cliente_venta)) AS nombre,
               to_char(MAX(fecha_cv) FILTER (WHERE COALESCE(monto_consolidado, 0) > 0 AND UPPER(COALESCE(estado_venta, '')) NOT LIKE '%NOTA DE%'
                 AND UPPER(COALESCE(estado_venta, '')) NOT LIKE '%INCAUTA%'), 'YYYY-MM-DD') AS ultima
          FROM ventas WHERE regexp_replace(doc_identidad, '\\D', '', 'g') = ANY($1) GROUP BY 1`, [dnis]),
    ]);
    const porCliente = new Map();
    for (const g of gestiones.rows) {
      for (const k of [maDni(g.dni_cliente) && `d${maDni(g.dni_cliente)}`, maCel(g.celular_gestionado) && `c${maCel(g.celular_gestionado)}`]) {
        if (k) (porCliente.get(k) || porCliente.set(k, []).get(k)).push(g);
      }
    }
    const nombreDe = new Map([...ventas.rows, ...nombres.rows].filter(x => x.nombre).map(x => [x.dni, x.nombre]));
    const compra = new Map(ventas.rows.map(v => [v.dni, v.ultima]));
    const ms = (t) => Date.parse(`${t.replace(' ', 'T')}Z`);

    const rows = lista.filter(r => {
      if (r.dni && (compra.get(r.dni) || '') >= r.ts.slice(0, 10)) return false;   // ya compró
      const pactado = `${maFecha(r.fecha) || r.ts.slice(0, 10)} ${maHora(r.hora) || '23:59'}:00`;
      return ![...(porCliente.get(`d${r.dni}`) || []), ...(porCliente.get(`c${r.cel}`) || [])].some(g =>
        g.ts > r.ts && (!g.ambito || g.ambito === r.ambito || g.asesor === r.asesor) &&
        (g.ts.slice(0, 10) !== r.ts.slice(0, 10) || ms(g.ts) - ms(r.ts) >= 3600000 || g.ts >= pactado));
    }).map(r => {
      const fecha = maFecha(r.fecha) || r.ts.slice(0, 10);
      return {
        id: `${r.ambito}-${r.fuente}-${r.id}`, asesor: r.asesor, fuente: r.fuente, dni: r.dni, celular: r.cel,
        cliente: (r.nombre_cliente || '').trim() || nombreDe.get(r.dni) || '', producto: r.producto_interes || '',
        motivo: r.motivo_agendamiento || '', comentario: (r.comentario || '').trim(),
        fecha, hora: maHora(r.hora), sinFecha: !maFecha(r.fecha), agendado: r.ts.slice(0, 16),
        dias: Math.round((Date.parse(hoy) - Date.parse(fecha)) / 86400000),   // >0 atrasado · 0 hoy · <0 próximo
        previo: r.previo,
      };
    });
    return { hoy, rows };
}
app.get('/mis-agendamientos', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const admin = String(req.usuario?.rol || '').trim().toLowerCase() === 'admin';
  const asesor = admin && req.query.asesor ? String(req.query.asesor).toUpperCase().trim() : vendedorDeSesion(req);
  if (!asesor) return res.json({ hoy: ahoraLima().ts.slice(0, 10), rows: [] });
  try {
    res.json(await agendamientosPendientes([asesor]));
  } catch (e) {
    console.error('❌ GET /mis-agendamientos:', e);
    res.status(500).json({ success: false, message: 'No se pudieron obtener tus agendamientos.' });
  }
});

// ── Expedientes de motos (Realzza) ──────────────────────────────────────────
// El asesor marca los 4 pasos de cada moto que vendió (ver _expedientes.js); la jefatura de la
// tienda lo verifica u observa desde el Panel del supervisor. Solo checks, sin archivos.
// Plazo: 3 días desde la venta para todo. Empieza con las ventas del 2-ene-2027 (admin: vista previa).
let expedSchemaOk = false;
async function ensureExpedientesSchema() {
  if (expedSchemaOk) return;
  await pgPool.query(`CREATE TABLE IF NOT EXISTS expedientes_moto (
    codigo_cv bigint PRIMARY KEY, banc_en timestamp, docs_en timestamp, inmat_en timestamp,
    entregado_en timestamp, verificado_en timestamp, verificado_por text, casado boolean,
    docs jsonb NOT NULL DEFAULT '{}'::jsonb, observacion text, actualizado_por text, actualizado_en timestamp)`);
  expedSchemaOk = true;
}
const EXP_TS = (c) => `to_char(e.${c}, 'YYYY-MM-DD HH24:MI') AS ${c}`;
const expSql = (desde) => `
  SELECT v.codigo_cv, to_char(v.fecha_cv, 'YYYY-MM-DD') AS fecha_cv, UPPER(TRIM(v.vendedor)) AS vendedor, v.sede, v.productos,
         v.tipo_producto, v.entidad, v.monto_consolidado, v.cuota_inicial, v.doc_identidad,
         ${['banc_en', 'docs_en', 'inmat_en', 'entregado_en', 'verificado_en'].map(EXP_TS).join(', ')},
         e.casado, COALESCE(e.docs, '{}'::jsonb) AS docs, e.observacion, e.verificado_por
    FROM ventas_realzza v LEFT JOIN expedientes_moto e ON e.codigo_cv = v.codigo_cv
   WHERE v.tipo_producto ILIKE '%MOTO%' AND v.fecha_cv >= '${desde}'
     AND UPPER(COALESCE(v.estado_venta, '')) NOT LIKE '%NOTA DE%' AND UPPER(COALESCE(v.estado_venta, '')) NOT LIKE '%INCAUTA%'
     AND UPPER(COALESCE(v.estado_venta, '')) NOT LIKE '%ANULAD%'`;
const EXP_SQL = expSql(exped.DESDE);
// El admin ve desde ya (vista previa con ventas anteriores); asesores y jefes desde exped.DESDE.
const esAdminExp = (req) => String(req.usuario?.rol || '').trim().toLowerCase() === 'admin';
const sqlDe = (req) => (esAdminExp(req) ? expSql(exped.DESDE_VISTA_PREVIA) : EXP_SQL);
const cvValido = (v) => /^\d{1,12}$/.test(String(v || '')) ? String(v) : null;
async function ventaMoto(cv, sql = EXP_SQL) {
  if (!cvValido(cv)) return null;
  await ensureExpedientesSchema();
  return (await pgPool.query(`${sql} AND v.codigo_cv = $1`, [cvValido(cv)])).rows[0] || null;
}
const vendedorDeVentaMoto = async (cv) => (await ventaMoto(cv))?.vendedor || '';
const sedeDeVentaMoto = async (cv) => (await ventaMoto(cv))?.sede || '';
async function guardarExpediente(cv, set, quien) {
  const cols = Object.keys(set).filter(c => ['banc_en', 'docs_en', 'inmat_en', 'entregado_en', 'verificado_en', 'verificado_por', 'casado', 'docs', 'observacion'].includes(c));
  const vals = cols.map(c => (c === 'docs' ? JSON.stringify(set[c]) : set[c]));
  await pgPool.query(
    `INSERT INTO expedientes_moto (codigo_cv, ${cols.join(', ')}, actualizado_por, actualizado_en)
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}, $${cols.length + 2}, $${cols.length + 3})
     ON CONFLICT (codigo_cv) DO UPDATE SET ${cols.map(c => `${c} = EXCLUDED.${c}`).join(', ')},
       actualizado_por = EXCLUDED.actualizado_por, actualizado_en = EXCLUDED.actualizado_en`,
    [cv, ...vals, quien, ahoraLima().ts]);
}
const quienSoy = (req) => String(req.usuario?.nombre || req.usuario?.usuario || '').trim();

// GET /expedientes-moto/mios → las motos del asesor de la sesión: pendientes y las verificadas de los últimos 30 días
app.get('/expedientes-moto/mios', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const admin = String(req.usuario?.rol || '').trim().toLowerCase() === 'admin';
  const asesor = admin && req.query.asesor ? String(req.query.asesor).toUpperCase().trim() : vendedorDeSesion(req);
  const hoy = ahoraLima().ts.slice(0, 10);
  const inicio = admin ? exped.DESDE_VISTA_PREVIA : exped.DESDE;
  if (!asesor) return res.json({ hoy, plazo: exped.PLAZO_DIAS, desde: inicio, rows: [] });
  try {
    await ensureExpedientesSchema();
    const desde = exped.sumarDias(hoy, -30);
    const { rows } = await pgPool.query(`${sqlDe(req)} AND UPPER(TRIM(v.vendedor)) = $1
      AND (e.verificado_en IS NULL OR e.verificado_en >= $2::date) ORDER BY v.fecha_cv`, [asesor, desde]);
    res.json({ hoy, plazo: exped.PLAZO_DIAS, desde: inicio, rows: rows.map(r => exped.aFila(r, hoy)) });
  } catch (e) { console.error('❌ GET /expedientes-moto/mios', e); res.status(500).json({ success: false, message: 'No se pudieron obtener tus expedientes.' }); }
});

// POST /expedientes-moto/:cv  { paso, hecho } | { casado } | { doc, ok } | { entregar } → marca del asesor
app.post('/expedientes-moto/:cv', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const v = await ventaMoto(req.params.cv, sqlDe(req));
    if (!v) return res.status(404).json({ success: false, message: 'Esa venta de moto no existe.' });
    const c = exped.cambioDelAsesor(v, req.body, ahoraLima().ts);
    if (c.error) return res.status(400).json({ success: false, message: c.error });
    await guardarExpediente(v.codigo_cv, c.set, quienSoy(req));
    res.json({ success: true, fila: exped.aFila(await ventaMoto(req.params.cv, sqlDe(req)), ahoraLima().ts.slice(0, 10)) });
  } catch (e) { console.error('❌ POST /expedientes-moto/:cv', e); res.status(500).json({ success: false, message: 'No se pudo guardar.' }); }
});

// GET /expedientes-moto?anio=&mes= → jefatura: motos facturadas ese mes + las de meses anteriores aún sin verificar
app.get('/expedientes-moto', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const hoy = ahoraLima().ts.slice(0, 10);
  const anio = parseInt(req.query.anio, 10) || +hoy.slice(0, 4), mes = parseInt(req.query.mes, 10) || +hoy.slice(5, 7);
  if (mes < 1 || mes > 12 || anio < 2026 || anio > 2100) return res.status(400).json({ success: false, message: 'Mes inválido.' });
  try {
    await ensureExpedientesSchema();
    const ini = `${anio}-${String(mes).padStart(2, '0')}-01`, fin = exped.sumarDias(mes === 12 ? `${anio + 1}-01-01` : `${anio}-${String(mes + 1).padStart(2, '0')}-01`, 0);
    const { rows } = await pgPool.query(`${sqlDe(req)} AND ((v.fecha_cv >= $1::date AND v.fecha_cv < $2::date)
      OR (v.fecha_cv < $1::date AND e.verificado_en IS NULL)) ORDER BY v.fecha_cv`, [ini, fin]);
    const filas = rows.map(r => exped.aFila(r, hoy));
    res.json({ hoy, anio, mes, plazo: exped.PLAZO_DIAS, desde: esAdminExp(req) ? exped.DESDE_VISTA_PREVIA : exped.DESDE, rows: filas, vendedores: exped.resumenPorVendedor(filas) });
  } catch (e) { console.error('❌ GET /expedientes-moto', e); res.status(500).json({ success: false, message: 'No se pudieron obtener los expedientes.' }); }
});

// POST /expedientes-moto/:cv/verificar  { ok: true } | { ok: false, observacion } → visto bueno de la jefatura
app.post('/expedientes-moto/:cv/verificar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const v = await ventaMoto(req.params.cv, sqlDe(req));
    if (!v) return res.status(404).json({ success: false, message: 'Esa venta de moto no existe.' });
    const c = exped.cambioDelJefe(v, req.body, ahoraLima().ts, quienSoy(req));
    if (c.error) return res.status(400).json({ success: false, message: c.error });
    await guardarExpediente(v.codigo_cv, c.set, quienSoy(req));
    res.json({ success: true, fila: exped.aFila(await ventaMoto(req.params.cv, sqlDe(req)), ahoraLima().ts.slice(0, 10)) });
  } catch (e) { console.error('❌ POST /expedientes-moto/:cv/verificar', e); res.status(500).json({ success: false, message: 'No se pudo guardar.' }); }
});

// ── Publicaciones en Market Place (Realzza) ─────────────────────────────────
// 2 al día por asesor, con captura como constancia (reglas en _publicaciones.js). La captura va al
// bucket privado (igual que las fotos del supervisor); se ve con URL firmada temporal.
let pubSchemaOk = false;
async function ensurePublicacionesSchema() {
  if (pubSchemaOk) return;
  await pgPool.query(`CREATE TABLE IF NOT EXISTS publicaciones_mp (
    id bigserial PRIMARY KEY, fecha date NOT NULL, asesor text NOT NULL, tienda text, foto text NOT NULL,
    hash text NOT NULL, enlace text, archivo_en text, subido_en timestamp NOT NULL,
    estado text NOT NULL DEFAULT 'PENDIENTE', motivo text, revisado_por text, revisado_en timestamp);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_pubmp_hash ON publicaciones_mp (hash);
    CREATE INDEX IF NOT EXISTS ix_pubmp_fecha ON publicaciones_mp (fecha, asesor);`);
  pubSchemaOk = true;
}
const PUB_COLS = `id, fecha::text AS fecha, asesor, tienda, foto, enlace, archivo_en,
  to_char(subido_en, 'YYYY-MM-DD HH24:MI:SS') AS subido_en, estado, motivo, revisado_por,
  to_char(revisado_en, 'YYYY-MM-DD HH24:MI') AS revisado_en`;
async function publicacionMp(id) {
  if (!/^\d{1,15}$/.test(String(id || ''))) return null;
  await ensurePublicacionesSchema();
  return (await pgPool.query(`SELECT ${PUB_COLS} FROM publicaciones_mp WHERE id = $1`, [String(id)])).rows[0] || null;
}
const conFoto = async (filas, hoy) => Promise.all(filas.map(async r => ({ ...pubmp.aFila(r, hoy), foto: await urlFirmada(r.foto) })));
// Tienda del asesor según el CAP (activo, Realzza); si no figura, la de su usuario.
async function tiendaDeAsesor(asesor, sedeUsuario) {
  const { rows } = await pgPool.query(`SELECT sede FROM cap_asesores WHERE UPPER(regexp_replace(TRIM(vendedor), '\\s+', ' ', 'g')) = $1
    AND UPPER(TRIM(estado)) = 'ACTIVO' AND sede ILIKE 'REALZZA%' ORDER BY id DESC LIMIT 1`, [asesor]);
  return pubmp.tiendaDeSede(rows[0]?.sede || sedeUsuario);
}

// GET /publicaciones-mp/mias → las del asesor de la sesión de los últimos 7 días
app.get('/publicaciones-mp/mias', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const hoy = hoyLimaIso(), asesor = vendedorDeSesion(req).replace(/\s+/g, ' ');
  const base = { hoy, desde: pubmp.DESDE, meta: pubmp.META_DIA, vistaPrevia: false };
  if (!asesor) return res.json({ ...base, rows: [] });
  try {
    await ensurePublicacionesSchema();
    if (hoy < pubmp.DESDE && pubmp.VISTA_PREVIA.length) base.vistaPrevia = pubmp.VISTA_PREVIA.includes(await tiendaDeAsesor(asesor, req.usuario?.sede));
    const { rows } = await pgPool.query(`SELECT ${PUB_COLS} FROM publicaciones_mp
      WHERE asesor = $1 AND fecha >= $2::date - 6 ORDER BY fecha DESC, id`, [asesor, hoy]);
    res.json({ ...base, rows: await conFoto(rows, hoy) });
  } catch (e) { console.error('❌ GET /publicaciones-mp/mias', e); res.status(500).json({ success: false, message: 'No se pudieron obtener tus publicaciones.' }); }
});

// POST /publicaciones-mp { foto: data:image/...;base64, enlace?, archivo_en? } → sube la captura de HOY
app.post('/publicaciones-mp', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const asesor = vendedorDeSesion(req).replace(/\s+/g, ' ');
  if (!asesor) return res.status(400).json({ success: false, message: 'Tu usuario no está vinculado a un asesor.' });
  if (fueraDeHorarioRegistro(req.usuario)) return res.status(403).json({ success: false, fueraDeHorario: true, message: 'Desde las 9:00 p. m. ya no se registran publicaciones.' });
  const b = req.body || {};
  if (!esFotoNueva(b.foto)) return res.status(400).json({ success: false, message: 'Adjunta la captura de la publicación (imagen).' });
  const bytes = Buffer.from(String(b.foto).split(',')[1] || '', 'base64');
  if (bytes.length < 2000) return res.status(400).json({ success: false, message: 'La imagen no se pudo leer.' });
  if (bytes.length > 6 * 1024 * 1024) return res.status(413).json({ success: false, message: 'La imagen es demasiado grande.' });
  const enlace = String(b.enlace || '').trim();
  if (enlace && !pubmp.esEnlace(enlace)) return res.status(400).json({ success: false, message: 'El enlace no es válido (debe empezar con http).' });
  const archivoEn = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(String(b.archivo_en || '')) ? String(b.archivo_en) : null;
  try {
    await ensurePublicacionesSchema();
    const ahora = ahoraLima().ts, hoy = ahora.slice(0, 10);
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const rep = await pgPool.query('SELECT asesor, fecha::text AS fecha FROM publicaciones_mp WHERE hash = $1', [hash]);
    if (rep.rows.length) return res.status(409).json({ success: false, message: 'Esa captura ya se subió antes. Sube la captura de una publicación nueva.' });
    const delDia = (await pgPool.query('SELECT estado FROM publicaciones_mp WHERE asesor = $1 AND fecha = $2', [asesor, hoy])).rows;
    const p = pubmp.puedeSubir(delDia);
    if (p.error) return res.status(400).json({ success: false, message: p.error });
    const tienda = await tiendaDeAsesor(asesor, req.usuario?.sede);
    const ruta = await subirFoto(b.foto, `publicaciones-mp/${hoy}`, crypto.randomUUID());
    const { rows } = await pgPool.query(`INSERT INTO publicaciones_mp (fecha, asesor, tienda, foto, hash, enlace, archivo_en, subido_en)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${PUB_COLS}`, [hoy, asesor, tienda, ruta, hash, enlace || null, archivoEn, ahora]);
    res.json({ success: true, fila: (await conFoto(rows, hoy))[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ success: false, message: 'Esa captura ya se subió antes.' });
    console.error('❌ POST /publicaciones-mp', e); res.status(500).json({ success: false, message: 'No se pudo subir la captura.' });
  }
});

// DELETE /publicaciones-mp/:id → el asesor quita una suya PENDIENTE de hoy (se equivocó de imagen)
app.delete('/publicaciones-mp/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const r = await publicacionMp(req.params.id);
    if (!r) return res.status(404).json({ success: false, message: 'Esa publicación no existe.' });
    if (r.estado !== pubmp.ESTADOS.PEND || r.fecha !== hoyLimaIso()) return res.status(400).json({ success: false, message: 'Solo puedes quitar una captura de hoy que tu jefe aún no revisó.' });
    await pgPool.query('DELETE FROM publicaciones_mp WHERE id = $1', [r.id]);
    if (storageOn() && esRutaFoto(r.foto)) {
      fetch(`${SB_URL}/storage/v1/object/${FOTOS_BUCKET}/${r.foto}`, { method: 'DELETE', headers: sbHeaders() }).catch(() => {});
    }
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /publicaciones-mp/:id', e); res.status(500).json({ success: false, message: 'No se pudo quitar.' }); }
});

// GET /publicaciones-mp?fecha= → jefatura: las del día + las pendientes de días anteriores (31 días) + equipo del día
app.get('/publicaciones-mp', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const hoy = hoyLimaIso();
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.fecha || '')) && req.query.fecha <= hoy ? String(req.query.fecha) : hoy;
  try {
    await ensurePublicacionesSchema();
    const [filas, cap] = await Promise.all([
      pgPool.query(`SELECT ${PUB_COLS} FROM publicaciones_mp WHERE fecha = $1
        OR (estado = 'PENDIENTE' AND fecha < $1 AND fecha >= $1::date - 31) ORDER BY fecha, asesor, id`, [fecha]),
      pgPool.query(`SELECT DISTINCT ON (1) UPPER(regexp_replace(TRIM(vendedor), '\\s+', ' ', 'g')) AS asesor, sede
        FROM cap_asesores WHERE UPPER(TRIM(estado)) = 'ACTIVO' AND sede ILIKE 'REALZZA%' ORDER BY 1, id DESC`),
    ]);
    const rows = await conFoto(filas.rows, hoy);
    const roster = cap.rows.filter(a => !panel.FUERA_DEL_PANEL.includes(a.asesor)).map(a => ({ asesor: a.asesor, tienda: pubmp.tiendaDeSede(a.sede) }));
    res.json({ hoy, fecha, desde: pubmp.DESDE, meta: pubmp.META_DIA, motivos: pubmp.MOTIVOS, rows,
      equipo: pubmp.resumenDia(roster, rows.filter(r => r.fecha === fecha)) });
  } catch (e) { console.error('❌ GET /publicaciones-mp', e); res.status(500).json({ success: false, message: 'No se pudieron obtener las publicaciones.' }); }
});

// POST /publicaciones-mp/:id/revisar { ok: true } | { ok: false, motivo } | { deshacer: true } → jefatura
app.post('/publicaciones-mp/:id/revisar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const r = await publicacionMp(req.params.id);
    const c = pubmp.revision(r, req.body, ahoraLima().ts, quienSoy(req));
    if (c.error) return res.status(r ? 400 : 404).json({ success: false, message: c.error });
    const { rows } = await pgPool.query(`UPDATE publicaciones_mp SET estado = $2, motivo = $3, revisado_por = $4, revisado_en = $5
      WHERE id = $1 RETURNING ${PUB_COLS}`, [r.id, c.set.estado, c.set.motivo, c.set.revisado_por, c.set.revisado_en]);
    res.json({ success: true, fila: (await conFoto(rows, hoyLimaIso()))[0] });
  } catch (e) { console.error('❌ POST /publicaciones-mp/:id/revisar', e); res.status(500).json({ success: false, message: 'No se pudo guardar.' }); }
});

// ── Recordatorios EN VIVO (Server-Sent Events) ──────────────────────────────
// El panel del asesor deja abierta una conexión y aquí se le empuja el recordatorio
// apenas Pulso lo crea (≈ 3 s), en vez de esperar a la próxima consulta. Un solo
// SELECT cada 3 s para TODOS los conectados, y solo mientras haya alguien conectado.
// Mantener la conexión cuesta un "ping" de pocos bytes cada 25 s.
const suscriptoresRec = new Map();   // asesor → Set(res)
let ultimoIdRec = null;
let timerRec = null;

async function revisarRecordatoriosNuevos() {
  if (!suscriptoresRec.size) { clearInterval(timerRec); timerRec = null; ultimoIdRec = null; return; }
  try {
    if (ultimoIdRec === null) {
      const { rows } = await pgPool.query('SELECT COALESCE(MAX(id), 0) AS m FROM pulso_recordatorios');
      ultimoIdRec = Number(rows[0].m);
      return;
    }
    const { rows } = await pgPool.query(
      `SELECT id, asesor, titulo, mensaje, detalle, origen, creado_en
         FROM pulso_recordatorios WHERE id > $1 ORDER BY id LIMIT 200`, [ultimoIdRec]);
    for (const r of rows) {
      ultimoIdRec = Math.max(ultimoIdRec, Number(r.id));
      const conexiones = suscriptoresRec.get(r.asesor);
      if (!conexiones) continue;
      const { asesor, ...dato } = r;
      const evento = `event: recordatorio\ndata: ${JSON.stringify(dato)}\n\n`;
      for (const res of conexiones) res.write(evento);
    }
  } catch (e) {
    if (e.code !== '42P01') console.error('⚠️ recordatorios en vivo:', e.message);
  }
}

// GET /recordatorios/stream → conexión abierta (text/event-stream) del asesor logueado
app.get('/recordatorios/stream', (req, res) => {
  const vendedor = vendedorDeSesion(req);
  if (!pgPool || !vendedor) return res.status(400).json({ success: false, message: 'Solo para asesores.' });

  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',   // no-transform: compression() no lo comprime (no lo retiene)
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 5000\n\n');

  if (!suscriptoresRec.has(vendedor)) suscriptoresRec.set(vendedor, new Set());
  const conexiones = suscriptoresRec.get(vendedor);
  // Máximo 3 pestañas por asesor: la más antigua se cierra
  if (conexiones.size >= 3) { const vieja = conexiones.values().next().value; conexiones.delete(vieja); vieja.end(); }
  conexiones.add(res);
  if (!timerRec) { ultimoIdRec = null; revisarRecordatoriosNuevos(); timerRec = setInterval(revisarRecordatoriosNuevos, 3000); }

  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  // Cuando vence la sesión (JWT de 12 h) se corta; el panel ya no tiene token válido
  const msHastaVencer = req.usuario?.exp ? req.usuario.exp * 1000 - Date.now() : 0;
  const fin = msHastaVencer > 0 ? setTimeout(() => res.end(), Math.min(msHastaVencer, 2147483000)) : null;

  req.on('close', () => {
    clearInterval(ping);
    if (fin) clearTimeout(fin);
    conexiones.delete(res);
    if (!conexiones.size) suscriptoresRec.delete(vendedor);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 📈 CARTERAS DE PISO POR MES (Tendencia de Cartera). Se guarda solo lo que usa el
// cálculo de Avance de Cartera: DNI, asesor, sede (ZONA tal cual), tipo de cliente y
// teléfonos. Subir de nuevo un mes REEMPLAZA su cartera.
// ═════════════════════════════════════════════════════════════════════════════
let carteraPisoLista = false;
async function ensureCarteraPisoSchema() {
  if (!pgPool || carteraPisoLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cartera_piso_mes (
      anio INTEGER NOT NULL,
      mes INTEGER NOT NULL,
      archivo TEXT,
      filas INTEGER NOT NULL DEFAULT 0,
      subido_por TEXT,
      subido_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (anio, mes)
    );
    CREATE TABLE IF NOT EXISTS cartera_piso_cli (
      id BIGSERIAL PRIMARY KEY,
      anio INTEGER NOT NULL,
      mes INTEGER NOT NULL,
      dni TEXT,
      asesor TEXT,
      sede TEXT,
      tipo_cliente TEXT,
      telefonos TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_cartera_piso_cli_mes ON cartera_piso_cli (anio, mes);
    -- Bancarización y edad de la base asignada: Generación de Base las usa como histórico
    -- para los clientes que no vienen en la consulta masiva.
    ALTER TABLE cartera_piso_cli ADD COLUMN IF NOT EXISTS bancarizado TEXT;
    ALTER TABLE cartera_piso_cli ADD COLUMN IF NOT EXISTS edad INTEGER;
  `);
  carteraPisoLista = true;
}

// GET /cartera-piso/meses → meses guardados (sin las filas).
app.get('/cartera-piso/meses', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCarteraPisoSchema();
    const { rows } = await pgPool.query(
      `SELECT anio, mes, archivo, filas, subido_por AS "subidoPor", subido_en AS "subidoEn"
       FROM cartera_piso_mes ORDER BY anio, mes`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cartera-piso/meses:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /cartera-piso/:anio/:mes → filas de la cartera de ese mes.
app.get('/cartera-piso/:anio/:mes', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCarteraPisoSchema();
    const anio = parseInt(req.params.anio, 10), mes = parseInt(req.params.mes, 10);
    const { rows } = await pgPool.query(
      `SELECT dni, asesor, sede, tipo_cliente AS "tipoCliente", telefonos
       FROM cartera_piso_cli WHERE anio = $1 AND mes = $2 ORDER BY id`, [anio, mes]);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cartera-piso/:anio/:mes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /cartera-piso/:anio/:mes — reemplaza la cartera del mes.
// Body: { archivo, clientes: [{ dni, asesor, sede, tipoCliente, telefonos, bancarizado?, edad? }] }
app.put('/cartera-piso/:anio/:mes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const anio = parseInt(req.params.anio, 10), mes = parseInt(req.params.mes, 10);
  const clientes = Array.isArray(req.body?.clientes) ? req.body.clientes : [];
  if (!anio || !mes || mes < 1 || mes > 12) return res.status(400).json({ success: false, message: 'Mes inválido.' });
  if (!clientes.length) return res.status(400).json({ success: false, message: 'La cartera no tiene filas.' });
  const client = await pgPool.connect();
  try {
    await ensureCarteraPisoSchema();
    const t = (v) => { const s = String(v ?? '').trim(); return s || null; };
    await client.query('BEGIN');
    // Si se vuelve a guardar la MISMA cartera, no se borra y reinserta todo (ahorra Disk IO
    // de Supabase): solo se actualiza la cabecera del mes.
    const edad = (v) => { const n = parseInt(String(v ?? '').replace(/\D/g, ''), 10); return n > 0 && n < 120 ? n : null; };
    const nuevas = clientes.map(c => [t(c.dni), t(c.asesor), t(c.sede), t(c.tipoCliente), t(c.telefonos),
      t(c.bancarizado), edad(c.edad)].join('\u0001'));
    const { rows: previas } = await client.query(
      `SELECT dni, asesor, sede, tipo_cliente, telefonos, bancarizado, edad FROM cartera_piso_cli
       WHERE anio = $1 AND mes = $2 ORDER BY id`, [anio, mes]);
    const igual = previas.length === nuevas.length &&
      previas.every((r, i) => [r.dni, r.asesor, r.sede, r.tipo_cliente, r.telefonos, r.bancarizado, r.edad].join('\u0001') === nuevas[i]);
    if (!igual) await client.query('DELETE FROM cartera_piso_cli WHERE anio = $1 AND mes = $2', [anio, mes]);
    const CHUNK = 2000;
    for (let i = 0; !igual && i < clientes.length; i += CHUNK) {
      const ch = clientes.slice(i, i + CHUNK);
      await client.query(
        `INSERT INTO cartera_piso_cli (anio, mes, dni, asesor, sede, tipo_cliente, telefonos, bancarizado, edad)
         SELECT $1, $2, * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::int[])`,
        [anio, mes, ch.map(c => t(c.dni)), ch.map(c => t(c.asesor)), ch.map(c => t(c.sede)),
         ch.map(c => t(c.tipoCliente)), ch.map(c => t(c.telefonos)), ch.map(c => t(c.bancarizado)), ch.map(c => edad(c.edad))]);
    }
    const subidoPor = (req.usuario && (req.usuario.nombre || req.usuario.usuario)) || null;
    await client.query(
      `INSERT INTO cartera_piso_mes (anio, mes, archivo, filas, subido_por, subido_en) VALUES ($1,$2,$3,$4,$5, now())
       ON CONFLICT (anio, mes) DO UPDATE SET archivo = $3, filas = $4, subido_por = $5, subido_en = now()`,
      [anio, mes, t(req.body?.archivo), clientes.length, subidoPor]);
    await client.query('COMMIT');
    res.json({ success: true, filas: clientes.length });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('❌ PUT /cartera-piso:', e);
    res.status(500).json({ success: false, message: 'No se pudo guardar la cartera.' });
  } finally { client.release(); }
});

// DELETE /cartera-piso/:anio/:mes — quita la cartera guardada de ese mes.
app.delete('/cartera-piso/:anio/:mes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCarteraPisoSchema();
    const anio = parseInt(req.params.anio, 10), mes = parseInt(req.params.mes, 10);
    await pgPool.query('DELETE FROM cartera_piso_cli WHERE anio = $1 AND mes = $2', [anio, mes]);
    await pgPool.query('DELETE FROM cartera_piso_mes WHERE anio = $1 AND mes = $2', [anio, mes]);
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /cartera-piso:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Health ───────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({
  ok: true, service: 'gestion-service', db: !!pgPool, ts: new Date().toISOString(),
}));

// ─────────────────────────────────────────────────────────────────────────────
// 📲 NOTIFICACIONES PUSH — cronograma diario de reportes de las jefaturas Realzza
// El SERVIDOR manda el aviso a cada hora de corte (hora Lima), así el celular suena
// aunque la pantalla esté bloqueada, el navegador cerrado o la sesión vencida.
// Claves VAPID: env VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY, o se generan una vez y se
// guardan en la tabla push_config. Cada envío se "reclama" en push_envios (fecha, corte)
// para que dos instancias (Render + Docker local) nunca manden el mismo aviso dos veces.
// ─────────────────────────────────────────────────────────────────────────────
const webpush = require('web-push');
const PUSH_CORTES = [
  { id: 'apertura', hora: '09:00', titulo: 'Apertura de tienda', cuerpo: '4 reportes: foto de apertura, CAP de tienda, reunión con el equipo / inventario y gestión de Kommo (chats/leads pendientes).', tiendas: ['REALZZA', 'REALZZA PIURA'] },
  { id: 'apertura-lima', hora: '10:00', titulo: 'Apertura de tienda', cuerpo: '4 reportes: foto de apertura, CAP de tienda, reunión con el equipo / inventario y gestión de Kommo (chats/leads pendientes).', tiendas: ['REALZZA LIMA'], aviso: 'apertura' },
  // Video de exhibición: Chiclayo y Piura a las 11:00, Lima a las 11:30 (solo a quien ve Lima).
  { id: 'h11', hora: '11:00', titulo: '11:00 a. m. · Video de exhibición', cuerpo: 'Envía el video de exhibición de la tienda (Chiclayo y Piura).', tiendas: ['REALZZA', 'REALZZA PIURA'] },
  { id: 'h11-lima', hora: '11:30', titulo: '11:30 a. m. · Video de exhibición', cuerpo: 'Envía el video de exhibición de la tienda (Lima).', tiendas: ['REALZZA LIMA'], aviso: 'h11' },
  { id: 'h12', hora: '12:00', titulo: '12:00 p. m. · Primer corte operativo', cuerpo: '5 reportes: gestión de Kommo, registro de llamadas, Marketplace, Kommo y avance de ventas.' },
  { id: 'h15', hora: '15:00', titulo: '3:00 p. m. · Corte de mitad de tarde', cuerpo: '5 reportes: gestión de Kommo, registro de llamadas, Marketplace, Kommo y avance de ventas.' },
  { id: 'h17', hora: '17:00', titulo: '5:00 p. m. · Corte previo al cierre + LIVE', cuerpo: '6 reportes: los 5 de siempre + transmisión LIVE por asesor (con constancia).' },
  { id: 'h19', hora: '19:00', titulo: '7:00 p. m. · Último corte operativo', cuerpo: '5 reportes: gestión de Kommo, registro de llamadas, Marketplace, Kommo y avance de ventas.' },
  { id: 'h20', hora: '20:00', titulo: '8:00 p. m. · Cierre del día', cuerpo: '3 reportes: foto de salida de cierre de tienda, cierre de las ventas del día y plantilla de cierre completa.' },
];
const PUSH_FALTA_CIERRE = '20:30';
let pushListo = false;
let vapidPublica = '';

async function ensurePush() {
  if (!pgPool) throw new Error('Base de datos no configurada.');
  if (pushListo) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS push_config (clave TEXT PRIMARY KEY, valor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS push_suscripciones (
      id BIGSERIAL PRIMARY KEY,
      endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      usuario TEXT, nombre TEXT, rol TEXT, tiendas TEXT[], user_agent TEXT,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(), ultimo_envio TIMESTAMPTZ, fallos INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS push_envios (
      fecha DATE NOT NULL, corte TEXT NOT NULL, enviados INTEGER, creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (fecha, corte)
    );
  `);
  let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) {
    const { rows } = await pgPool.query(`SELECT clave, valor FROM push_config WHERE clave IN ('vapid_publica','vapid_privada')`);
    const m = Object.fromEntries(rows.map(r => [r.clave, r.valor]));
    if (m.vapid_publica && m.vapid_privada) { pub = m.vapid_publica; priv = m.vapid_privada; }
    else {
      const k = webpush.generateVAPIDKeys();
      await pgPool.query(`INSERT INTO push_config (clave, valor) VALUES ('vapid_publica',$1),('vapid_privada',$2) ON CONFLICT (clave) DO NOTHING`, [k.publicKey, k.privateKey]);
      const r2 = await pgPool.query(`SELECT clave, valor FROM push_config WHERE clave IN ('vapid_publica','vapid_privada')`);
      const m2 = Object.fromEntries(r2.rows.map(r => [r.clave, r.valor]));
      pub = m2.vapid_publica; priv = m2.vapid_privada;
    }
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:soporte@leoncito.local', pub, priv);
  vapidPublica = pub;
  pushListo = true;
}

// Tiendas Realzza de un usuario (según sus sedes del token). Sin sede Realzza propia → las 3.
function tiendasDeUsuario(u) {
  const sedes = [].concat(u?.sedes || [], u?.sede || []).map(x => String(x || '').toLowerCase());
  const t = new Set();
  sedes.forEach(x => {
    if (!x.includes('realzza')) return;
    if (x.includes('piura')) t.add('REALZZA PIURA');
    else if (x.includes('lima')) t.add('REALZZA LIMA');
    else t.add('REALZZA');
  });
  return t.size ? [...t] : ['REALZZA', 'REALZZA PIURA', 'REALZZA LIMA'];
}
const NOMBRE_TIENDA = { 'REALZZA': 'Chiclayo', 'REALZZA PIURA': 'Piura', 'REALZZA LIMA': 'Lima' };

/** Manda un aviso a una suscripción; si el navegador la dio de baja (404/410), se borra. */
async function enviarPush(sub, payload) {
  if (!esDestinoPush(sub.endpoint)) return false;
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
    await pgPool.query('UPDATE push_suscripciones SET ultimo_envio = now(), fallos = 0 WHERE id = $1', [sub.id]);
    return true;
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) await pgPool.query('DELETE FROM push_suscripciones WHERE id = $1', [sub.id]);
    else await pgPool.query('UPDATE push_suscripciones SET fallos = fallos + 1 WHERE id = $1', [sub.id]);
    console.warn('⚠️ push', e.statusCode || e.message);
    return false;
  }
}

// GET /push/clave-publica
app.get('/push/clave-publica', async (_req, res) => {
  try { await ensurePush(); res.json({ clave: vapidPublica }); }
  catch (e) { console.error('❌ GET /push/clave-publica', e); res.status(500).json({ success: false, message: 'Push no disponible.' }); }
});

// POST /push/suscribir  { subscription: { endpoint, keys: { p256dh, auth } } }
app.post('/push/suscribir', async (req, res) => {
  try {
    await ensurePush();
    const sub = req.body?.subscription || req.body || {};
    if (!esDestinoPush(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return res.status(400).json({ success: false, message: 'Suscripción inválida.' });
    const u = req.usuario || {};
    await pgPool.query(`
      INSERT INTO push_suscripciones (endpoint, p256dh, auth, usuario, nombre, rol, tiendas, user_agent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, usuario = EXCLUDED.usuario,
        nombre = EXCLUDED.nombre, rol = EXCLUDED.rol, tiendas = EXCLUDED.tiendas, user_agent = EXCLUDED.user_agent, fallos = 0`,
      [sub.endpoint, sub.keys.p256dh, sub.keys.auth, u.usuario || null, u.nombre || null, u.rol || null,
       tiendasDeUsuario(u), String(req.headers['user-agent'] || '').slice(0, 300)]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /push/suscribir', e); res.status(500).json({ success: false, message: 'No se pudo activar los avisos.' }); }
});

// POST /push/desuscribir { endpoint }
app.post('/push/desuscribir', async (req, res) => {
  try {
    await ensurePush();
    if (req.body?.endpoint) await pgPool.query('DELETE FROM push_suscripciones WHERE endpoint = $1', [req.body.endpoint]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /push/desuscribir', e); res.status(500).json({ success: false }); }
});

// POST /push/prueba { endpoint } — aviso de prueba a ESTE dispositivo.
app.post('/push/prueba', async (req, res) => {
  try {
    await ensurePush();
    const { rows } = await pgPool.query('SELECT * FROM push_suscripciones WHERE endpoint = $1', [req.body?.endpoint || '']);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Este dispositivo no tiene los avisos activados.' });
    const ok = await enviarPush(rows[0], { title: '🔔 Prueba de aviso', body: 'Así te llegarán los recordatorios del cronograma de reportes.', tag: 'prueba', url: '/?aviso=panel' });
    res.json({ success: ok, message: ok ? 'Aviso enviado.' : 'No se pudo enviar el aviso.' });
  } catch (e) { console.error('❌ POST /push/prueba', e); res.status(500).json({ success: false, message: 'No se pudo enviar la prueba.' }); }
});

// GET /push/suscripciones — quiénes tienen activados los avisos (para el admin).
app.get('/push/suscripciones', async (_req, res) => {
  try {
    await ensurePush();
    const { rows } = await pgPool.query(`SELECT id, usuario, nombre, rol, tiendas, user_agent, creado_en, ultimo_envio, fallos
      FROM push_suscripciones ORDER BY nombre NULLS LAST, creado_en`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /push/suscripciones', e); res.status(500).json({ success: false }); }
});

/** Reclama un envío del día (true solo para la primera instancia que lo pide). */
async function reclamarEnvio(fecha, corte) {
  const r = await pgPool.query(`INSERT INTO push_envios (fecha, corte) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING corte`, [fecha, corte]);
  return r.rowCount > 0;
}

async function revisarCortesPush() {
  if (!pgPool || process.env.PUSH_SCHEDULER === 'off') return;
  try {
    await ensurePush();
    const t = ahoraLima();                      // { ts: 'aaaa-mm-dd HH:MM:SS', ... }
    const fecha = t.ts.slice(0, 10);
    if (ruge.FERIADOS.includes(fecha)) return;   // feriado: no se mide, no hay avisos
    const [hh, mm] = t.ts.slice(11, 16).split(':').map(Number);
    const ahora = hh * 60 + mm;
    const min = (h) => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
    // Ventana de 5 min por si el servidor estaba reiniciando justo a la hora.
    for (const c of PUSH_CORTES) {
      const d = ahora - min(c.hora);
      if (d < 0 || d >= 5) continue;
      if (!(await reclamarEnvio(fecha, c.id))) continue;
      const { rows } = await pgPool.query('SELECT * FROM push_suscripciones');
      let n = 0;
      for (const sub of rows) {
        // Cortes con hora distinta por tienda: solo a quien tiene alguna de esas tiendas.
        if (c.tiendas && !(sub.tiendas || []).some(x => c.tiendas.includes(x))) continue;
        if (await enviarPush(sub, { title: `⏰ ${c.titulo}`, body: c.cuerpo, tag: 'crono-' + c.id, url: `/?aviso=${c.aviso || c.id}` })) n++;
      }
      await pgPool.query('UPDATE push_envios SET enviados = $3 WHERE fecha = $1 AND corte = $2', [fecha, c.id, n]);
      console.log(`📲 push ${c.id} ${fecha}: ${n}/${rows.length}`);
    }
    // 8:30 p.m.: a quien le falte guardar la plantilla de cierre de alguna de sus tiendas.
    const d = ahora - min(PUSH_FALTA_CIERRE);
    if (d >= 0 && d < 5 && await reclamarEnvio(fecha, 'falta-cierre')) {
      await ensureCierreDiarioSchema();
      const hechos = new Set((await pgPool.query('SELECT tienda FROM cierre_diario_realzza WHERE fecha = $1', [fecha])).rows.map(r => r.tienda));
      const { rows } = await pgPool.query('SELECT * FROM push_suscripciones');
      let n = 0;
      for (const sub of rows) {
        const faltan = (sub.tiendas || []).filter(x => !hechos.has(x));
        if (!faltan.length) continue;
        const nombres = faltan.map(x => NOMBRE_TIENDA[x] || x).join(', ');
        if (await enviarPush(sub, { title: '⚠️ Falta la plantilla de cierre', body: `Todavía no se guarda el cierre de hoy: ${nombres}.`, tag: 'crono-falta-cierre', url: '/?aviso=h20' })) n++;
      }
      await pgPool.query('UPDATE push_envios SET enviados = $3 WHERE fecha = $1 AND corte = $2', [fecha, 'falta-cierre', n]);
    }
  } catch (e) { console.error('❌ revisarCortesPush', e.message); }
}
setTimeout(revisarCortesPush, 15000);
setInterval(revisarCortesPush, 60000);


// ─────────────────────────────────────────────────────────────────────────────
// 🎯 EVALUACIÓN Y PLAN DE DESARROLLO POR VENDEDOR — Realzza (Chiclayo/Piura/Lima)
// · eval_vendedor: 1 evaluación MENSUAL por vendedor (5 variables 1-5 + diagnóstico +
//   plan de acción + compromiso de motos). Upsert por (anio, mes, vendedor).
// · eval_soporte: bitácora DIARIA del jefe de tienda (seguimiento/coaching al vendedor).
// Las motos (estado EN FOCO / FUERA DE FOCO) las calcula /ventas/ventas-realzza/motos-vendedor.
// Solo jefaturas (cualquier rol ≠ vendedor); quién registra sale del token.
// ─────────────────────────────────────────────────────────────────────────────
const EV_VARIABLES = ['conocimiento_producto', 'financiamiento', 'tecnica_cierre', 'manejo_objeciones', 'productividad_embudo'];
let evSchemaLista = false;
async function ensureEvalSchema() {
  if (!pgPool || evSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS eval_vendedor (
      id BIGSERIAL PRIMARY KEY,
      anio INTEGER NOT NULL, mes INTEGER NOT NULL,
      tienda TEXT, vendedor TEXT NOT NULL,
      conocimiento_producto SMALLINT, tecnica_cierre SMALLINT, manejo_objeciones SMALLINT, productividad_embudo SMALLINT,
      diagnostico TEXT, plan_accion TEXT, compromiso_motos INTEGER, motos_al_evaluar INTEGER,
      evaluado_por TEXT, creado_en TIMESTAMPTZ NOT NULL DEFAULT now(), actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (anio, mes, vendedor)
    );
    ALTER TABLE eval_vendedor ADD COLUMN IF NOT EXISTS financiamiento SMALLINT;
    CREATE TABLE IF NOT EXISTS eval_soporte (
      id BIGSERIAL PRIMARY KEY,
      fecha DATE NOT NULL,
      tienda TEXT, vendedor TEXT NOT NULL,
      tipo_accion TEXT, variable TEXT, detalle TEXT, compromiso TEXT,
      registrado_por TEXT, creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_eval_soporte_vend ON eval_soporte (vendedor, fecha);
  `);
  evSchemaLista = true;
}
const evNombre = (v) => String(v || '').trim().toUpperCase().replace(/\s+/g, ' ');
const evQuien = (req) => (req.usuario && (req.usuario.nombre || req.usuario.usuario)) || null;
const evEsVendedor = (req) => String(req.usuario?.rol || '').toLowerCase() === 'vendedor';
const evNota = (v) => { const n = parseInt(v, 10); return n >= 1 && n <= 5 ? n : null; };

// GET /eval-vendedor?anio=&mes=  → evaluaciones del mes + resumen de bitácora + embudo por asesor
app.get('/eval-vendedor', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    await ensureEvalSchema();
    await ensureGestionKommoSchema();
    const hoy = new Date();
    const anio = parseInt(req.query.anio, 10) || hoy.getFullYear();
    const mes = parseInt(req.query.mes, 10) || (hoy.getMonth() + 1);
    const ev = await pgPool.query(`SELECT * FROM eval_vendedor WHERE anio = $1 AND mes = $2`, [anio, mes]);
    // Bitácora: última anotación (de cualquier fecha) + cuántas en el mes.
    const sp = await pgPool.query(`
      SELECT vendedor, to_char(MAX(fecha),'YYYY-MM-DD') AS ultima,
             COUNT(*) FILTER (WHERE fecha >= make_date($1,$2,1) AND fecha < make_date($1,$2,1) + interval '1 month')::int AS n_mes
      FROM eval_soporte GROUP BY vendedor`, [anio, mes]);
    // Embudo del mes por asesor (referencia para la variable 4).
    const km = await pgPool.query(`
      SELECT UPPER(TRIM(asesor)) AS vendedor,
        COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(market_place,''))) NOT IN ('SI','SÍ'))::int AS kommo,
        COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(market_place,''))) IN ('SI','SÍ'))::int AS mp,
        COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(resultado_gestion,''))) = 'INTERESADO')::int AS interesados,
        COUNT(DISTINCT marca_temporal::date)::int AS dias_activos
      FROM gestion_kommo
      WHERE UPPER(COALESCE(canal,'')) = 'REALZZA'
        AND marca_temporal >= make_date($1,$2,1) AND marca_temporal < make_date($1,$2,1) + interval '1 month'
      GROUP BY 1`, [anio, mes]);
    let gr = { rows: [] };
    try {
      gr = await pgPool.query(`
        SELECT UPPER(TRIM(asesor_realzza)) AS vendedor, COUNT(*)::int AS llamadas
        FROM gestion_realzza
        WHERE marca_temporal >= make_date($1,$2,1) AND marca_temporal < make_date($1,$2,1) + interval '1 month'
        GROUP BY 1`, [anio, mes]);
    } catch (_) { /* tabla aún no creada en este entorno */ }
    // Conversión REAL por DNI: clientes (DNI único) que el asesor marcó INTERESADO en el mes
    // y que compraron en Realzza (cualquier vendedor/producto) desde ese día hasta +31 días,
    // sin contar ventas anuladas dentro del mismo mes. Usa ix_ventas_docid_norm.
    const cv = await pgPool.query(`
      WITH ints AS (
        SELECT UPPER(TRIM(asesor)) AS vendedor, regexp_replace(dni_cliente,'\\D','','g') AS dni,
               MIN(marca_temporal::date) AS f
        FROM gestion_kommo
        WHERE UPPER(COALESCE(canal,'')) = 'REALZZA' AND UPPER(TRIM(COALESCE(resultado_gestion,''))) = 'INTERESADO'
          AND marca_temporal >= make_date($1,$2,1) AND marca_temporal < make_date($1,$2,1) + interval '1 month'
          AND length(regexp_replace(COALESCE(dni_cliente,''),'\\D','','g')) >= 8
        GROUP BY 1, 2
      )
      SELECT i.vendedor, COUNT(*)::int AS int_dni,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM ventas v
          WHERE regexp_replace(v.doc_identidad,'\\D','','g') = i.dni AND v.sede ILIKE '%REALZZA%'
            AND v.fecha_cv >= i.f AND v.fecha_cv <= i.f + 31
            AND NOT (UPPER(COALESCE(v.estado_venta,'')) ~ '(NOTA DE|INCAUTAC|ANULAD|ERROR DEL SISTEMA|MORAS MAL COBRADAS)'
                     AND v.anio_af = v.anio_cv AND v.mes_af = v.mes_cv)))::int AS compraron
      FROM ints i GROUP BY 1`, [anio, mes]);
    const embudo = {};
    for (const r of km.rows) embudo[r.vendedor] = { kommo: r.kommo, mp: r.mp, interesados: r.interesados, dias_activos: r.dias_activos, llamadas: 0, int_dni: 0, compraron: 0 };
    for (const r of gr.rows) (embudo[r.vendedor] = embudo[r.vendedor] || { kommo: 0, mp: 0, interesados: 0, dias_activos: 0, llamadas: 0, int_dni: 0, compraron: 0 }).llamadas = r.llamadas;
    for (const r of cv.rows) if (embudo[r.vendedor]) { embudo[r.vendedor].int_dni = r.int_dni; embudo[r.vendedor].compraron = r.compraron; }
    const soporte = {};
    for (const r of sp.rows) soporte[evNombre(r.vendedor)] = { ultima: r.ultima, n_mes: r.n_mes };
    res.json({ anio, mes, evaluaciones: ev.rows, soporte, embudo });
  } catch (e) { console.error('❌ GET /eval-vendedor', e); res.status(500).json({ success: false, message: 'No se pudieron obtener las evaluaciones.' }); }
});

// POST /eval-vendedor — guarda (o reemplaza) la evaluación mensual de un vendedor.
app.post('/eval-vendedor', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    await ensureEvalSchema();
    const b = req.body || {};
    const anio = parseInt(b.anio, 10), mes = parseInt(b.mes, 10);
    const vendedor = evNombre(b.vendedor);
    if (!anio || !(mes >= 1 && mes <= 12) || !vendedor) return res.status(400).json({ success: false, message: 'anio, mes y vendedor son obligatorios.' });
    const num = (v) => v === '' || v === null || v === undefined || isNaN(Number(v)) ? null : Math.round(Number(v));
    const cols = ['anio', 'mes', 'tienda', 'vendedor', ...EV_VARIABLES, 'diagnostico', 'plan_accion', 'compromiso_motos', 'motos_al_evaluar', 'evaluado_por'];
    const params = [anio, mes, String(b.tienda || '').trim().toUpperCase() || null, vendedor,
      ...EV_VARIABLES.map(k => evNota(b[k])),
      (b.diagnostico || '').toString().trim() || null, (b.plan_accion || '').toString().trim() || null,
      num(b.compromiso_motos), num(b.motos_al_evaluar), evQuien(req)];
    const ph = cols.map((_, i) => `$${i + 1}`).join(',');
    const upd = cols.slice(4).map(c => `${c} = EXCLUDED.${c}`).join(', ');
    const { rows } = await pgPool.query(`
      INSERT INTO eval_vendedor (${cols.join(',')}) VALUES (${ph})
      ON CONFLICT (anio, mes, vendedor) DO UPDATE SET tienda = EXCLUDED.tienda, ${upd}, actualizado_en = now()
      RETURNING *`, params);
    res.json({ success: true, evaluacion: rows[0] });
  } catch (e) { console.error('❌ POST /eval-vendedor', e); res.status(500).json({ success: false, message: 'No se pudo guardar la evaluación.' }); }
});

// ── Ruge Realzza: nota semanal del jefe (5 variables, 1 a 5) ──────────────────────
// La categoría del mes usa el PROMEDIO de las notas semanales; sin todas las semanas
// evaluadas queda "Pendiente". La semana se identifica por su lunes. Lo lee Pulso
// comercial (función pulso_ruge en Supabase). Comentario obligatorio en notas 1, 2 y 5.
const RUGE_VARS = ['conocimiento', 'financiamiento', 'cierre', 'objeciones', 'embudo'];
const lunesIso = (iso) => {
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
  if (isNaN(d)) return null;
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
const hoyLimaIso = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);

// GET /ruge/evaluaciones?desde=&hasta=&vendedor=  (por lunes de la semana)
app.get('/ruge/evaluaciones', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    const cond = []; const params = [];
    if (req.query.vendedor) { params.push(evNombre(req.query.vendedor)); cond.push(`UPPER(TRIM(vendedor)) = $${params.length}`); }
    if (req.query.desde) { params.push(lunesIso(req.query.desde)); cond.push(`semana >= $${params.length}`); }
    if (req.query.hasta) { params.push(String(req.query.hasta).slice(0, 10)); cond.push(`semana <= $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(`
      SELECT id, vendedor, to_char(semana,'YYYY-MM-DD') AS semana, tienda, ${RUGE_VARS.join(', ')}, comentarios,
             evaluador, actualizado_en,
             round((${RUGE_VARS.join(' + ')}) / 5.0, 2)::float AS nota
      FROM ruge_evaluaciones ${where} ORDER BY semana, vendedor LIMIT 3000`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /ruge/evaluaciones', e); res.status(500).json({ success: false, message: 'No se pudieron obtener las notas semanales.' }); }
});

// POST /ruge/evaluaciones — crea o actualiza la nota de una semana.
// Body: { vendedor, tienda, semana (cualquier día de la semana), conocimiento…embudo, comentarios: { var: texto } }
app.post('/ruge/evaluaciones', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    const b = req.body || {};
    const vendedor = evNombre(b.vendedor);
    const semana = lunesIso(b.semana || '');
    if (!vendedor || !semana) return res.status(400).json({ success: false, message: 'vendedor y semana son obligatorios.' });
    if (semana > hoyLimaIso()) return res.status(400).json({ success: false, message: 'No se puede evaluar una semana que aún no empieza.' });
    const notas = RUGE_VARS.map(k => evNota(b[k]));
    if (notas.some(n => n === null)) return res.status(400).json({ success: false, message: 'Califica las 5 variables (1 a 5).' });
    const com = {};
    const faltan = [];
    RUGE_VARS.forEach((k, i) => {
      const t = String((b.comentarios || {})[k] || '').trim().slice(0, 600);
      if (t) com[k] = t;
      if ([1, 2, 5].includes(notas[i]) && !t) faltan.push(k);
    });
    if (faltan.length) return res.status(400).json({ success: false, message: 'Las notas 1, 2 y 5 necesitan un comentario.', faltan });
    const { rows } = await pgPool.query(`
      INSERT INTO ruge_evaluaciones (vendedor, semana, tienda, ${RUGE_VARS.join(', ')}, comentarios, evaluador)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (vendedor, semana) DO UPDATE SET tienda = EXCLUDED.tienda,
        ${RUGE_VARS.map(k => `${k} = EXCLUDED.${k}`).join(', ')}, comentarios = EXCLUDED.comentarios,
        evaluador = EXCLUDED.evaluador, actualizado_en = now()
      RETURNING id, vendedor, to_char(semana,'YYYY-MM-DD') AS semana, tienda, ${RUGE_VARS.join(', ')}, comentarios, evaluador, actualizado_en,
        round((${RUGE_VARS.join(' + ')}) / 5.0, 2)::float AS nota`,
      [vendedor, semana, String(b.tienda || '').trim().toUpperCase() || null, ...notas, JSON.stringify(com), evQuien(req)]);
    res.json({ success: true, evaluacion: rows[0] });
  } catch (e) { console.error('❌ POST /ruge/evaluaciones', e); res.status(500).json({ success: false, message: 'No se pudo guardar la nota semanal.' }); }
});

// ── Cumplimiento de los supervisores (cálculo y reglas en _ruge.js) ───────────────
// · ruge_equipo: foto del equipo de cada semana. Se refresca de lunes a sábado con el CAP y
//   después queda congelada, para que una baja o un ingreso no cambie las semanas pasadas.
// · ruge_exclusiones: a quién no tocaba evaluar esa semana, con motivo y quién lo marcó.
let rugeSupListo = false;
async function ensureRugeSupervision() {
  if (rugeSupListo) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS ruge_equipo (
      semana DATE NOT NULL, vendedor TEXT NOT NULL, tienda TEXT NOT NULL, supervisor TEXT,
      PRIMARY KEY (semana, vendedor)
    );
    CREATE TABLE IF NOT EXISTS ruge_exclusiones (
      id BIGSERIAL PRIMARY KEY, semana DATE NOT NULL, vendedor TEXT NOT NULL, tienda TEXT NOT NULL,
      motivo TEXT NOT NULL, registrado_por TEXT, creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (semana, vendedor)
    );
    ALTER TABLE ruge_equipo ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ruge_exclusiones ENABLE ROW LEVEL SECURITY;
  `);
  rugeSupListo = true;
}
/** Actualiza la foto del equipo de la semana en curso (el domingo ya no se toca). */
async function fotoEquipoSemana() {
  const hoy = hoyLimaIso(), semana = lunesIso(hoy);
  if (hoy > ruge.ultimoDia(semana) || semana < ruge.PRUEBA_DESDE) return;
  await ensureRugeSupervision();
  await pgPool.query(`
    WITH cap AS (
      SELECT DISTINCT ON (1) UPPER(regexp_replace(TRIM(vendedor), '\\s+', ' ', 'g')) AS vendedor,
             CASE WHEN sede ILIKE '%PIURA%' THEN 'REALZZA PIURA' WHEN sede ILIKE '%LIMA%' THEN 'REALZZA LIMA' ELSE 'REALZZA' END AS tienda,
             NULLIF(TRIM(supervisor), '') AS supervisor
      FROM cap_asesores WHERE UPPER(TRIM(estado)) = 'ACTIVO' AND sede ILIKE 'REALZZA%' ORDER BY 1, id DESC
    ), fuera AS (
      DELETE FROM ruge_equipo e WHERE e.semana = $1 AND EXISTS (SELECT 1 FROM cap)
        AND NOT EXISTS (SELECT 1 FROM cap WHERE cap.vendedor = e.vendedor)
    )
    INSERT INTO ruge_equipo (semana, vendedor, tienda, supervisor) SELECT $1, vendedor, tienda, supervisor FROM cap
    ON CONFLICT (semana, vendedor) DO UPDATE SET tienda = EXCLUDED.tienda, supervisor = EXCLUDED.supervisor
      WHERE (ruge_equipo.tienda, ruge_equipo.supervisor) IS DISTINCT FROM (EXCLUDED.tienda, EXCLUDED.supervisor)`, [semana]);
}
async function cumplimientoSupervisores(anio, mes, fuera = []) {
  await ensureRugeSupervision();
  await fotoEquipoSemana();
  const hoy = hoyLimaIso();
  const lunes = ruge.semanasDelMes(anio, mes, hoy);
  const q = (sql) => pgPool.query(sql, [lunes]).then(r => r.rows);
  const equipo = await q(`SELECT to_char(semana,'YYYY-MM-DD') AS semana, vendedor, tienda, supervisor FROM ruge_equipo WHERE semana = ANY($1::date[])`);
  const notas = await q(`
    SELECT to_char(semana,'YYYY-MM-DD') AS semana, vendedor, tienda, ${RUGE_VARS.join(', ')}, evaluador,
           to_char(creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM-DD') AS creado, round((${RUGE_VARS.join(' + ')}) / 5.0, 2)::float AS nota
    FROM ruge_evaluaciones WHERE semana = ANY($1::date[])`);
  const exclusiones = await q(`SELECT id, to_char(semana,'YYYY-MM-DD') AS semana, vendedor, tienda, motivo, registrado_por FROM ruge_exclusiones WHERE semana = ANY($1::date[])`);
  const ok = (r) => !fuera.includes(evNombre(r.vendedor));
  return ruge.cumplimiento({ anio, mes, hoy, equipo: equipo.filter(ok), notas: notas.filter(ok), exclusiones });
}

// GET /ruge/gestion-mes?anio=&mes=  → gestión de cada asesor Realzza por día del mes (hasta hoy),
// sin la de agendamientos pasados. La web calcula el % con las metas (30/5/5/2) y los días laborables.
app.get('/ruge/gestion-mes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const hoy = hoyLimaIso();
    const anio = parseInt(req.query.anio, 10) || +hoy.slice(0, 4), mes = parseInt(req.query.mes, 10) || +hoy.slice(5, 7);
    if (mes < 1 || mes > 12 || anio < 2025) return res.status(400).json({ success: false, message: 'Mes inválido.' });
    res.json(await gestionMesRealzza(anio, mes));
  } catch (e) { console.error('❌ GET /ruge/gestion-mes', e); res.status(500).json({ success: false, message: 'No se pudo obtener la gestión del mes.' }); }
});

// Mismo nombre sin tildes ni espacios dobles, en SQL (así compara la web con normNombre).
const NOMBRE_SQL = (col) => `translate(UPPER(regexp_replace(TRIM(${col}), '\\s+', ' ', 'g')), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')`;
const nombreLlano = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();

/** Gestión Realzza por asesor y día del mes (hasta hoy). Con `asesor`, solo la de esa persona. */
async function gestionMesRealzza(anio, mes, asesor = null) {
  {
    const hoy = hoyLimaIso();
    const ini = `${anio}-${String(mes).padStart(2, '0')}-01`;
    const fin = new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
    if (ini > hoy) return [];
    const hasta = fin < hoy ? fin : hoy;
    const pa = asesor ? [nombreLlano(asesor)] : [];
    const fG = asesor ? ` AND ${NOMBRE_SQL('asesor_realzza')} = $4` : '';
    const fK = asesor ? ` AND ${NOMBRE_SQL('asesor')} = $4` : '';
    const desdeAg = mes === 1 ? `${anio - 1}-12-01` : `${anio}-${String(mes - 1).padStart(2, '0')}-01`;
    const TS = `to_char(marca_temporal, 'YYYY-MM-DD HH24:MI:SS') AS ts`;
    const [registros, agendas] = await Promise.all([
      pgPool.query(`SELECT 'G' AS fuente, id, to_char(marca_temporal, 'YYYY-MM-DD') AS fecha, UPPER(TRIM(asesor_realzza)) AS asesor, dni_cliente AS dni, celular_gestionado AS cel, estado_gestion AS estado, motivo_interes AS motivo, NULL AS mp
          FROM gestion_realzza WHERE marca_temporal >= $1::date AND marca_temporal < $2::date + 1${fG.replace('$4', '$3')}
        UNION ALL SELECT 'K', id, to_char(marca_temporal, 'YYYY-MM-DD'), UPPER(TRIM(asesor)), dni_cliente, celular_gestionado, estado_gestion, motivo_interes, market_place
          FROM gestion_kommo WHERE UPPER(canal) = 'REALZZA' AND marca_temporal >= $1::date AND marca_temporal < $2::date + 1${fK.replace('$4', '$3')}`, [ini, hasta, ...pa]),
      pgPool.query(`SELECT UPPER(TRIM(asesor_realzza)) AS asesor, dni_cliente AS dni, celular_gestionado AS cel, fecha_interes_agendamiento::text AS fecha, ${TS}
          FROM gestion_realzza WHERE UPPER(TRIM(motivo_interes)) = $3 AND marca_temporal >= $1::date AND marca_temporal < $2::date${fG}
        UNION ALL SELECT UPPER(TRIM(asesor)), dni_cliente, celular_gestionado, fecha_interes_agend::text, ${TS}
          FROM gestion_kommo WHERE UPPER(canal) = 'REALZZA' AND UPPER(TRIM(motivo_interes)) = $3 AND marca_temporal >= $1::date AND marca_temporal < $2::date${fK}
        ORDER BY ts`, [desdeAg, hasta, panel.AGENDAR, ...pa]),
    ]);
    // 5ª meta: publicaciones en Market Place validadas por la jefatura (2 al día).
    await ensurePublicacionesSchema();
    const pubs = await pgPool.query(`SELECT fecha::text AS fecha, asesor, estado FROM publicaciones_mp
      WHERE fecha >= $1::date AND fecha <= $2::date${asesor ? ` AND ${NOMBRE_SQL('asesor')} = $3` : ''}`, [ini, hasta, ...pa]);
    return pubmp.unirGestion(panel.gestionPorDia(registros.rows, agendas.rows, ini, hasta), pubmp.conteoPorDia(pubs.rows));
  }
}

// GET /mi-ruge?anio=&mes=  → Ruge Realzza del asesor de la SESIÓN (Mi Panel): su tienda, sus
// notas semanales (solo la nota, sin comentarios) y su gestión por día. La web calcula la categoría
// con el mismo cálculo que Evaluación de Vendedores (shared/ruge-categorias.ts).
app.get('/mi-ruge', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const hoy = hoyLimaIso(), asesor = vendedorDeSesion(req).replace(/\s+/g, ' ');
  const anio = parseInt(req.query.anio, 10) || +hoy.slice(0, 4), mes = parseInt(req.query.mes, 10) || +hoy.slice(5, 7);
  if (mes < 1 || mes > 12 || anio < 2025) return res.status(400).json({ success: false, message: 'Mes inválido.' });
  if (!asesor) return res.json({ hoy, anio, mes, tienda: null, notas: [], gestion: [] });
  try {
    const ini = `${anio}-${String(mes).padStart(2, '0')}-01`;
    const fin = new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
    const [tienda, notas, gestion] = await Promise.all([
      tiendaDeAsesor(asesor, req.usuario?.sede),
      pgPool.query(`SELECT to_char(semana,'YYYY-MM-DD') AS semana, round((${RUGE_VARS.join(' + ')}) / 5.0, 2)::float AS nota
        FROM ruge_evaluaciones WHERE ${NOMBRE_SQL('vendedor')} = $1 AND semana >= $2::date - 6 AND semana <= $3::date ORDER BY semana`,
        [nombreLlano(asesor), ini, fin]),
      gestionMesRealzza(anio, mes, asesor),
    ]);
    res.json({ hoy, anio, mes, tienda, notas: notas.rows, gestion });
  } catch (e) { console.error('❌ GET /mi-ruge', e); res.status(500).json({ success: false, message: 'No se pudo obtener tu categoría.' }); }
});

// GET /ruge/supervisores?anio=&mes=  → semanas del mes, por tienda, y resumen
app.get('/ruge/supervisores', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const hoy = hoyLimaIso();
    const anio = parseInt(req.query.anio, 10) || +hoy.slice(0, 4), mes = parseInt(req.query.mes, 10) || +hoy.slice(5, 7);
    if (mes < 1 || mes > 12) return res.status(400).json({ success: false, message: 'Mes inválido.' });
    res.json(await cumplimientoSupervisores(anio, mes));
  } catch (e) { console.error('❌ GET /ruge/supervisores', e); res.status(500).json({ success: false, message: 'No se pudo obtener el cumplimiento de los supervisores.' }); }
});

// POST /ruge/exclusiones { vendedor, tienda, semana, motivo } — esa semana no corresponde evaluarlo.
app.post('/ruge/exclusiones', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const b = req.body || {};
    const vendedor = evNombre(b.vendedor), tienda = String(b.tienda || '').trim().toUpperCase(), motivo = evNombre(b.motivo);
    const semana = lunesIso(b.semana || '');
    if (!vendedor || !semana || !ruge.TIENDAS.includes(tienda)) return res.status(400).json({ success: false, message: 'Faltan datos del asesor o la semana.' });
    if (!ruge.MOTIVOS_EXCLUSION.includes(motivo)) return res.status(400).json({ success: false, message: 'Elige un motivo válido.' });
    if (semana < ruge.PRUEBA_DESDE || semana > hoyLimaIso()) return res.status(400).json({ success: false, message: 'Esa semana no se está midiendo.' });
    await ensureRugeSupervision();
    await pgPool.query(`INSERT INTO ruge_exclusiones (semana, vendedor, tienda, motivo, registrado_por) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (semana, vendedor) DO UPDATE SET motivo = EXCLUDED.motivo, tienda = EXCLUDED.tienda, registrado_por = EXCLUDED.registrado_por, creado_en = now()`,
      [semana, vendedor, tienda, motivo, evQuien(req)]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /ruge/exclusiones', e); res.status(500).json({ success: false, message: 'No se pudo guardar.' }); }
});

app.delete('/ruge/exclusiones/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureRugeSupervision();
    const { rowCount } = await pgPool.query('DELETE FROM ruge_exclusiones WHERE id = $1', [parseInt(req.params.id, 10) || 0]);
    res.json({ success: rowCount > 0 });
  } catch (e) { console.error('❌ DELETE /ruge/exclusiones', e); res.status(500).json({ success: false, message: 'No se pudo quitar.' }); }
});

/** Recordatorio del miércoles y del último día de la semana (sábado; domingo si hubo feriado), 10:00. */
async function recordarEvaluaciones(hoy) {
  const jueves = ruge.sumarDias(lunesIso(hoy), 3);
  const { semanas } = await cumplimientoSupervisores(+jueves.slice(0, 4), +jueves.slice(5, 7));
  const s = semanas.find(x => x.lunes === lunesIso(hoy));
  if (!s || s.prueba) return 0;
  const { rows } = await pgPool.query(`
    SELECT p.*, u.sede, u.sedes FROM push_suscripciones p JOIN usuarios u ON u.usuario = p.usuario
    WHERE u.activo AND lower(u.rol) IN ('gerente', 'supervisor') AND u.modulos::jsonb ? 'evaluacion-vendedor'`);
  let n = 0;
  for (const sub of rows) {
    const sedes = [].concat(sub.sedes || [], sub.sede || []).map(x => String(x || '').toLowerCase());
    if (!sedes.some(x => x.startsWith('realzza')) || sedes.includes('todas')) continue;
    const suyas = tiendasDeUsuario(sub);
    const ts = s.tiendas.filter(t => suyas.includes(t.tienda));
    const faltan = ts.reduce((a, t) => a + t.faltan, 0), total = ts.reduce((a, t) => a + t.esperados, 0);
    if (!faltan) continue;
    const body = `Te ${faltan === 1 ? 'falta 1 asesor' : `faltan ${faltan} asesores`} de ${total} por evaluar. ${hoy === s.sabado ? 'Vence HOY a la medianoche.' : `Vence el ${new Date(`${s.sabado}T12:00:00Z`).getUTCDay() === 0 ? 'domingo' : 'sábado'}.`}`;
    if (await enviarPush(sub, { title: '🎯 Evaluación semanal de tu equipo', body, tag: 'ruge-semana', url: '/' })) n++;
  }
  return n;
}
let ultimaFotoEquipo = '';
async function revisarEvaluacionesSemana() {
  if (!pgPool || process.env.PUSH_SCHEDULER === 'off') return;
  try {
    const ts = ahoraLima().ts, hoy = ts.slice(0, 10), hora = ts.slice(0, 13);
    if (ultimaFotoEquipo !== hora) { await fotoEquipoSemana(); ultimaFotoEquipo = hora; }
    const dia = new Date(`${hoy}T12:00:00Z`).getUTCDay();
    const [hh, mm] = ts.slice(11, 16).split(':').map(Number);
    if ((dia !== 3 && hoy !== ruge.ultimoDia(lunesIso(hoy))) || hh !== 10 || mm >= 5) return;
    await ensurePush();
    if (!(await reclamarEnvio(hoy, 'ruge-semana'))) return;
    const n = await recordarEvaluaciones(hoy);
    await pgPool.query('UPDATE push_envios SET enviados = $3 WHERE fecha = $1 AND corte = $2', [hoy, 'ruge-semana', n]);
  } catch (e) { console.error('❌ revisarEvaluacionesSemana', e.message); }
}
setTimeout(revisarEvaluacionesSemana, 25000);
setInterval(revisarEvaluacionesSemana, 60000);

// ── Panel de supervisión (cálculo en _panel.js). Solo lectura. ────────────────────
/** Jefaturas activas con tienda Realzza a cargo: de quién son los checks y las re-llamadas. */
async function jefesRealzza() {
  const { rows } = await pgPool.query(`SELECT usuario, nombre, vendedor, rol, canal, sede, sedes, modulos FROM usuarios
    WHERE activo AND lower(rol) IN ('gerente', 'supervisor')`);
  const out = [];
  for (const u of rows) { const tiendas = await tiendasDeJefatura(u); if (tiendas.length) out.push({ usuario: u.usuario, nombre: u.nombre, tiendas }); }
  return out;
}
/** Motos del mes por vendedor: el mismo cálculo de Evaluación de Vendedores (servicio de ventas). */
async function motosDelMes(anio, mes) {
  try {
    const url = `${SHEETS_API_URL.replace(/\/sheets$/, '/ventas')}/ventas-realzza/motos-vendedor?anio=${anio}&mes=${mes}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN_SERVICIO}` }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).rows.filter(x => x.anio === anio && x.mes === mes);
  } catch (e) { console.warn('⚠️ Panel: motos no disponibles:', e.message); return null; }
}

// GET /panel-supervisor?anio=&mes=  → por tienda: hoy, semana en curso y cumplimiento del mes
app.get('/panel-supervisor', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    const ahora = ahoraLima().ts;
    const anio = parseInt(req.query.anio, 10) || +ahora.slice(0, 4), mes = parseInt(req.query.mes, 10) || +ahora.slice(5, 7);
    if (mes < 1 || mes > 12 || anio < 2026 || anio > 2100) return res.status(400).json({ success: false, message: 'Mes inválido.' });
    res.json(await panel.cargarPanel({
      query: (sql, p) => pgPool.query(sql, p), jefes: jefesRealzza, cumplimiento: (a, m) => cumplimientoSupervisores(a, m, panel.FUERA_DEL_PANEL), motos: motosDelMes,
      ahora, anio, mes, usuario: req.usuario?.usuario || '',
    }));
  } catch (e) { console.error('❌ GET /panel-supervisor', e); res.status(500).json({ success: false, message: 'No se pudo cargar el panel.' }); }
});

// GET /panel-supervisor/agendamientos → por tienda: los de hoy y los atrasados del mes en curso
let agendaPanel = null;   // { t, promesa }: la comparten las jefaturas por 2 minutos
app.get('/panel-supervisor/agendamientos', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    if (!agendaPanel || Date.now() - agendaPanel.t > 120000) {
      const promesa = (async () => {
        const cap = (await pgPool.query(`SELECT UPPER(TRIM(vendedor)) AS asesor, sede FROM cap_asesores WHERE UPPER(TRIM(estado)) = 'ACTIVO' AND sede ILIKE 'REALZZA%'`)).rows;
        const tiendaDe = new Map(cap.filter(a => !panel.FUERA_DEL_PANEL.includes(a.asesor)).map(a => [a.asesor, cdTienda(a.sede)]));
        const { hoy, rows } = await agendamientosPendientes([...tiendaDe.keys()]);
        const suyos = rows.filter(r => r.dias === 0 || (r.dias > 0 && r.fecha.slice(0, 7) === hoy.slice(0, 7)))
          .map(({ previo, ...r }) => r).sort((a, b) => b.dias - a.dias || a.hora.localeCompare(b.hora));
        return { hoy, tiendas: ruge.TIENDAS.map(tienda => ({ tienda, rows: suyos.filter(r => tiendaDe.get(r.asesor) === tienda) })) };
      })();
      agendaPanel = { t: Date.now(), promesa };
      promesa.catch(() => { agendaPanel = null; });
    }
    res.json(await agendaPanel.promesa);
  } catch (e) { console.error('❌ GET /panel-supervisor/agendamientos', e); res.status(500).json({ success: false, message: 'No se pudieron obtener los agendamientos.' }); }
});

// GET /eval-soporte?vendedor=&desde=&hasta=  → bitácora del supervisor
app.get('/eval-soporte', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    await ensureEvalSchema();
    const cond = []; const params = [];
    if (req.query.vendedor) { params.push(evNombre(req.query.vendedor)); cond.push(`UPPER(TRIM(vendedor)) = $${params.length}`); }
    if (req.query.desde) { params.push(String(req.query.desde).slice(0, 10)); cond.push(`fecha >= $${params.length}`); }
    if (req.query.hasta) { params.push(String(req.query.hasta).slice(0, 10)); cond.push(`fecha <= $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(`
      SELECT id, to_char(fecha,'YYYY-MM-DD') AS fecha, tienda, vendedor, tipo_accion, variable, detalle, compromiso, registrado_por, creado_en
      FROM eval_soporte ${where} ORDER BY fecha DESC, id DESC LIMIT 2000`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /eval-soporte', e); res.status(500).json({ success: false, message: 'No se pudo obtener la bitácora.' }); }
});

// POST /eval-soporte — nueva anotación de la bitácora (fecha por defecto = hoy Lima).
app.post('/eval-soporte', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    await ensureEvalSchema();
    const b = req.body || {};
    const vendedor = evNombre(b.vendedor);
    const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha || '').slice(0, 10)) ? String(b.fecha).slice(0, 10) : ahoraLima().ts.slice(0, 10);
    const detalle = (b.detalle || '').toString().trim();
    if (!vendedor || !detalle) return res.status(400).json({ success: false, message: 'vendedor y detalle son obligatorios.' });
    const { rows } = await pgPool.query(`
      INSERT INTO eval_soporte (fecha, tienda, vendedor, tipo_accion, variable, detalle, compromiso, registrado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [fecha, String(b.tienda || '').trim().toUpperCase() || null, vendedor, (b.tipo_accion || '').toString().trim() || null,
        (b.variable || '').toString().trim() || null, detalle, (b.compromiso || '').toString().trim() || null, evQuien(req)]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /eval-soporte', e); res.status(500).json({ success: false, message: 'No se pudo guardar la anotación.' }); }
});

// DELETE /eval-soporte/:id — borra una anotación (corrección de errores de digitación).
app.delete('/eval-soporte/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (evEsVendedor(req)) return res.status(403).json({ success: false, message: 'Sin permiso.' });
  try {
    await ensureEvalSchema();
    const { rowCount } = await pgPool.query('DELETE FROM eval_soporte WHERE id = $1', [parseInt(req.params.id, 10)]);
    res.json({ success: rowCount > 0 });
  } catch (e) { console.error('❌ DELETE /eval-soporte', e); res.status(500).json({ success: false, message: 'No se pudo eliminar.' }); }
});

module.exports = app;   // (Unificado) sin listen: escucha el server.js unificado
