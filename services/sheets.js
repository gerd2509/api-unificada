require('dotenv').config();
const express = require('express');
const { google } = require('googleapis');
const compression = require('compression');
const { Pool } = require('pg');
const multer = require('multer');
const XLSX = require('xlsx');
const bcrypt = require('bcryptjs');

const crypto = require('crypto');
const {
  aplicarSeguridad, leerCuerpo, limiteLogin, limiteRecuperar, limiteMarca, firmarToken, crearRequireAuth, aplicarReglas, esAdmin,
  invalidarSesiones, cuentaBloqueada, registrarFallo, limpiarFallos,
} = require('./_security');
const { aplicarAlcance, registroPropio, filaPropia, cuerpoDeSuSede } = require('./_alcance');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(compression());   // gzip: comprime las respuestas JSON (5-10× menos bytes)
aplicarSeguridad(app);    // trust proxy + helmet + CORS restringido + rate limit general
// Únicas rutas públicas de este servicio: login, branding pre-login y cambio de
// clave (esta última valida la clave ACTUAL adentro, no necesita token aparte).
app.use(crearRequireAuth([
  { metodo: 'POST', ruta: '/auth/login' },
  { metodo: 'GET',  ruta: '/auth/marca' },
  { metodo: 'POST', ruta: '/auth/cambiar-password' },
  { metodo: 'POST', ruta: '/auth/recuperar' },            // "olvidé mi contraseña": deja la solicitud
  { metodo: 'POST', ruta: '/auth/recuperar/cambiar' },    // usa el código que entrega el administrador
]));
app.use(leerCuerpo('20mb'));
// Quién puede hacer qué (validado aquí, no en el navegador).
aplicarReglas(app, [
  { rutas: ['/usuarios/bulk-cap', '/usuarios/recuperaciones'], nivel: 'admin', metodos: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
  { rutas: ['/usuarios', '/permisos', '/cap', '/gestion-call/migrar-brenda-realzza', '/gestion-call/migrar-call-a-realzza-nov'], nivel: 'admin' },
  { rutas: ['/horarios'], nivel: 'jefatura', modulos: ['horarios'] },
  { rutas: ['/gestion-sedes-deriv/sync'], nivel: 'jefatura', modulos: ['gestion-derivaciones-sede', 'atribucion-call'] },
  { rutas: ['/gestion-realzza'], nivel: 'jefatura', metodos: ['PUT', 'DELETE'], modulos: ['gestion-campo'] },
  { rutas: ['/gestion-call'], nivel: 'jefatura', metodos: ['PUT', 'DELETE'], modulos: ['gestion'] },
  { rutas: ['/gestion-sedes-deriv'], nivel: 'jefatura', metodos: ['PUT', 'DELETE'], modulos: ['gestion-derivaciones-sede'] },
]);
// Qué puede LEER cada uno (ver _alcance.js). Un endpoint nuevo que no esté aquí responde 403
// a todos menos al administrador.
const MODS_LOGISTICA = ['logistica-registrar', 'logistica-entregas', 'logistica-calendario', 'logistica-despacho', 'logistica-rutas', 'logistica-inventario'];
aplicarAlcance(app, [
  { ruta: ['/permisos', '/health'], modulos: ['*'], libre: true },
  { ruta: '/auth/cambiar-password', metodo: 'POST', modulos: ['*'] },
  { ruta: '/usuarios', modulos: MODS_LOGISTICA, libre: true },   // solo choferes y almaceneros (ver la ruta)
  // Nombres del CAP: los necesitan casi todas las pantallas. Sin DNI para quien no es administrador.
  { ruta: '/cap', modulos: ['*'], forma: (d) => (Array.isArray(d) ? d.map(({ dni, ...r }) => r) : []) },
  { ruta: '/cap/sedes', modulos: ['pago-bonos'], libre: true },
  { ruta: '/asistencia', modulos: ['registro-asistencia'], sede: 'sede',
    forma: (d, ctx, filtrar) => (ctx.propio ? d.filter(x => x.usuario === ctx.usuario) : filtrar(d)) },
  { ruta: '/asistencia', metodo: 'POST', modulos: ['registro-asistencia'] },
  { ruta: ['/horarios/reglas', '/horarios/cambios'], modulos: ['horarios', 'cierre'], libre: true },
  // Cambiar el horario: solo el de su propia sede.
  { ruta: '/horarios/reglas', metodo: 'PUT', modulos: ['horarios'], antes: cuerpoDeSuSede('sede') },
  { ruta: '/horarios/cambios', metodo: 'POST', modulos: ['horarios'], antes: cuerpoDeSuSede('sede') },
  { ruta: '/horarios/cambios/:id', metodo: 'DELETE', modulos: ['horarios'],
    antes: filaPropia('SELECT sede, asesor FROM horario_cambios WHERE id::text = ANY($1)') },
  { ruta: '/capacidad/:hoja', modulos: ['control-gestion-sede'], libre: true },
  { ruta: '/data/ferre', modulos: ['gestion-call-sedes', 'agendamientos-sedes'], asesor: /^ASESOR /, sedeEnColumna: /^ASESOR /, compartir: ['agendamientos-sedes'] },
  { ruta: ['/data/postventa', '/data/pv[a-z]+'], modulos: ['post-venta', 'gestion-post-venta'], libre: true },
  { ruta: '/gestion-call', modulos: ['mi-panel', 'agendamientos', 'agendamientos-kommo', 'gestion', 'cierre', 'avance-cartera', 'tendencia-cartera',
      'embudos-gestion', 'seguimiento-135', 'limpieza-bbdd'],
    todoCon: 'gestion', asesor: 'ASESOR CONTACT', sede: 'SEDE', dni: 'DNI CLIENTE', compartir: ['agendamientos', 'agendamientos-kommo'] },
  { ruta: '/gestion-realzza', modulos: ['mi-panel', 'agendamientos-campo', 'gestion-campo', 'cierre', 'avance-cartera', 'tendencia-cartera', 'embudos-gestion',
      'seguimiento-135', 'limpieza-bbdd', 'actividad-realzza', 'registro-supervisor', 'control-supervisor'],
    asesor: 'ASESOR REALZZA', sede: 'SEDE', rz: true, cap: true, compartir: ['agendamientos-campo'] },
  { ruta: '/gestion-sedes-deriv', modulos: ['mi-panel', 'gestion-derivaciones-sede', 'cierre-gestion-sedes'], asesor: 'asesor', sede: 'sede', identidad: 'asesor' },
  // Registros: el asesor sale de la sesión.
  { ruta: '/gestion-call', metodo: 'POST', modulos: ['registro-gestion'], antes: registroPropio('asesor_contact') },
  { ruta: '/gestion-realzza', metodo: 'POST', modulos: ['registro-gestion'], antes: registroPropio('asesor_realzza') },
  { ruta: '/gestion-sedes-deriv', metodo: 'POST', modulos: ['registro-derivaciones'], antes: registroPropio('asesor') },
  { ruta: '/maps/optimizar', metodo: 'POST', modulos: ['gps-ruta', 'logistica-rutas'] },
  // Ediciones: solo filas de su sede.
  ...['PUT', 'DELETE'].flatMap(metodo => [
    { ruta: '/gestion-realzza/:id', metodo, modulos: ['gestion-campo'],
      antes: filaPropia('SELECT sede, asesor_realzza AS asesor FROM gestion_realzza WHERE id::text = ANY($1)', { rz: true, cap: true }) },
    { ruta: '/gestion-call/:id', metodo, modulos: ['gestion'], todoCon: 'gestion',
      antes: filaPropia('SELECT sede, asesor_contact AS asesor FROM gestion_call WHERE id::text = ANY($1)') },
    { ruta: '/gestion-sedes-deriv/:id', metodo, modulos: ['gestion-derivaciones-sede'],
      antes: filaPropia(`SELECT sede, COALESCE(NULLIF(asesor_ferrenafe,''), asesor_lambayeque) AS asesor FROM gestion_sedes_deriv WHERE id::text = ANY($1)`) },
  ]),
]);

// 🐘 PostgreSQL (Neon) — para el formulario de registro de gestión.
// La cadena vive en la variable de entorno DATABASE_URL (nunca en el código).
const pgPool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;
// Sin este listener, un cliente IDLE del pool al que Supabase le corta la conexión dispara
// un 'error' no manejado que TUMBA TODO EL PROCESO (ver mismo fix en services/ventas.js).
if (pgPool) pgPool.on('error', (err) => console.error('⚠️ pgPool (sheets) error en cliente idle:', err.message));

// 📤 Subida de archivos en memoria (para el Excel de ventas). Límite 200 MB.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

// 🔹 Configuración de autenticaciones por tipo
const googleAuthConfigs = {
  // call: new google.auth.GoogleAuth({
  //   keyFile: 'northern-cubist-454520-q8-1292a8b77330.json',
  //   scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  // }),
  claveUnica: new google.auth.GoogleAuth({
    keyFile: 'ffvv-realzza-campo-07c3f6b5b98f.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  }),
};

// 🔹 Configuración de hojas (puedes agregar más fácilmente)
const sheetsConfigs = {
  // NOTA: los formularios de gestión Call (call), Realzza (campo) y KOMMO (kommo) se
  // migraron a PostgreSQL (tablas gestion_call/gestion_realzza/gestion_kommo). Ya no se
  // leen ni se sincronizan desde Google Sheets, por eso se quitaron sus configuraciones.
  postVenta: {
    authKey: 'claveUnica',
    spreadsheetId: '1uJGGD-eLH8But-5rGdPcmgHZQl1tRbdsG5aDrHj-5UU',
    range: 'Form Responses 1!A:ZZZ',
  },
  pvCobranza: {
    authKey: 'claveUnica',
    spreadsheetId: '1-jAzHZamSVRSKur_8nI3RoY7n606syviR1pGO23YavA',
    range: 'Respuestas!A:ZZZ',
  },
  pvControlInterno: {
    authKey: 'claveUnica',
    spreadsheetId: '1g80tGBpZpJxz0C4efKq-DnV4_c2KM09_-SWgB4ZDMqg',
    range: 'Respuestas!A:ZZZ',
  },
  pvCreditos: {
    authKey: 'claveUnica',
    spreadsheetId: '1uwYZ3iulZYottE23bPHrFNahw5QJ2nUh0nsU8hu7TXQ',
    range: 'Respuestas!A:ZZZ',
  },
  pvLogistica: {
    authKey: 'claveUnica',
    spreadsheetId: '1jG0ageh-_985ybeta4DlYSvmpWkujFVxWJKC5Dxp3Zs',
    range: 'Respuestas!A:ZZZ',
  },
  pvOperaciones: {
    authKey: 'claveUnica',
    spreadsheetId: '1v1KJSVaeJtGda7qbZhgqCo2bPeSdGsBtSUvRw4ewiO8',
    range: 'Respuestas!A:ZZZ',
  },
  pvServicioTecnico: {
    authKey: 'claveUnica',
    spreadsheetId: '1XcTPp4BiOqwjeP6m9Y6Ubs0bgsNhPTd3OhC1KxN6yWU',
    range: 'Respuestas!A:ZZZ',
  },
  pvVentas: {
    authKey: 'claveUnica',
    spreadsheetId: '17ZG1N52lg7O7i8a-7D6xbkszaUG-bSQXSUjK3OP-QDs',
    range: 'Respuestas!A:ZZZ',
  },
  ferre: {
    authKey: 'claveUnica',
    spreadsheetId: '1q8flDOGxiZdhmP3Kpz4m8s74AKb6b8j60hgRlqfNpPo',
    range: 'Respuestas de formulario 1!A:ZZZ',
  },
  // Hoja nueva desde 30-nov-2026 (la anterior, 1bEfZoN_…, llegó a 100k filas; todo su
  // histórico ya está en la tabla gestion).
  sedes: {
    authKey: 'claveUnica',
    spreadsheetId: '1jmu310_N-RKX-OZAB1wZ8Ao7JjtNWtTnUXgosjbzLa0',
    range: 'Respuestas de formulario 1!A:ZZZ',
  },
  // Formulario de DERIVACIÓN por sede (Lambayeque / Ferreñafe) → cruce con ventas (atribución sedes).
  sedesDeriv: {
    authKey: 'claveUnica',
    spreadsheetId: '1XHnjRCBncVUmth2a2kTrRTgrGuIghZJPYvNIXZlWtM4',
    range: 'Respuestas de formulario 1!A:ZZZ',
  },
  // CAP de asesores por sede (no es un formulario: es una hoja normal).
  // Se lee de la pestaña "CAP", cuya fila 1 son las cabeceras
  // (VENDEDOR, SEDE, SUPERVISOR, GERENTE DE TIENDA, ZONA, CANAL, ESTADO, DNI).
  capSedes: {
    authKey: 'claveUnica',
    spreadsheetId: '1_mp6v9g6BfWZ4Otbmv2PTcmkicCqq9fhbAihR0CdHgQ',
    range: 'CAP!A:ZZZ',
  },
  usuarios: {
    authKey: 'claveUnica',
    spreadsheetId: '1z7Qx5vvwCkX2TjVbhUIBR8cMCW3IcdAQHXrIalz0_ZI',
    range: 'usuarios!A:F',
  }
};

// 🗃️ Cache en memoria de las hojas de Google Sheets. Evita descargar la hoja
// entera (decenas de miles de filas) en CADA carga: la 1ª petición va a Google
// y las siguientes, dentro del TTL, se sirven de memoria (instantáneas). Se
// cachea el resultado YA transformado (headers + filas) por nombre de hoja; el
// filtro por fecha se aplica después, en cada request. TTL por env (def. 3 min).
// Forzar refresco con ?fresh=1.
const SHEET_CACHE_TTL_MS = parseInt(process.env.SHEET_CACHE_TTL_MS || '180000', 10);
const sheetCache = new Map(); // sheetName -> { ts, headers, jsonData }

// Descarga una hoja en LOTES de filas (varias llamadas chicas) en vez de una sola
// petición gigante: así el JSON de Google que parsea Node es pequeño en cada paso y
// se evita el pico de memoria que agotaba el heap (OOM al parsear hojas grandes como
// KOMMO ~13.7MB). Devuelve todas las filas (array de arrays), igual que values.get.
async function getSheetValuesChunked(sheets, spreadsheetId, range, chunk = 4000) {
  const bang = range.indexOf('!');
  const sheetPart = bang >= 0 ? range.slice(0, bang) : range;
  const colSpec = bang >= 0 ? range.slice(bang + 1) : 'A:ZZZ';
  const parts = colSpec.split(':');
  const startCol = (parts[0] || 'A').replace(/\d+/g, '') || 'A';
  const endCol = (parts[1] || parts[0] || 'ZZZ').replace(/\d+/g, '') || 'ZZZ';
  const q = "'" + sheetPart.replace(/'/g, "''") + "'";   // nombre de hoja citado (tiene espacios)
  const all = [];
  let lo = 1;
  for (;;) {
    const hi = lo + chunk - 1;
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId, range: `${q}!${startCol}${lo}:${endCol}${hi}`,
    });
    const vals = resp.data.values || [];
    for (const row of vals) all.push(row);
    if (vals.length < chunk) break;   // último lote (Google recorta filas vacías finales)
    lo += chunk;
  }
  return all;
}

// 📏 GET /capacidad/:sheetName — cuántas respuestas tiene la hoja del formulario vs. el tope
// de 100.000 filas (al llegar ahí la hoja deja de recibir respuestas y hay que cambiarla).
// Solo lee la columna A (barata) y se cachea 10 min. Si la service account no tiene acceso
// devuelve { sinPermiso: true } (200) para que el front lo avise en vez de romperse.
const LIMITE_FILAS_FORM = 100000;
const capacidadCache = new Map();
app.get('/capacidad/:sheetName', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const config = sheetsConfigs[req.params.sheetName];
  if (!config) return res.status(400).json({ error: 'El nombre del formulario no es válido.' });
  const hit = capacidadCache.get(req.params.sheetName);
  if (hit && !req.query.fresh && Date.now() - hit.ts < 10 * 60 * 1000) return res.json(hit.data);
  try {
    const client = await googleAuthConfigs[config.authKey].getClient();
    const sheets = google.sheets({ version: 'v4', auth: client });
    const tab = config.range.split('!')[0];
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: config.spreadsheetId, range: `${tab}!A:A` });
    const vals = r.data.values || [];
    const filas = Math.max(0, vals.length - 1);   // sin el encabezado
    const ultima = filas ? String((vals[vals.length - 1] || [])[0] || '') : '';
    const data = { filas, limite: LIMITE_FILAS_FORM, restantes: Math.max(0, LIMITE_FILAS_FORM - filas),
      pct: Math.round((filas / LIMITE_FILAS_FORM) * 1000) / 10, ultima, spreadsheetId: config.spreadsheetId };
    capacidadCache.set(req.params.sheetName, { ts: Date.now(), data });
    res.json(data);
  } catch (e) {
    const sinPermiso = e && (e.code === 403 || /permission/i.test(e.message || ''));
    console.error('❌ GET /capacidad:', e.message);
    res.json({ filas: null, limite: LIMITE_FILAS_FORM, sinPermiso, error: sinPermiso ? 'sin-permiso' : 'error', spreadsheetId: config.spreadsheetId });
  }
});

// 📌 Ruta dinámica: /form/:sheetName
app.get('/data/:sheetName', async (req, res) => {
  const { sheetName } = req.params;
  const config = sheetsConfigs[sheetName];

  if (!config) {
    return res.status(400).json({ error: 'El nombre del formulario no es válido.' });
  }

  try {
    // Cache: si la hoja está en memoria y aún es fresca, se evita la descarga.
    const ahora = Date.now();
    let cached = sheetCache.get(sheetName);
    if (!cached || req.query.fresh || (ahora - cached.ts) >= SHEET_CACHE_TTL_MS) {
      // Autenticación dinámica
      const auth = googleAuthConfigs[config.authKey];
      const client = await auth.getClient();
      const sheets = google.sheets({ version: 'v4', auth: client });

      // Obtener datos de Google Sheets EN LOTES (evita el parse gigante → OOM).
      const rows = await getSheetValuesChunked(sheets, config.spreadsheetId, config.range);
      if (!rows || rows.length === 0) {
        return res.status(404).send('No se encontraron datos en Google Sheets.');
      }

      const [rawHeaders, ...data] = rows;

      // Evita encabezados duplicados
      const headers = [];
      const headerCount = {};
      rawHeaders.forEach((header) => {
        if (!headerCount[header]) {
          headerCount[header] = 1;
          headers.push(header);
        } else {
          const newHeader = `${header} (${headerCount[header]})`;
          headerCount[header]++;
          headers.push(newHeader);
        }
      });

      // Se cachean las filas EN CRUDO (array de arrays, ~igual que el payload) y
      // NO el JSON expandido: en objetos por fila la hoja pesa ~7× más en memoria
      // (30k+ objetos), lo que en el plan Free (512MB) causaba OOM. La expansión a
      // JSON se hace por request (transitoria, se libera al responder).
      cached = { ts: ahora, headers, data };
      sheetCache.set(sheetName, cached);
    }

    const headers = cached.headers;
    const data = cached.data;

    // 🔎 Filtro opcional por fecha, resuelto por ÍNDICE de columna (sin expandir la
    // hoja). p.ej. /data/sedes?desde=2026-07-01&hasta=2026-07-31
    const { desde, hasta } = req.query;
    let colIdx = -1;
    if (desde || hasta) {
      const colFecha = headers.includes('Marca temporal') ? 'Marca temporal'
        : (headers.includes('Timestamp') ? 'Timestamp' : null);
      colIdx = colFecha ? headers.indexOf(colFecha) : -1;
    }
    const toKey = (marca) => {
      if (!marca) return null;
      const p = String(marca).trim().split(' ')[0].split('/'); // d/M/yyyy
      if (p.length !== 3) return null;
      const [d, mo, y] = p;
      if (!y || !mo || !d) return null;
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    };
    const pasa = (row) => {
      if (colIdx < 0) return true;
      const k = toKey(row[colIdx]);
      if (!k) return false;
      if (desde && k < desde) return false;
      if (hasta && k > hasta) return false;
      return true;
    };

    // Respuesta en STREAMING por lotes: NO se materializa el array de 30k+ objetos
    // ni el string gigante en memoria (eso agotaba el heap → FATAL "heap out of
    // memory" / exit 134 en Render Free). compression() gzipa el stream al vuelo.
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.write('[');
    const H = headers.length;
    let first = true;
    let buf = [];
    const aObj = (row) => { const obj = {}; for (let i = 0; i < H; i++) obj[headers[i]] = row[i] || ''; return obj; };
    // Usuario con alcance limitado: se filtra antes de escribir (ver _alcance.js).
    const visibles = res.locals.filtrar ? res.locals.filtrar(data.filter(pasa), aObj) : null;
    const total = visibles ? visibles.length : data.length;
    for (let r = 0; r < total; r++) {
      const row = data[r];
      if (!visibles && colIdx >= 0 && !pasa(row)) continue;
      const obj = visibles ? visibles[r] : aObj(row);
      buf.push(JSON.stringify(obj));
      if (buf.length >= 500) { res.write((first ? '' : ',') + buf.join(',')); first = false; buf = []; }
    }
    if (buf.length) res.write((first ? '' : ',') + buf.join(','));
    res.write(']');
    res.end();
  } catch (error) {
    console.error(`❌ Error al obtener datos de ${sheetName}:`, error);
    res.status(500).send('Error al obtener datos de Google Sheets');
  }
});

// Hash de una clave aleatoria: se compara contra él cuando el usuario no existe.
const HASH_FALSO = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

/** Token de sesión a partir de la fila de `usuarios`. */
function tokenDe(u) {
  return firmarToken({
    usuario: u.usuario, nombre: u.nombre || '', rol: u.rol || '', sede: u.sede || '',
    sedes: Array.isArray(u.sedes) && u.sedes.length ? u.sedes : (u.sede ? [u.sede] : []),
    vendedor: u.vendedor || '', canal: u.canal || '', modulos: Array.isArray(u.modulos) ? u.modulos : null,
  });
}

/** Motivo por el que una contraseña nueva no sirve ('' = válida). */
function claveInvalida(nueva, u) {
  const n = String(nueva || '');
  if (n.length < 8) return 'La contraseña debe tener al menos 8 caracteres.';
  if (Buffer.byteLength(n) > 72) return 'La contraseña es demasiado larga (máximo 72 caracteres).';
  if (!/[a-zA-ZñÑ]/.test(n) || !/\d/.test(n)) return 'La contraseña debe combinar letras y números.';
  const prohibidas = [u?.usuario, u?.dni].filter(Boolean).map(v => String(v).toLowerCase());
  if (prohibidas.some(p => p.length >= 4 && n.toLowerCase().includes(p))) return 'La contraseña no puede contener tu usuario ni tu DNI.';
  return '';
}

const navegadorDe = (req) => String(req.headers['user-agent'] || '').slice(0, 250) || null;
/** Deja constancia de un cambio de contraseña (propio o hecho por un administrador). */
async function registrarCambioClave(db, req, u, tipo, por) {
  await db.query(
    `INSERT INTO usuarios_contrasenas (tipo, estado, usuario_id, usuario, nombre, ip, navegador, atendido_por, completado_en)
     VALUES ($1,'COMPLETADO',$2,$3,$4,$5,$6,$7,now())`,
    [tipo, u.id, u.usuario, u.nombre || null, req.ip || null, navegadorDe(req), por || null]);
}

// 🔐 Login: POST /auth/login — valida SOLO contra la BD (usuarios), bcrypt.
// El sheet ya no se usa en runtime (solo sirvió para la migración inicial).
app.post('/auth/login', limiteLogin, async (req, res) => {
  const { usuario, password } = req.body;

  if (!usuario || !password) {
    return res.status(400).json({ success: false, message: 'Usuario y contraseña requeridos.' });
  }
  if (!pgPool) {
    return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  }

  try {
    await ensureUsuariosSchema();
    if (cuentaBloqueada(usuario, req.ip)) {
      return res.status(429).json({ success: false, message: 'Demasiados intentos fallidos. Espera 15 minutos o usa «Olvidé mi contraseña».' });
    }
    const { rows } = await pgPool.query('SELECT * FROM usuarios WHERE lower(usuario) = lower($1)', [String(usuario)]);
    const u = rows[0];
    // Siempre se compara contra un hash, exista o no el usuario, para que el tiempo no lo delate.
    const clave = await bcrypt.compare(String(password), u?.password_hash || HASH_FALSO);
    const ok = u && u.activo && clave;
    if (!ok) {
      registrarFallo(usuario, req.ip);
      return res.status(401).json({ success: false, message: 'Credenciales inválidas o usuario inactivo.' });
    }
    // El CAP es la fuente única de "¿sigue siendo vendedor activo?": si su DNI (o su
    // nombre, cuando el DNI no calza) figura en el CAP con estado RENUNCIA, se bloquea
    // el login aunque su cuenta de Seguridad siga marcada como activa — así una sola
    // baja en el Maestro CAP alcanza, sin tener que recordar desactivarlo también ahí.
    try {
      await ensureCapSchema();
      const dniCandidatos = [u.dni, u.usuario].filter(Boolean).map(v => v.toString().trim()).filter(Boolean);
      const { rows: capRows } = await pgPool.query(
        `SELECT estado FROM cap_asesores
         WHERE (TRIM(dni) = ANY($1::text[]) AND TRIM(COALESCE(dni,'')) <> '')
            OR (TRIM(COALESCE($2,'')) <> '' AND UPPER(TRIM(vendedor)) = UPPER(TRIM($2)))
         ORDER BY (TRIM(dni) = ANY($1::text[])) DESC
         LIMIT 1`,
        [dniCandidatos, u.vendedor || '']
      );
      if (capRows[0]?.estado === 'RENUNCIA') {
        return res.status(401).json({ success: false, message: 'Tu usuario fue dado de baja en el CAP. Contacta a tu supervisor.' });
      }
    } catch (e) {
      console.error('⚠️ No se pudo verificar el estado en el CAP (se deja pasar el login):', e.message);
    }
    limpiarFallos(usuario, req.ip);
    const sedes = Array.isArray(u.sedes) && u.sedes.length ? u.sedes : (u.sede ? [u.sede] : []);
    const modulos = Array.isArray(u.modulos) ? u.modulos : null;   // null = usa default por rol-perfil
    const token = tokenDe(u);
    res.json({
      success: true, token, nombre: u.nombre || '', rol: u.rol || '', sede: u.sede || '',
      // Sedes asignadas (varias). Si no hay lista, cae a [sede] para compatibilidad.
      sedes,
      vendedor: u.vendedor || '', canal: u.canal || '', vehiculo: u.vehiculo || '',
      modulos,   // null = usa default por rol-perfil
      debeCambiarPassword: !!u.debe_cambiar_password,          // forzar cambio en el 1er login
    });
  } catch (error) {
    console.error('❌ Error en /auth/login:', error);
    res.status(500).json({ success: false, message: 'Error al autenticar.' });
  }
});

// POST /auth/cambiar-password — el propio usuario cambia su clave (valida la actual).
// Usado en el "forzar cambio en el primer login" y para autoservicio.
app.post('/auth/cambiar-password', limiteLogin, async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const { usuario, actual, nueva } = req.body || {};
  if (!usuario || !actual || !nueva) return res.status(400).json({ success: false, message: 'Faltan datos.' });
  try {
    await ensureUsuariosSchema();
    const { rows } = await pgPool.query('SELECT * FROM usuarios WHERE lower(usuario) = lower($1)', [usuario]);
    const u = rows[0];
    if (cuentaBloqueada(usuario, req.ip)) return res.status(429).json({ success: false, message: 'Demasiados intentos fallidos. Espera 15 minutos.' });
    const clave = await bcrypt.compare(String(actual), u?.password_hash || HASH_FALSO);
    if (!u || !u.activo || !clave) {
      registrarFallo(usuario, req.ip);
      return res.status(401).json({ success: false, message: 'La contraseña actual no es correcta.' });
    }
    const mal = claveInvalida(nueva, u) || (String(nueva) === String(actual) ? 'Elige una contraseña distinta a la actual.' : '');
    if (mal) return res.status(400).json({ success: false, message: mal });
    const hash = await bcrypt.hash(String(nueva), 10);
    await pgPool.query('UPDATE usuarios SET password_hash = $1, debe_cambiar_password = false, password_cambiada_en = $3, actualizado_en = now() WHERE id = $2', [hash, u.id, new Date()]);
    await registrarCambioClave(pgPool, req, u, 'CAMBIO_PROPIO', u.usuario);
    invalidarSesiones();
    // Las sesiones anteriores quedan cerradas; esta sigue con el token nuevo.
    res.json({ success: true, token: tokenDe(u) });
  } catch (e) { console.error('❌ /auth/cambiar-password:', e); res.status(500).json({ success: false, message: 'No se pudo cambiar la contraseña.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔑 OLVIDÉ MI CONTRASEÑA. No hay correos registrados y el usuario suele ser el DNI, así que
// NO se valida con datos personales (cualquiera podría saberlos). Flujo:
//   1. POST /auth/recuperar { usuario }              → deja la solicitud PENDIENTE.
//   2. Un administrador comprueba quién es y genera un código en Seguridad
//      (POST /usuarios/recuperaciones/:id/codigo): 8 caracteres, 1 solo uso, vence en 30 min.
//   3. POST /auth/recuperar/cambiar { usuario, codigo, nueva } → cambia la contraseña.
// Todo queda en `usuarios_contrasenas`; del código solo se guarda el hash.
// ─────────────────────────────────────────────────────────────────────────────
const CODIGO_MINUTOS = 30;
const CODIGO_INTENTOS = 5;
const CODIGO_LETRAS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // sin 0/O, 1/I/L

app.post('/auth/recuperar', limiteRecuperar, async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const usuario = String(req.body?.usuario || '').trim().slice(0, 100);
  if (!usuario) return res.status(400).json({ success: false, message: 'Escribe tu usuario.' });
  // Misma respuesta exista o no el usuario: no se confirma a un extraño qué cuentas hay.
  const ok = { success: true, message: 'Si el usuario existe, la solicitud ya le llegó al administrador.' };
  try {
    await ensureUsuariosSchema();
    const { rows } = await pgPool.query('SELECT id, usuario, nombre FROM usuarios WHERE lower(usuario) = lower($1) AND activo = true', [usuario]);
    const u = rows[0];
    if (u) {
      await pgPool.query(
        `INSERT INTO usuarios_contrasenas (tipo, estado, usuario_id, usuario, nombre, ip, navegador)
         SELECT 'RECUPERACION','PENDIENTE',$1::bigint,$2,$3,$4,$5
         WHERE NOT EXISTS (SELECT 1 FROM usuarios_contrasenas WHERE usuario_id = $1::bigint AND tipo = 'RECUPERACION'
           AND (estado = 'PENDIENTE' OR (estado = 'CODIGO_ENVIADO' AND codigo_expira > now())))`,
        [u.id, u.usuario, u.nombre || null, req.ip || null, navegadorDe(req)]);
    }
    res.json(ok);
  } catch (e) { console.error('❌ /auth/recuperar:', e); res.status(500).json({ success: false, message: 'No se pudo enviar la solicitud.' }); }
});

app.post('/auth/recuperar/cambiar', limiteRecuperar, async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const usuario = String(req.body?.usuario || '').trim();
  const codigo = String(req.body?.codigo || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const nueva = String(req.body?.nueva || '');
  if (!usuario || !codigo || !nueva) return res.status(400).json({ success: false, message: 'Faltan datos.' });
  const noVale = () => res.status(400).json({ success: false, message: 'El código no es válido o ya venció. Pídele uno nuevo al administrador.' });
  let client;
  try {
    await ensureUsuariosSchema();
    const { rows: us } = await pgPool.query('SELECT * FROM usuarios WHERE lower(usuario) = lower($1) AND activo = true', [usuario]);
    const u = us[0];
    // La clave se revisa antes que el código para no gastarle un intento por una clave débil.
    const mal = claveInvalida(nueva, u || { usuario });
    if (mal) return res.status(400).json({ success: false, message: mal });
    // El intento se cuenta ANTES de comparar y en una sola sentencia: no se puede burlar en paralelo.
    const { rows } = u ? await pgPool.query(
      `UPDATE usuarios_contrasenas SET intentos = intentos + 1
       WHERE id = (SELECT id FROM usuarios_contrasenas WHERE usuario_id = $1 AND tipo = 'RECUPERACION' AND estado = 'CODIGO_ENVIADO' ORDER BY id DESC LIMIT 1)
         AND estado = 'CODIGO_ENVIADO' AND codigo_expira > now() AND intentos < $2
       RETURNING id, codigo_hash`, [u.id, CODIGO_INTENTOS]) : { rows: [] };
    const sol = rows[0];
    const coincide = await bcrypt.compare(codigo, sol?.codigo_hash || HASH_FALSO);
    if (!u || !sol || !coincide) return noVale();

    const hash = await bcrypt.hash(nueva, 10);
    client = await pgPool.connect();
    await client.query('BEGIN');
    const usado = await client.query(
      `UPDATE usuarios_contrasenas SET estado = 'COMPLETADO', completado_en = now(), codigo_hash = NULL, ip_cambio = $2
       WHERE id = $1 AND estado = 'CODIGO_ENVIADO'`, [sol.id, req.ip || null]);
    if (!usado.rowCount) { await client.query('ROLLBACK'); return noVale(); }
    await client.query('UPDATE usuarios SET password_hash = $1, debe_cambiar_password = false, password_cambiada_en = $3, actualizado_en = now() WHERE id = $2', [hash, u.id, new Date()]);
    await client.query('COMMIT');
    invalidarSesiones();
    limpiarFallos(usuario, req.ip);
    res.json({ success: true });
  } catch (e) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('❌ /auth/recuperar/cambiar:', e); res.status(500).json({ success: false, message: 'No se pudo cambiar la contraseña.' });
  } finally { if (client) client.release(); }
});

// GET /usuarios/recuperaciones — solicitudes e historial de cambios de contraseña (solo admin).
app.get('/usuarios/recuperaciones', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureUsuariosSchema();
    const { rows } = await pgPool.query(`
      SELECT c.id, c.tipo, c.usuario, c.nombre, u.rol, u.sede, c.solicitado_en, c.ip, c.navegador,
             c.atendido_por, c.atendido_en, c.codigo_expira, c.intentos, c.completado_en,
             CASE WHEN c.estado = 'CODIGO_ENVIADO' AND (c.codigo_expira <= now() OR c.intentos >= ${CODIGO_INTENTOS}) THEN 'VENCIDO' ELSE c.estado END AS estado
      FROM usuarios_contrasenas c LEFT JOIN usuarios u ON u.id = c.usuario_id
      ORDER BY (c.estado = 'PENDIENTE') DESC, c.id DESC LIMIT 300`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /usuarios/recuperaciones', e); res.status(500).json({ success: false, message: 'No se pudieron obtener las solicitudes.' }); }
});

// POST /usuarios/recuperaciones/:id/codigo — genera el código (se muestra UNA vez al admin).
app.post('/usuarios/recuperaciones/:id/codigo', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureUsuariosSchema();
    const codigo = Array.from({ length: 8 }, () => CODIGO_LETRAS[crypto.randomInt(CODIGO_LETRAS.length)]).join('');
    const { rows } = await pgPool.query(
      `UPDATE usuarios_contrasenas SET estado = 'CODIGO_ENVIADO', codigo_hash = $2, codigo_expira = now() + interval '${CODIGO_MINUTOS} minutes',
              intentos = 0, atendido_por = $3, atendido_en = now()
       WHERE id = $1 AND tipo = 'RECUPERACION' AND estado IN ('PENDIENTE','CODIGO_ENVIADO')
       RETURNING usuario, nombre, codigo_expira`,
      [parseInt(req.params.id, 10) || 0, await bcrypt.hash(codigo, 10), req.usuario?.usuario || null]);
    if (!rows.length) return res.status(409).json({ success: false, message: 'Esa solicitud ya fue atendida.' });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, codigo, minutos: CODIGO_MINUTOS, ...rows[0] });
  } catch (e) { console.error('❌ POST /usuarios/recuperaciones/:id/codigo', e); res.status(500).json({ success: false, message: 'No se pudo generar el código.' }); }
});

// POST /usuarios/recuperaciones/:id/rechazar — descarta la solicitud (y anula el código si había).
app.post('/usuarios/recuperaciones/:id/rechazar', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureUsuariosSchema();
    const { rowCount } = await pgPool.query(
      `UPDATE usuarios_contrasenas SET estado = 'RECHAZADO', codigo_hash = NULL, atendido_por = $2, atendido_en = now()
       WHERE id = $1 AND tipo = 'RECUPERACION' AND estado IN ('PENDIENTE','CODIGO_ENVIADO')`,
      [parseInt(req.params.id, 10) || 0, req.usuario?.usuario || null]);
    if (!rowCount) return res.status(409).json({ success: false, message: 'Esa solicitud ya fue atendida.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /usuarios/recuperaciones/:id/rechazar', e); res.status(500).json({ success: false, message: 'No se pudo rechazar la solicitud.' }); }
});

// GET /auth/marca?usuario=... — sede del usuario (sin contraseña), para personalizar la marca
// del login. Es PÚBLICA: no dice el rol (salvo el del jefe Realzza general, sede 'todas', que no
// se reconoce solo por la sede) y responde null igual para un administrador que para un usuario
// que no existe, para no revelar qué cuenta administra el sistema.
app.get('/auth/marca', limiteMarca, async (req, res) => {
  const usuario = (req.query.usuario || '').toString().trim();
  if (!pgPool || !usuario) return res.json(null);
  try {
    await ensureUsuariosSchema();
    const { rows } = await pgPool.query('SELECT sede, rol, modulos FROM usuarios WHERE lower(usuario) = lower($1) LIMIT 1', [usuario]);
    const r = rows[0];
    if (!r || (r.rol || '').trim().toLowerCase() === 'admin') return res.json(null);
    const jefeGeneral = ['gerente', 'supervisor'].includes((r.rol || '').toLowerCase()) && (r.sede || '').toLowerCase() === 'todas';
    res.json(jefeGeneral ? { sede: r.sede, rol: r.rol, modulos: r.modulos || [] } : { sede: r.sede || '' });
  } catch (e) { console.error('❌ /auth/marca:', e.message); res.json(null); }
});

// Registro de gestión (POST /gestion) → movido a gestion-service (:4004).

// ─────────────────────────────────────────────────────────────────────────────
// 🗺️ Optimización de rutas: POST /maps/optimizar
//
// El frontend envía la lista completa de puntos. Aquí (y SOLO aquí) usamos la
// API Key de Google Maps —vive en la variable de entorno GOOGLE_MAPS_API_KEY,
// nunca en el cliente— para pedir a la ROUTES API (computeRoutes) el orden
// óptimo de los waypoints intermedios (optimizeWaypointOrder: true →
// routes[0].optimizedIntermediateWaypointIndex).
//
// Nota: usamos la Routes API (routes.googleapis.com) en lugar de la Directions
// API "legacy", que Google ya no habilita en proyectos nuevos.
//
// Body esperado:
//   { "coordenadas": [ { "lat": -6.77, "lng": -79.84, "id": "A", "nombre": "Sede" }, ... ],
//     "travelmode": "driving" }   // driving | walking | bicycling | transit
//
// Respuesta:
//   { success, waypointOrder, puntosOptimizados, distanciaMetros, duracionSegundos }
// ─────────────────────────────────────────────────────────────────────────────
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY;

// Mapea el modo del frontend al enum de la Routes API.
const TRAVEL_MODE_MAP = {
  driving: 'DRIVE',
  walking: 'WALK',
  bicycling: 'BICYCLE',
  transit: 'TRANSIT',
};

app.post('/maps/optimizar', async (req, res) => {
  const { coordenadas, travelmode = 'driving' } = req.body || {};

  if (!Array.isArray(coordenadas) || coordenadas.length < 2) {
    return res.status(400).json({
      success: false,
      message: 'Se requieren al menos 2 coordenadas (origen y destino).',
    });
  }
  if (!GOOGLE_MAPS_API_KEY) {
    return res.status(500).json({
      success: false,
      message: 'Falta configurar GOOGLE_MAPS_API_KEY en el servidor.',
    });
  }

  const esValida = (c) =>
    c && typeof c.lat === 'number' && typeof c.lng === 'number' &&
    c.lat >= -90 && c.lat <= 90 && c.lng >= -180 && c.lng <= 180;

  if (!coordenadas.every(esValida)) {
    return res.status(400).json({ success: false, message: 'Hay coordenadas inválidas.' });
  }

  try {
    const waypoint = (c) => ({ location: { latLng: { latitude: c.lat, longitude: c.lng } } });
    const origin = coordenadas[0];
    const destination = coordenadas[coordenadas.length - 1];
    const intermedios = coordenadas.slice(1, -1);

    const body = {
      origin: waypoint(origin),
      destination: waypoint(destination),
      travelMode: TRAVEL_MODE_MAP[travelmode] || 'DRIVE',
    };
    if (intermedios.length > 0) {
      body.intermediates = intermedios.map(waypoint);
      // 🔑 Parámetro crítico que pide a Google reordenar los waypoints.
      body.optimizeWaypointOrder = true;
    }

    const apiRes = await fetch(
      'https://routes.googleapis.com/directions/v2:computeRoutes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
          'X-Goog-FieldMask':
            'routes.optimizedIntermediateWaypointIndex,routes.distanceMeters,routes.duration',
        },
        body: JSON.stringify(body),
      },
    );
    const data = await apiRes.json();

    if (!apiRes.ok || !data.routes?.length) {
      return res.status(502).json({
        success: false,
        message: `Google Routes: ${data?.error?.status || apiRes.status}${data?.error?.message ? ' — ' + data.error.message : ''}`,
      });
    }

    const route = data.routes[0];
    // Orden óptimo de los intermedios (índices 0-based del tramo intermedio).
    const waypointOrder = route.optimizedIntermediateWaypointIndex || [];

    // Reconstruir la lista completa ya ordenada: origen + intermedios óptimos + destino.
    const intermediosOrdenados = waypointOrder.map((i) => intermedios[i]);
    const puntosOptimizados = [origin, ...intermediosOrdenados, destination];

    // Totales (duration viene como string tipo "1234s").
    const distanciaMetros = route.distanceMeters || 0;
    const duracionSegundos = parseInt(String(route.duration || '0').replace('s', ''), 10) || 0;

    res.json({
      success: true,
      waypointOrder,
      puntosOptimizados,
      distanciaMetros,
      duracionSegundos,
    });
  } catch (error) {
    console.error('❌ Error en /maps/optimizar:', error);
    res.status(500).json({ success: false, message: 'Error al optimizar la ruta.' });
  }
});

// Helper compartido: normaliza a texto (o null si vacío). Usado por gestion-realzza
// y gestion-call. (Ventas/margen se movieron a ventas-service.)
function toStr(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

// ─────────────────────────────────────────────────────────────────────────────
// 👤 USUARIOS → PostgreSQL (Neon). Contraseñas hasheadas con bcrypt.
// Reemplaza (con fallback) al sheet 'usuarios'. CRUD para el módulo Seguridad.
// ─────────────────────────────────────────────────────────────────────────────
let usuariosSchemaLista = false;
async function ensureUsuariosSchema() {
  if (!pgPool || usuariosSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS usuarios (
      id             BIGSERIAL PRIMARY KEY,
      usuario        TEXT UNIQUE NOT NULL,
      password_hash  TEXT NOT NULL,
      nombre         TEXT,
      rol            TEXT,
      sede           TEXT,
      activo         BOOLEAN NOT NULL DEFAULT true,
      creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Identidad del vendedor (para "Mi Panel"): su nombre exacto + canal (sede/call/realzza).
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS vendedor TEXT;
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS canal    TEXT;
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS sedes    JSONB;
    -- Permisos POR USUARIO: lista de módulos (JSONB). NULL = usa el default por rol-perfil.
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS modulos  JSONB;
    -- Vínculo con el CAP: DNI del asesor (usuario/clave por defecto) + forzar cambio 1er login.
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS dni      TEXT;
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS debe_cambiar_password BOOLEAN NOT NULL DEFAULT false;
    -- Carro de reparto asignado (rol chofer): AZUL / VERDE / NARANJA.
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS vehiculo TEXT;
    -- Último cambio de contraseña: los tokens de sesión anteriores dejan de valer.
    ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS password_cambiada_en TIMESTAMPTZ;
    -- Registro de recuperaciones ("olvidé mi contraseña") y de todo cambio de contraseña.
    CREATE TABLE IF NOT EXISTS usuarios_contrasenas (
      id             BIGSERIAL PRIMARY KEY,
      tipo           TEXT NOT NULL,          -- RECUPERACION | CAMBIO_PROPIO | CAMBIO_ADMIN
      estado         TEXT NOT NULL,          -- PENDIENTE | CODIGO_ENVIADO | COMPLETADO | RECHAZADO
      usuario_id     BIGINT,
      usuario        TEXT NOT NULL,
      nombre         TEXT,
      solicitado_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
      ip             TEXT, navegador TEXT,
      atendido_por   TEXT, atendido_en TIMESTAMPTZ,
      codigo_hash    TEXT, codigo_expira TIMESTAMPTZ, intentos INTEGER NOT NULL DEFAULT 0,
      ip_cambio      TEXT, completado_en TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS ix_usuarios_contrasenas_usr ON usuarios_contrasenas (usuario_id, id DESC);
    ALTER TABLE usuarios_contrasenas ENABLE ROW LEVEL SECURITY;
  `);
  usuariosSchemaLista = true;
}

// Migración única: si la tabla está vacía, importa los usuarios del sheet (hasheando).
async function migrarUsuariosDesdeSheet() {
  if (!pgPool) return;
  await ensureUsuariosSchema();
  const { rows } = await pgPool.query('SELECT COUNT(*)::int AS n FROM usuarios');
  if (rows[0].n > 0) return;
  try {
    const config = sheetsConfigs['usuarios'];
    const auth = googleAuthConfigs[config.authKey];
    const client = await auth.getClient();
    const sheets = google.sheets({ version: 'v4', auth: client });
    const resp = await sheets.spreadsheets.values.get({ spreadsheetId: config.spreadsheetId, range: config.range });
    const data = resp.data.values;
    if (!data || data.length < 2) return;
    const [headers, ...filas] = data;
    const idx = (c) => headers.indexOf(c);
    let n = 0;
    for (const row of filas) {
      const usuario = (row[idx('usuario')] || '').toString().trim();
      const pass = (row[idx('password')] || '').toString();
      if (!usuario || !pass) continue;
      const hash = await bcrypt.hash(pass, 10);
      const activo = (row[idx('activo')] || '').toString().trim().toUpperCase() === 'SI';
      await pgPool.query(
        `INSERT INTO usuarios (usuario, password_hash, nombre, rol, sede, activo)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (usuario) DO NOTHING`,
        [usuario, hash, (row[idx('nombre')] || '').toString().trim(),
         (row[idx('rol')] || '').toString().trim(), (row[idx('sede')] || '').toString().trim(), activo]
      );
      n++;
    }
    console.log(`🔐 Migrados ${n} usuarios del sheet a la BD.`);
  } catch (e) {
    console.error('⚠️ No se pudo migrar usuarios del sheet:', e.message);
  }
}

// Tras cualquier cambio de usuarios, la siguiente petición relee rol/estado de la BD.
app.use('/usuarios', (req, res, next) => {
  if (req.method !== 'GET') res.on('finish', invalidarSesiones);
  next();
});

// GET /usuarios — lista (sin el hash).
app.get('/usuarios', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureUsuariosSchema();
    // Quien no es administrador (módulo Logística) solo recibe choferes y almaceneros, sin DNI ni permisos.
    if (!esAdmin(req)) {
      const { rows } = await pgPool.query(
        `SELECT id, nombre, rol, vehiculo, activo FROM usuarios WHERE lower(rol) IN ('chofer','almacenero') ORDER BY nombre`);
      return res.json(rows);
    }
    const { rows } = await pgPool.query(
      'SELECT id, usuario, nombre, rol, sede, sedes, vendedor, canal, modulos, activo, dni, debe_cambiar_password, vehiculo, creado_en, actualizado_en FROM usuarios ORDER BY usuario'
    );
    res.json(rows);
  } catch (e) { console.error('❌ GET /usuarios', e); res.status(500).json({ success: false, message: 'No se pudieron obtener los usuarios.' }); }
});

// POST /usuarios — crea (hashea la contraseña).
app.post('/usuarios', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  const usuario = (b.usuario || '').toString().trim();
  const password = (b.password || '').toString();
  if (!usuario || !password) return res.status(400).json({ success: false, message: 'Usuario y contraseña son obligatorios.' });
  try {
    await ensureUsuariosSchema();
    const hash = await bcrypt.hash(password, 10);
    const modulos = Array.isArray(b.modulos) ? JSON.stringify(b.modulos) : null;
    const sedesArr = Array.isArray(b.sedes) ? b.sedes.filter(Boolean) : [];
    const sedesJson = sedesArr.length ? JSON.stringify(sedesArr) : null;
    const sedePrincipal = ((b.sede || '').toString().trim()) || sedesArr[0] || '';
    const { rows } = await pgPool.query(
      `INSERT INTO usuarios (usuario, password_hash, nombre, rol, sede, vendedor, canal, modulos, sedes, activo, dni, debe_cambiar_password, vehiculo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13)
       RETURNING id, usuario, nombre, rol, sede, sedes, vendedor, canal, modulos, activo, dni, vehiculo`,
      [usuario, hash, (b.nombre || '').toString().trim(), (b.rol || '').toString().trim(),
       sedePrincipal,
       (b.vendedor || '').toString().trim() || null, (b.canal || '').toString().trim() || null,
       modulos, sedesJson, b.activo !== false,
       (b.dni || '').toString().trim() || null, !!b.debe_cambiar_password,
       (b.vehiculo || '').toString().trim().toUpperCase() || null]
    );
    res.json({ success: true, usuario: rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ success: false, message: 'Ya existe un usuario con ese nombre de acceso.' });
    console.error('❌ POST /usuarios', e); res.status(500).json({ success: false, message: 'No se pudo crear el usuario.' });
  }
});

// 👥 ALTA MASIVA de usuarios de una SEDE desde el CAP (cap_asesores ACTIVO con DNI).
// Crea un usuario "vendedor de sede" por cada asesor: usuario=DNI, contraseña=DNI, canal=sede,
// forzar cambio en el 1er login. Omite los que ya existen (por usuario o DNI).
//   GET  /usuarios/bulk-cap?sede=lambayeque → previsualiza (quiénes se crearían / ya existen)
//   POST /usuarios/bulk-cap { sede }        → crea los que faltan y devuelve el resumen.
function normSedeKey(s) {
  return (s || '').toString().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/ñ/g, 'n').replace(/[^a-z0-9]/g, '').replace(/^sederelenor/, '');
}
// Asesores ACTIVOS con DNI de la sede (normalizada) + si ya tienen usuario creado.
async function capAsesoresDeSede(sedeKey) {
  const { rows } = await pgPool.query(`
    SELECT c.vendedor, TRIM(c.dni) AS dni,
      EXISTS(SELECT 1 FROM usuarios u WHERE u.usuario = TRIM(c.dni) OR u.dni = TRIM(c.dni)
             OR UPPER(TRIM(u.vendedor)) = UPPER(TRIM(c.vendedor))) AS existe
    FROM cap_asesores c
    WHERE c.estado = 'ACTIVO' AND c.dni IS NOT NULL AND TRIM(c.dni) <> ''
      AND regexp_replace(lower(translate(c.sede,'ñÑ','nn')),'[^a-z0-9]','','g') = $1
    ORDER BY c.vendedor`, [sedeKey]);
  return rows;
}
app.get('/usuarios/bulk-cap', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureUsuariosSchema(); await ensureCapSchema();
    const sedeKey = normSedeKey(req.query.sede);
    if (!sedeKey) return res.status(400).json({ success: false, message: 'Falta la sede.' });
    const filas = await capAsesoresDeSede(sedeKey);
    res.json({
      success: true, sede: sedeKey, total: filas.length,
      nuevos: filas.filter(f => !f.existe).length,
      existentes: filas.filter(f => f.existe).length,
      detalle: filas,
    });
  } catch (e) { console.error('❌ GET /usuarios/bulk-cap', e); res.status(500).json({ success: false, message: 'No se pudo leer el CAP.' }); }
});
app.post('/usuarios/bulk-cap', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureUsuariosSchema(); await ensureCapSchema();
    const body = req.body || {};
    const sedeKey = normSedeKey(body.sede);
    if (!sedeKey) return res.status(400).json({ success: false, message: 'Falta la sede.' });
    // Permisos: si viene un array `modulos`, se asigna EXPLÍCITO a todos; si no, NULL = default rol-perfil.
    const modulos = Array.isArray(body.modulos) ? JSON.stringify(body.modulos.filter(Boolean)) : null;
    // Realzza (Chiclayo/Piura/Lima) es un canal propio — canal='sede' (piso) los haría
    // invisibles para canalDeUsuario() salvo por el fallback de texto; con 'realzza' el
    // canal queda explícito y correcto desde el alta.
    const canal = sedeKey.startsWith('realzza') ? 'realzza' : 'sede';
    const filas = await capAsesoresDeSede(sedeKey);
    const creados = [], omitidos = [];
    for (const f of filas) {
      if (f.existe) { omitidos.push({ vendedor: f.vendedor, dni: f.dni, motivo: 'ya existe' }); continue; }
      const dni = (f.dni || '').toString().trim();
      try {
        const hash = await bcrypt.hash(dni, 10);
        const { rowCount } = await pgPool.query(
          `INSERT INTO usuarios (usuario, password_hash, nombre, rol, sede, vendedor, canal, modulos, sedes, activo, dni, debe_cambiar_password)
           VALUES ($1,$2,$3,'vendedor',$4,$5,$8,$9::jsonb,$6::jsonb,true,$7,true)
           ON CONFLICT (usuario) DO NOTHING`,
          [dni, hash, f.vendedor, sedeKey, f.vendedor, JSON.stringify([sedeKey]), dni, canal, modulos]
        );
        if (rowCount > 0) creados.push({ vendedor: f.vendedor, dni, usuario: dni });
        else omitidos.push({ vendedor: f.vendedor, dni, motivo: 'ya existe' });
      } catch (e) { omitidos.push({ vendedor: f.vendedor, dni, motivo: 'error' }); }
    }
    res.json({ success: true, sede: sedeKey, creados: creados.length, omitidos: omitidos.length, detalle: { creados, omitidos } });
  } catch (e) { console.error('❌ POST /usuarios/bulk-cap', e); res.status(500).json({ success: false, message: 'No se pudo crear los usuarios.' }); }
});

// PUT /usuarios/:id — edita; si mandan password (no vacío) se rehashea.
app.put('/usuarios/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  const id = parseInt(req.params.id, 10);
  const usuario = (b.usuario || '').toString().trim();
  if (!usuario) return res.status(400).json({ success: false, message: 'El usuario es obligatorio.' });
  try {
    await ensureUsuariosSchema();
    const sedesArr = Array.isArray(b.sedes) ? b.sedes.filter(Boolean) : [];
    const sedesJson = sedesArr.length ? JSON.stringify(sedesArr) : null;
    const sedePrincipal = ((b.sede || '').toString().trim()) || sedesArr[0] || '';
    const campos = ['usuario = $2', 'nombre = $3', 'rol = $4', 'sede = $5', 'activo = $6',
                    'vendedor = $7', 'canal = $8', 'sedes = $9::jsonb', 'actualizado_en = now()'];
    const params = [id, usuario, (b.nombre || '').toString().trim(), (b.rol || '').toString().trim(),
                    sedePrincipal, b.activo !== false,
                    (b.vendedor || '').toString().trim() || null, (b.canal || '').toString().trim() || null,
                    sedesJson];
    if (b.dni !== undefined) { params.push((b.dni || '').toString().trim() || null); campos.push(`dni = $${params.length}`); }
    if (b.debe_cambiar_password !== undefined) { params.push(!!b.debe_cambiar_password); campos.push(`debe_cambiar_password = $${params.length}`); }
    if (b.vehiculo !== undefined) { params.push((b.vehiculo || '').toString().trim().toUpperCase() || null); campos.push(`vehiculo = $${params.length}`); }
    if (b.password && b.password.toString().trim() !== '') {
      const hash = await bcrypt.hash(b.password.toString(), 10);
      params.push(hash);
      campos.push(`password_hash = $${params.length}`);
      params.push(new Date());
      campos.push(`password_cambiada_en = $${params.length}`);
    }
    const { rows } = await pgPool.query(
      `UPDATE usuarios SET ${campos.join(', ')} WHERE id = $1
       RETURNING id, usuario, nombre, rol, sede, sedes, vendedor, canal, activo`, params
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
    if (b.password && b.password.toString().trim() !== '') await registrarCambioClave(pgPool, req, rows[0], 'CAMBIO_ADMIN', req.usuario?.usuario);
    res.json({ success: true, usuario: rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ success: false, message: 'Ya existe un usuario con ese nombre de acceso.' });
    console.error('❌ PUT /usuarios/:id', e); res.status(500).json({ success: false, message: 'No se pudo actualizar el usuario.' });
  }
});

// PATCH /usuarios/:id/estado — activar / desactivar.
app.patch('/usuarios/:id/estado', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const id = parseInt(req.params.id, 10);
  const activo = !!(req.body && req.body.activo);
  try {
    await ensureUsuariosSchema();
    const { rows } = await pgPool.query(
      'UPDATE usuarios SET activo = $2, actualizado_en = now() WHERE id = $1 RETURNING id, usuario, activo', [id, activo]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
    res.json({ success: true, usuario: rows[0] });
  } catch (e) { console.error('❌ PATCH /usuarios/:id/estado', e); res.status(500).json({ success: false, message: 'No se pudo cambiar el estado.' }); }
});

// DELETE /usuarios/:id — borra el usuario de la BD (real, no solo desactivar).
// Guardia: no permite borrar el ÚLTIMO admin activo (evita quedarse sin acceso).
app.delete('/usuarios/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ success: false, message: 'Id inválido.' });
  try {
    await ensureUsuariosSchema();
    const { rows: objetivo } = await pgPool.query('SELECT id, usuario, rol FROM usuarios WHERE id = $1', [id]);
    if (!objetivo.length) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
    if ((objetivo[0].rol || '').toLowerCase() === 'admin') {
      const { rows: adm } = await pgPool.query(`SELECT COUNT(*)::int n FROM usuarios WHERE LOWER(rol) = 'admin' AND activo = true`);
      if (adm[0].n <= 1) return res.status(409).json({ success: false, message: 'No se puede eliminar el único administrador.' });
    }
    await pgPool.query('DELETE FROM usuarios WHERE id = $1', [id]);
    res.json({ success: true, id, usuario: objetivo[0].usuario });
  } catch (e) { console.error('❌ DELETE /usuarios/:id', e); res.status(500).json({ success: false, message: 'No se pudo eliminar el usuario.' }); }
});

// PATCH /usuarios/:id/modulos — permisos POR USUARIO (lista de módulos). null = usa default rol-perfil.
app.patch('/usuarios/:id/modulos', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const id = parseInt(req.params.id, 10);
  const modulos = Array.isArray(req.body && req.body.modulos) ? JSON.stringify(req.body.modulos) : null;
  try {
    await ensureUsuariosSchema();
    const { rows } = await pgPool.query(
      'UPDATE usuarios SET modulos = $2::jsonb, actualizado_en = now() WHERE id = $1 RETURNING id, usuario, modulos', [id, modulos]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
    res.json({ success: true, usuario: rows[0] });
  } catch (e) { console.error('❌ PATCH /usuarios/:id/modulos', e); res.status(500).json({ success: false, message: 'No se pudieron guardar los permisos.' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔑 PERMISOS (matriz Rol+Perfil → módulos) → PostgreSQL (Neon).
// Reemplaza el localStorage del navegador para que Seguridad sea centralizada.
// ─────────────────────────────────────────────────────────────────────────────
let permisosSchemaLista = false;
async function ensurePermisosSchema() {
  if (!pgPool || permisosSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS permisos (
      clave          TEXT PRIMARY KEY,
      modulos        JSONB NOT NULL DEFAULT '[]'::jsonb,
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  permisosSchemaLista = true;
}

// GET /permisos → { 'gerente-call': [...módulos], ... }
app.get('/permisos', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensurePermisosSchema();
    const { rows } = await pgPool.query('SELECT clave, modulos FROM permisos');
    const map = {};
    rows.forEach(r => { map[r.clave] = r.modulos || []; });
    res.json(map);
  } catch (e) { console.error('❌ GET /permisos', e); res.status(500).json({ success: false, message: 'No se pudieron obtener los permisos.' }); }
});

// PUT /permisos → body = { clave: [módulos], ... } (upsert de todas las claves).
app.put('/permisos', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const map = req.body || {};
  try {
    await ensurePermisosSchema();
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      for (const [clave, modulos] of Object.entries(map)) {
        await client.query(
          `INSERT INTO permisos (clave, modulos, actualizado_en) VALUES ($1, $2::jsonb, now())
           ON CONFLICT (clave) DO UPDATE SET modulos = EXCLUDED.modulos, actualizado_en = now()`,
          [clave, JSON.stringify(Array.isArray(modulos) ? modulos : [])]
        );
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /permisos', e); res.status(500).json({ success: false, message: 'No se pudieron guardar los permisos.' }); }
});

// POST /permisos/revocar-aula-virtual?key=... — one-shot: quita aula-virtual y
// aula-virtual-admin de TODAS las claves rol-perfil (tabla permisos) y de cualquier
// override individual (usuarios.modulos). Transaccional e idempotente (re-ejecutarlo
// no afecta nada si ya no queda el módulo en ningún lado).
app.post('/permisos/revocar-aula-virtual', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (req.query.key !== 'revocar-aula-2026') return res.status(403).json({ success: false, message: 'Clave inválida.' });
  const client = await pgPool.connect();
  try {
    await ensurePermisosSchema();
    await client.query('BEGIN');
    const perm = await client.query(`
      UPDATE permisos SET modulos = (modulos - 'aula-virtual') - 'aula-virtual-admin', actualizado_en = now()
      WHERE modulos ? 'aula-virtual' OR modulos ? 'aula-virtual-admin'
      RETURNING clave`);
    const usr = await client.query(`
      UPDATE usuarios SET modulos = (modulos - 'aula-virtual') - 'aula-virtual-admin', actualizado_en = now()
      WHERE modulos IS NOT NULL AND (modulos ? 'aula-virtual' OR modulos ? 'aula-virtual-admin')
      RETURNING id, usuario`);
    await client.query('COMMIT');
    res.json({
      success: true,
      clavesActualizadas: perm.rows.map(r => r.clave),
      usuariosActualizados: usr.rows.map(r => r.usuario),
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ POST /permisos/revocar-aula-virtual', e);
    res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  } finally { client.release(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 📋 GESTIÓN REALZZA → PostgreSQL (Neon). Reemplaza el Google Form de campo.
// La tabla guarda las 29 columnas del form + marca_temporal (real) + origen.
// GET devuelve las MISMAS cabeceras de la hoja para que los módulos que hoy
// consumen /data/campo funcionen igual cambiando una sola línea.
// ─────────────────────────────────────────────────────────────────────────────

// Columnas de la tabla, en el orden del INSERT.
const GRZ_COLS = [
  'marca_temporal', 'marca_temporal_raw', 'asesor_realzza', 'sede', 'tipo_base',
  'dni_cliente', 'celular_gestionado', 'estado_gestion', 'medio_primer_contacto',
  'resultado_gestion', 'producto_interes', 'motivo_interes', 'motivo_agendamiento',
  'fecha_interes_agendamiento', 'hora_interes_agendamiento', 'comentario_agendamiento',
  'fecha_interes_derivacion', 'hora_interes_derivacion', 'comentario_derivacion',
  'motivo_no_interes', 'comentario_no_interes', 'motivo_no_atendible', 'comentario_no_atendible',
  'motivos_tercero_relacionado', 'fecha_rellamada', 'hora_rellamada', 'numero_titular_actual',
  'motivo_no_contacto', 'motivo_no_cierre', 'comentario_venta_no_concretada', 'origen',
];

let grzSchemaLista = false;
async function ensureGestionRealzzaSchema() {
  if (!pgPool || grzSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion_realzza (
      id                            BIGSERIAL PRIMARY KEY,
      marca_temporal                TIMESTAMP,
      marca_temporal_raw            TEXT,
      asesor_realzza                TEXT,
      sede                          TEXT,
      tipo_base                     TEXT,
      dni_cliente                   TEXT,
      celular_gestionado            TEXT,
      estado_gestion                TEXT,
      medio_primer_contacto         TEXT,
      resultado_gestion             TEXT,
      producto_interes              TEXT,
      motivo_interes                TEXT,
      motivo_agendamiento           TEXT,
      fecha_interes_agendamiento    TEXT,
      hora_interes_agendamiento     TEXT,
      comentario_agendamiento       TEXT,
      fecha_interes_derivacion      TEXT,
      hora_interes_derivacion       TEXT,
      comentario_derivacion         TEXT,
      motivo_no_interes             TEXT,
      comentario_no_interes         TEXT,
      motivo_no_atendible           TEXT,
      comentario_no_atendible       TEXT,
      motivos_tercero_relacionado   TEXT,
      fecha_rellamada               TEXT,
      hora_rellamada                TEXT,
      numero_titular_actual         TEXT,
      motivo_no_contacto            TEXT,
      motivo_no_cierre              TEXT,
      comentario_venta_no_concretada TEXT,
      origen                        TEXT NOT NULL DEFAULT 'app',
      creado_en                     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_grz_marca  ON gestion_realzza (marca_temporal);
    CREATE INDEX IF NOT EXISTS ix_grz_asesor ON gestion_realzza (asesor_realzza);
    CREATE INDEX IF NOT EXISTS ix_grz_dni    ON gestion_realzza (dni_cliente);
  `);
  grzSchemaLista = true;
}

// "14/10/2025 9:18:07" → Date. Devuelve null si no parsea.
function parseMarcaTemporal(s) {
  if (!s) return null;
  const [fecha, hora] = s.toString().trim().split(' ');
  const [d, m, y] = (fecha || '').split('/').map(Number);
  if (!d || !m || !y) return null;
  const [hh = 0, mm = 0, ss = 0] = (hora || '').split(':').map(Number);
  const dt = new Date(y, m - 1, d, hh || 0, mm || 0, ss || 0);
  return isNaN(dt) ? null : dt;
}
function formatMarca(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()} ${d.getHours()}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Fecha/hora actual en Perú (America/Lima, UTC-5) SIN depender de la zona del
// servidor (en Render es UTC → +5h). Devuelve:
//  - ts:  'yyyy-mm-dd HH:mm:ss'  para la columna TIMESTAMP (se guarda tal cual).
//  - raw: 'd/m/yyyy H:mm:ss'     mismo formato que formatMarca (marca_temporal_raw).
function ahoraLima() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const p = {};
  for (const x of parts) if (x.type !== 'literal') p[x.type] = x.value;
  const hh = p.hour === '24' ? '00' : p.hour;   // Intl a veces da '24' a medianoche
  return {
    ts: `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`,
    raw: `${+p.day}/${+p.month}/${+p.year} ${+hh}:${p.minute}:${p.second}`,
  };
}

// Fila de la hoja (objeto por cabecera) → arreglo en el orden de GRZ_COLS.
function mapRealzzaRow(r, origen) {
  return [
    parseMarcaTemporal(r['Marca temporal']),
    toStr(r['Marca temporal']),
    toStr(r['ASESOR REALZZA']), toStr(r['SEDE']), toStr(r['TIPO DE BASE']),
    toStr(r['DNI CLIENTE']), toStr(r['CELULAR GESTIONADO']), toStr(r['ESTADO DE GESTIÓN']),
    toStr(r['MEDIO DE PRIMER CONTACTO']), toStr(r['RESULTADO DE GESTIÓN']), toStr(r['PRODUCTO INTERÉS']),
    toStr(r['MOTIVO INTERÉS']), toStr(r['MOTIVO AGENDAMIENTO']), toStr(r['FECHA DE INTERÉS AGENDAMIENTO']),
    toStr(r['HORA APROXIMADA INTERÉS AGENDAMIENTO']), toStr(r['COMENTARIO ADICIONAL AGENDAMIENTO']),
    toStr(r['FECHA DE INTERÉS DERIVACIÓN']), toStr(r['HORA APROXIMADA INTERÉS DERIVACIÓN']),
    toStr(r['COMENTARIO ADICIONAL DERIVACIÓN']), toStr(r['MOTIVO NO INTERÉS']), toStr(r['COMENTARIO ADICIONAL NO INTERÉS']),
    toStr(r['MOTIVO NO ATENDIBLE']), toStr(r['COMENTARIO ADICIONAL NO ATENDIBLE']), toStr(r['MOTIVOS TERCERO RELACIONADO']),
    toStr(r['FECHA DE RE-LLAMADA']), toStr(r['HORA DE RELLAMADA']), toStr(r['NÚMERO TITULAR ACTUAL']),
    toStr(r['MOTIVO NO CONTACTO']), toStr(r['MOTIVO DE NO CIERRE']), toStr(r['COMENTARIO VENTA NO CONCRETADA']),
    origen,
  ];
}

// Fila de la BD → objeto con las MISMAS cabeceras de la hoja (para los consumidores).
function grzRowToSheet(row) {
  return {
    id: row.id,
    'Marca temporal': row.marca_temporal_raw || '',
    'ASESOR REALZZA': row.asesor_realzza || '',
    'SEDE': row.sede || '',
    'TIPO DE BASE': row.tipo_base || '',
    'DNI CLIENTE': row.dni_cliente || '',
    'CELULAR GESTIONADO': row.celular_gestionado || '',
    'ESTADO DE GESTIÓN': row.estado_gestion || '',
    'MEDIO DE PRIMER CONTACTO': row.medio_primer_contacto || '',
    'RESULTADO DE GESTIÓN': row.resultado_gestion || '',
    'PRODUCTO INTERÉS': row.producto_interes || '',
    'MOTIVO INTERÉS': row.motivo_interes || '',
    'MOTIVO AGENDAMIENTO': row.motivo_agendamiento || '',
    'FECHA DE INTERÉS AGENDAMIENTO': row.fecha_interes_agendamiento || '',
    'HORA APROXIMADA INTERÉS AGENDAMIENTO': row.hora_interes_agendamiento || '',
    'COMENTARIO ADICIONAL AGENDAMIENTO': row.comentario_agendamiento || '',
    'FECHA DE INTERÉS DERIVACIÓN': row.fecha_interes_derivacion || '',
    'HORA APROXIMADA INTERÉS DERIVACIÓN': row.hora_interes_derivacion || '',
    'COMENTARIO ADICIONAL DERIVACIÓN': row.comentario_derivacion || '',
    'MOTIVO NO INTERÉS': row.motivo_no_interes || '',
    'COMENTARIO ADICIONAL NO INTERÉS': row.comentario_no_interes || '',
    'MOTIVO NO ATENDIBLE': row.motivo_no_atendible || '',
    'COMENTARIO ADICIONAL NO ATENDIBLE': row.comentario_no_atendible || '',
    'MOTIVOS TERCERO RELACIONADO': row.motivos_tercero_relacionado || '',
    'FECHA DE RE-LLAMADA': row.fecha_rellamada || '',
    'HORA DE RELLAMADA': row.hora_rellamada || '',
    'NÚMERO TITULAR ACTUAL': row.numero_titular_actual || '',
    'MOTIVO NO CONTACTO': row.motivo_no_contacto || '',
    'MOTIVO DE NO CIERRE': row.motivo_no_cierre || '',
    'COMENTARIO VENTA NO CONCRETADA': row.comentario_venta_no_concretada || '',
  };
}

// (Removido) La gestión Realzza ya NO se migra desde Google Sheets: se registra
// directo en la BD (tabla gestion_realzza, POST /gestion-realzza) y se lee de ahí.

// ─────────────────────────────────────────────────────────────────────────────
// 🏬 GESTIÓN SEDES — DERIVACIÓN (Lambayeque / Ferreñafe) → tabla `gestion_sedes_deriv`
// Formulario de Google independiente; se sincroniza a la BD para poder cruzarlo con
// `ventas` en la atribución de sedes (mismo cruce por DNI que Call/Realzza).
// ─────────────────────────────────────────────────────────────────────────────
const SD_COLS = [
  'marca_temporal', 'marca_temporal_raw', 'sede', 'asesor_lambayeque', 'asesor_ferrenafe',
  'dni_cliente', 'celular_gestionado', 'tipo_base', 'tipo_cliente', 'estado_gestion',
  'medio_primer_contacto', 'resultado_gestion', 'producto_interes', 'motivo_interes',
  'fecha_interes_derivacion', 'hora_interes_derivacion', 'comentario_derivacion',
];
let sdSchemaLista = false;
async function ensureGestionSedesDerivSchema() {
  if (!pgPool || sdSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion_sedes_deriv (
      id                    BIGSERIAL PRIMARY KEY,
      marca_temporal        TIMESTAMP,
      marca_temporal_raw    TEXT,
      sede                  TEXT,
      asesor_lambayeque     TEXT,
      asesor_ferrenafe      TEXT,
      dni_cliente           TEXT,
      celular_gestionado    TEXT,
      tipo_base             TEXT,
      tipo_cliente          TEXT,
      estado_gestion        TEXT,
      medio_primer_contacto TEXT,
      resultado_gestion     TEXT,
      producto_interes      TEXT,
      motivo_interes        TEXT,
      fecha_interes_derivacion TEXT,
      hora_interes_derivacion  TEXT,
      comentario_derivacion    TEXT,
      creado_en             TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_gsd_dni   ON gestion_sedes_deriv (dni_cliente);
    CREATE INDEX IF NOT EXISTS ix_gsd_marca ON gestion_sedes_deriv (marca_temporal);
    -- origen: 'sheet' (importado del formulario, se re-sincroniza) | 'app' (registrado por plataforma, se conserva).
    ALTER TABLE gestion_sedes_deriv ADD COLUMN IF NOT EXISTS origen TEXT NOT NULL DEFAULT 'sheet';
    -- hash de la fila del formulario → el sync solo AGREGA lo nuevo (no borra ni duplica).
    ALTER TABLE gestion_sedes_deriv ADD COLUMN IF NOT EXISTS hash_row TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_gsd_hash ON gestion_sedes_deriv (hash_row) WHERE hash_row IS NOT NULL;
  `);
  sdSchemaLista = true;
}
async function leerSedesDerivSheet() {
  const config = sheetsConfigs['sedesDeriv'];
  const auth = googleAuthConfigs[config.authKey];
  const client = await auth.getClient();
  const sheets = google.sheets({ version: 'v4', auth: client });
  const resp = await sheets.spreadsheets.values.get({ spreadsheetId: config.spreadsheetId, range: config.range });
  const rows = resp.data.values || [];
  if (rows.length < 2) return [];
  const [headersRaw, ...data] = rows;
  const seen = {}; const H = [];
  headersRaw.forEach(h => { if (!seen[h]) { seen[h] = 1; H.push(h); } else { H.push(`${h} (${seen[h]})`); seen[h]++; } });
  return data.map(row => H.reduce((acc, h, i) => { acc[h] = row[i] || ''; return acc; }, {}));
}
function mapSedesDerivRow(r) {
  return [
    parseMarcaTemporal(r['Marca temporal']),
    toStr(r['Marca temporal']),
    toStr(r['SEDE']),
    toStr(r['ASESOR LAMBAYEQUE']),
    toStr(r['ASESOR FERREÑAFE']),
    toStr(r['DNI CLIENTE']),
    toStr(r['CELULAR GESTIONADO']),
    toStr(r['TIPO DE BASE']),
    toStr(r['TIPO DE CLIENTE']),
    toStr(r['ESTADO DE GESTIÓN']),
    toStr(r['MEDIO DE PRIMER CONTACTO']),
    toStr(r['RESULTADO DE GESTIÓN']),
    toStr(r['PRODUCTO INTERÉS']),
    toStr(r['MOTIVO INTERÉS']),
    toStr(r['FECHA DE INTERÉS DERIVACIÓN']),
    toStr(r['HORA APROXIMADA INTERÉS DERIVACIÓN']),
    toStr(r['COMENTARIO ADICIONAL DERIVACIÓN']),
  ];
}
// POST /gestion-sedes-deriv/sync — reemplaza toda la tabla con lo que hay en el sheet.
app.post('/gestion-sedes-deriv/sync', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSedesDerivSchema();
    const data = await leerSedesDerivSheet();
    const filas = data.filter(r =>
      (r['Marca temporal'] || '').toString().trim() !== '' || (r['DNI CLIENTE'] || '').toString().trim() !== '');
    const crypto = require('crypto');
    const hashDeriv = (r) => crypto.createHash('sha1').update([
      toStr(r['Marca temporal']), toStr(r['DNI CLIENTE']),
      toStr(r['ASESOR LAMBAYEQUE']) || toStr(r['ASESOR FERREÑAFE']),
      toStr(r['MOTIVO INTERÉS']), toStr(r['CELULAR GESTIONADO']),
    ].join('|')).digest('hex');
    const cols = [...SD_COLS, 'hash_row'];
    const client = await pgPool.connect();
    let insertados = 0;
    try {
      // Limpieza puntual de filas 'sheet' legado sin hash (para pasar al modo aditivo).
      // Las registradas por plataforma (origen 'app') NUNCA se tocan.
      await client.query(`DELETE FROM gestion_sedes_deriv WHERE origen = 'sheet' AND hash_row IS NULL`);
      const CHUNK = 500;
      for (let i = 0; i < filas.length; i += CHUNK) {
        const chunk = filas.slice(i, i + CHUNK);
        const params = [];
        const tuples = chunk.map((r, idx) => {
          const arr = [...mapSedesDerivRow(r), hashDeriv(r)];
          const base = idx * cols.length;
          params.push(...arr);
          return '(' + cols.map((_, j) => `$${base + j + 1}`).join(',') + ')';
        });
        const rr = await client.query(
          `INSERT INTO gestion_sedes_deriv (${cols.join(',')}) VALUES ${tuples.join(',')}
           ON CONFLICT (hash_row) WHERE hash_row IS NOT NULL DO NOTHING`, params);
        insertados += rr.rowCount;
      }
    } finally { client.release(); }
    res.json({ success: true, leidas: data.length, insertados });
  } catch (e) {
    console.error('❌ POST /gestion-sedes-deriv/sync:', e);
    res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

// GET /gestion-sedes-deriv?asesor=&sede=&desde=&hasta= — lista derivaciones (para Mi Panel).
app.get('/gestion-sedes-deriv', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionSedesDerivSchema();
    res.set('Cache-Control', 'no-store');
    const FECHA = `COALESCE(marca_temporal, creado_en AT TIME ZONE 'America/Lima')`;
    const cond = [], params = [];
    if (req.query.asesor) {
      params.push(String(req.query.asesor).trim());
      cond.push(`(upper(trim(asesor_ferrenafe)) = upper(trim($${params.length})) OR upper(trim(asesor_lambayeque)) = upper(trim($${params.length})))`);
    }
    if (req.query.sede)  { params.push(`%${String(req.query.sede)}%`); cond.push(`sede ILIKE $${params.length}`); }
    if (req.query.desde) { params.push(String(req.query.desde)); cond.push(`${FECHA}::date >= $${params.length}`); }
    if (req.query.hasta) { params.push(String(req.query.hasta)); cond.push(`${FECHA}::date <= $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT id, to_char(${FECHA}, 'DD/MM/YYYY HH24:MI:SS') AS marca, sede,
              COALESCE(NULLIF(asesor_ferrenafe,''), asesor_lambayeque) AS asesor,
              dni_cliente, celular_gestionado, tipo_base, tipo_cliente, estado_gestion, resultado_gestion,
              producto_interes, motivo_interes,
              fecha_interes_derivacion, hora_interes_derivacion, comentario_derivacion, origen
       FROM gestion_sedes_deriv ${where} ORDER BY ${FECHA} DESC`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /gestion-sedes-deriv:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /gestion-sedes-deriv — registro de una derivación de venta desde la plataforma
// (origen 'app', se conserva al re-sincronizar). El asesor va a la columna de su sede.
app.post('/gestion-sedes-deriv', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  const sede = toStr(b.sede);
  const asesor = toStr(b.asesor);
  if (!sede || !asesor || !toStr(b.dni_cliente)) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (sede, asesor, dni_cliente).' });
  }
  try {
    await ensureGestionSedesDerivSchema();
    const esFerre = sede.toUpperCase().includes('FERRE');
    const t = ahoraLima();   // hora Lima (marca_temporal = t.ts, NO `new Date()` UTC → evitaba el +5h)
    const vals = [
      t.ts, t.raw, sede,
      esFerre ? '' : asesor,   // asesor_lambayeque
      esFerre ? asesor : '',   // asesor_ferrenafe
      toStr(b.dni_cliente), toStr(b.celular_gestionado), toStr(b.tipo_base), toStr(b.tipo_cliente),
      toStr(b.estado_gestion), toStr(b.medio_primer_contacto), toStr(b.resultado_gestion),
      toStr(b.producto_interes), (toStr(b.motivo_interes) || 'VENTA DERIVADA PARA CIERRE A SEDE'),
      toStr(b.fecha_interes_derivacion), toStr(b.hora_interes_derivacion), toStr(b.comentario_derivacion),
      'app',
    ];
    const cols = [...SD_COLS, 'origen'];
    const { rows } = await pgPool.query(
      `INSERT INTO gestion_sedes_deriv (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, vals);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /gestion-sedes-deriv:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /gestion-sedes-deriv/:id — editar una derivación (persiste en BD). El asesor va a la
// columna de su sede (Ferreñafe → asesor_ferrenafe, resto → asesor_lambayeque).
app.put('/gestion-sedes-deriv/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const id = String(req.params.id || '').trim();
  const b = req.body || {};
  if (!id) return res.status(400).json({ success: false, message: 'Falta id.' });
  try {
    await ensureGestionSedesDerivSchema();
    const sede = toStr(b.sede);
    const asesor = toStr(b.asesor);
    const esFerre = sede.toUpperCase().includes('FERRE');
    // Solo se editan las columnas visibles del módulo; estado_gestion / medio_primer_contacto /
    // resultado_gestion se conservan intactos (no se sobreescriben para no borrarlos).
    const { rowCount } = await pgPool.query(
      `UPDATE gestion_sedes_deriv SET
         sede = $2, asesor_lambayeque = $3, asesor_ferrenafe = $4,
         dni_cliente = $5, celular_gestionado = $6, tipo_base = $7, tipo_cliente = $8,
         producto_interes = $9, motivo_interes = $10,
         fecha_interes_derivacion = $11, hora_interes_derivacion = $12, comentario_derivacion = $13
       WHERE id = $1`,
      [id, sede, esFerre ? '' : asesor, esFerre ? asesor : '',
       toStr(b.dni_cliente), toStr(b.celular_gestionado), toStr(b.tipo_base), toStr(b.tipo_cliente),
       toStr(b.producto_interes), toStr(b.motivo_interes),
       toStr(b.fecha_interes_derivacion), toStr(b.hora_interes_derivacion), toStr(b.comentario_derivacion)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'No existe la derivación.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /gestion-sedes-deriv/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /gestion-sedes-deriv/:id — elimina una derivación de la BD.
app.delete('/gestion-sedes-deriv/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ success: false, message: 'Falta id.' });
  try {
    await ensureGestionSedesDerivSchema();
    const { rowCount } = await pgPool.query(`DELETE FROM gestion_sedes_deriv WHERE id = $1`, [id]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'No existe la derivación.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /gestion-sedes-deriv/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 👥 MAESTRO CAP (asesores por sede) — migrado de la hoja "CAP" a Postgres.
// Tabla cap_asesores editable (alta/baja/edición) desde el módulo "Maestro CAP".
// Fuente única del roster: CapSedesService ahora lee GET /cap (no la hoja).
// ═════════════════════════════════════════════════════════════════════════════
const CAP_COLS = ['vendedor', 'sede', 'supervisor', 'gerente', 'zona', 'canal', 'estado', 'dni'];
let capSchemaLista = false;
async function ensureCapSchema() {
  if (!pgPool || capSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cap_asesores (
      id             BIGSERIAL PRIMARY KEY,
      vendedor       TEXT NOT NULL,
      sede           TEXT,
      supervisor     TEXT,
      gerente        TEXT,
      zona           TEXT,
      canal          TEXT,
      estado         TEXT NOT NULL DEFAULT 'ACTIVO',
      dni            TEXT,
      creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_cap_sede   ON cap_asesores (sede);
    CREATE INDEX IF NOT EXISTS ix_cap_estado ON cap_asesores (estado);
  `);
  capSchemaLista = true;
}

// Cuando el CAP marca a un asesor como RENUNCIA, apaga también su cuenta de Seguridad
// (si tiene una) — no alcanza con bloquearle el login (ya lo hace /auth/login): si la
// cuenta sigue viéndose "activo" en la pantalla de Seguridad es confuso/engañoso.
// Solo en un sentido: si vuelve a ACTIVO en el CAP, NO se reactiva sola la cuenta — eso
// lo decide un admin a propósito (podría estar desactivada por otro motivo).
async function desactivarUsuarioSiRenuncia(vendedor, dni) {
  if (!pgPool) return;
  const v = (vendedor || '').toString().trim();
  const d = (dni || '').toString().trim();
  if (!v && !d) return;
  try {
    await ensureUsuariosSchema();
    await pgPool.query(
      `UPDATE usuarios SET activo = false, actualizado_en = now()
       WHERE activo = true
         AND ( ($1 <> '' AND TRIM(COALESCE(dni,'')) = $1)
            OR ($1 <> '' AND TRIM(usuario) = $1)
            OR ($2 <> '' AND UPPER(TRIM(vendedor)) = UPPER(TRIM($2))) )`,
      [d, v]
    );
  } catch (e) {
    console.error('⚠️ No se pudo desactivar la cuenta de Seguridad tras marcar RENUNCIA:', e.message);
  }
}
// Tablas maestras: cap_sedes (gerente/zona por sede) y cap_supervisores (por sede).
// Se auto-siembran desde cap_asesores la primera vez (migración transparente).
let capMaestrosLista = false;
async function ensureCapMaestros() {
  if (!pgPool || capMaestrosLista) return;
  await ensureCapSchema();
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cap_sedes (
      id BIGSERIAL PRIMARY KEY,
      nombre TEXT NOT NULL UNIQUE,
      gerente TEXT, zona TEXT,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Ubicación de la tienda (Registro de Asistencia): coordenadas + radio
    -- aceptado en metros. NULL = sin configurar (esa sede no pide ubicación).
    ALTER TABLE cap_sedes ADD COLUMN IF NOT EXISTS latitud  DOUBLE PRECISION;
    ALTER TABLE cap_sedes ADD COLUMN IF NOT EXISTS longitud DOUBLE PRECISION;
    ALTER TABLE cap_sedes ADD COLUMN IF NOT EXISTS radio_metros INTEGER NOT NULL DEFAULT 150;
    CREATE TABLE IF NOT EXISTS cap_supervisores (
      id BIGSERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      sede TEXT,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_capsup_sede ON cap_supervisores (sede);
    CREATE TABLE IF NOT EXISTS cap_gerentes (
      id BIGSERIAL PRIMARY KEY,
      nombre TEXT NOT NULL UNIQUE,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  const sc = await pgPool.query('SELECT count(*)::int n FROM cap_sedes');
  if (sc.rows[0].n === 0) {
    await pgPool.query(`
      INSERT INTO cap_sedes (nombre, gerente, zona)
      SELECT sede, mode() WITHIN GROUP (ORDER BY NULLIF(gerente,'')),
                   mode() WITHIN GROUP (ORDER BY NULLIF(zona,''))
      FROM cap_asesores WHERE COALESCE(sede,'') <> '' GROUP BY sede
      ON CONFLICT (nombre) DO NOTHING`);
  }
  const vc = await pgPool.query('SELECT count(*)::int n FROM cap_supervisores');
  if (vc.rows[0].n === 0) {
    await pgPool.query(`
      INSERT INTO cap_supervisores (nombre, sede)
      SELECT DISTINCT supervisor, sede FROM cap_asesores WHERE COALESCE(supervisor,'') <> ''`);
  }
  const gc = await pgPool.query('SELECT count(*)::int n FROM cap_gerentes');
  if (gc.rows[0].n === 0) {
    await pgPool.query(`
      INSERT INTO cap_gerentes (nombre)
      SELECT DISTINCT gerente FROM cap_sedes WHERE COALESCE(gerente,'') <> ''
      ON CONFLICT (nombre) DO NOTHING`);
  }
  capMaestrosLista = true;
}
// Lee la hoja "CAP" (para la migración inicial).
async function leerCapSheet() {
  const config = sheetsConfigs['capSedes'];
  const auth = googleAuthConfigs[config.authKey];
  const client = await auth.getClient();
  const sheets = google.sheets({ version: 'v4', auth: client });
  const resp = await sheets.spreadsheets.values.get({ spreadsheetId: config.spreadsheetId, range: config.range });
  const rows = resp.data.values || [];
  if (rows.length < 2) return [];
  const [headersRaw, ...data] = rows;
  const seen = {}; const H = [];
  headersRaw.forEach(h => { if (!seen[h]) { seen[h] = 1; H.push(h); } else { H.push(`${h} (${seen[h]})`); seen[h]++; } });
  return data.map(row => H.reduce((acc, h, i) => { acc[h] = row[i] || ''; return acc; }, {}));
}
function mapCapRow(r) {
  return [
    toStr(r['VENDEDOR']), toStr(r['SEDE']), toStr(r['SUPERVISOR']),
    toStr(r['GERENTE DE TIENDA']), toStr(r['ZONA']), toStr(r['CANAL']),
    (toStr(r['ESTADO']) || 'ACTIVO'), toStr(r['DNI']),
  ];
}

// POST /cap/sync — migración/refresco: reemplaza la tabla con lo que hay en la hoja CAP.
app.post('/cap/sync', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapSchema();
    const data = await leerCapSheet();
    const filas = data.filter(r => (r['VENDEDOR'] || '').toString().trim() !== '');
    const client = await pgPool.connect();
    let insertados = 0;
    try {
      await client.query('BEGIN');
      await client.query('TRUNCATE cap_asesores RESTART IDENTITY');
      const CHUNK = 500;
      for (let i = 0; i < filas.length; i += CHUNK) {
        const chunk = filas.slice(i, i + CHUNK);
        const params = [];
        const tuples = chunk.map((r, idx) => {
          const arr = mapCapRow(r);
          const base = idx * CAP_COLS.length;
          params.push(...arr);
          return '(' + CAP_COLS.map((_, j) => `$${base + j + 1}`).join(',') + ')';
        });
        await client.query(`INSERT INTO cap_asesores (${CAP_COLS.join(',')}) VALUES ${tuples.join(',')}`, params);
        insertados += chunk.length;
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, leidas: data.length, insertados });
  } catch (e) {
    console.error('❌ POST /cap/sync:', e);
    res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

// GET /cap?sede=&estado=&canal= — lista el CAP (fuente del CapSedesService).
app.get('/cap', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    res.set('Cache-Control', 'no-store');
    const cond = [], params = [];
    if (req.query.sede)   { params.push(`%${String(req.query.sede)}%`); cond.push(`a.sede ILIKE $${params.length}`); }
    if (req.query.estado) { params.push(String(req.query.estado).toUpperCase()); cond.push(`upper(a.estado) = $${params.length}`); }
    if (req.query.canal)  { params.push(`%${String(req.query.canal)}%`); cond.push(`a.canal ILIKE $${params.length}`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    // gerente/zona vienen del maestro de sedes (autoritativo); si la sede no está en el
    // maestro, se cae al valor propio del asesor.
    const { rows } = await pgPool.query(
      `SELECT a.id, a.vendedor, a.sede, a.supervisor,
              COALESCE(NULLIF(s.gerente,''), a.gerente) AS gerente,
              COALESCE(NULLIF(s.zona,''),    a.zona)    AS zona,
              a.canal, a.estado, a.dni
       FROM cap_asesores a
       LEFT JOIN cap_sedes s ON upper(trim(s.nombre)) = upper(trim(a.sede))
       ${where} ORDER BY a.sede NULLS LAST, a.vendedor`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cap:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /cap/meta — catálogos para el formulario del Maestro CAP:
//   sedes:        [{ sede, gerente, zona }]  gerente/zona = el más frecuente de esa sede
//   supervisores: [{ sede, nombre }]         distinct por sede (para el select filtrado)
//   canales:      [ ... ]                     valores de canal existentes (como el sheet)
app.get('/cap/meta', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    res.set('Cache-Control', 'no-store');
    const sedes = await pgPool.query(`SELECT nombre AS sede, gerente, zona FROM cap_sedes ORDER BY nombre`);
    const sup = await pgPool.query(`SELECT id, sede, nombre FROM cap_supervisores ORDER BY sede, nombre`);
    const canales = await pgPool.query(`
      SELECT DISTINCT canal FROM cap_asesores WHERE COALESCE(canal,'') <> '' ORDER BY canal`);
    res.json({
      sedes: sedes.rows,
      supervisores: sup.rows,
      canales: canales.rows.map(r => r.canal),
    });
  } catch (e) { console.error('❌ GET /cap/meta:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Maestro de SEDES (cap_sedes): gerente + zona por sede ──────────────────────
app.get('/cap/sedes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros(); res.set('Cache-Control', 'no-store');
    const { rows } = await pgPool.query(`SELECT id, nombre, gerente, zona, latitud, longitud, radio_metros FROM cap_sedes ORDER BY nombre`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cap/sedes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.post('/cap/sedes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const b = req.body || {};
    const nombre = String(b.nombre ?? '').trim();
    if (!nombre) return res.status(400).json({ success: false, message: 'El nombre de la sede es obligatorio.' });
    const lat = b.latitud !== undefined && b.latitud !== null && b.latitud !== '' ? Number(b.latitud) : null;
    const lng = b.longitud !== undefined && b.longitud !== null && b.longitud !== '' ? Number(b.longitud) : null;
    const radio = b.radio_metros !== undefined && b.radio_metros !== null && b.radio_metros !== '' ? parseInt(b.radio_metros, 10) : 150;
    const { rows } = await pgPool.query(
      `INSERT INTO cap_sedes (nombre, gerente, zona, latitud, longitud, radio_metros) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (nombre) DO UPDATE SET gerente=EXCLUDED.gerente, zona=EXCLUDED.zona,
         latitud=EXCLUDED.latitud, longitud=EXCLUDED.longitud, radio_metros=EXCLUDED.radio_metros, actualizado_en=now()
       RETURNING id`,
      [nombre, String(b.gerente ?? '').trim(), String(b.zona ?? '').trim().toUpperCase(), lat, lng, radio]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /cap/sedes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.put('/cap/sedes/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const b = req.body || {};
    const sets = [], vals = [];
    const add = (c, v, up = false) => { let s = String(v ?? '').trim(); if (up) s = s.toUpperCase(); vals.push(s); sets.push(`${c} = $${vals.length}`); };
    if (b.nombre  !== undefined) add('nombre', b.nombre);
    if (b.gerente !== undefined) add('gerente', b.gerente);
    if (b.zona    !== undefined) add('zona', b.zona, true);
    if (b.latitud !== undefined) { vals.push(b.latitud === null || b.latitud === '' ? null : Number(b.latitud)); sets.push(`latitud = $${vals.length}`); }
    if (b.longitud !== undefined) { vals.push(b.longitud === null || b.longitud === '' ? null : Number(b.longitud)); sets.push(`longitud = $${vals.length}`); }
    if (b.radio_metros !== undefined) { vals.push(b.radio_metros === null || b.radio_metros === '' ? 150 : parseInt(b.radio_metros, 10)); sets.push(`radio_metros = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    sets.push('actualizado_en = now()'); vals.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE cap_sedes SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Sede no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /cap/sedes/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.delete('/cap/sedes/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const { rowCount } = await pgPool.query('DELETE FROM cap_sedes WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Sede no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /cap/sedes/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 📍 Registro de Asistencia (piloto): marca de ubicación al momento de marcar
// asistencia, comparada contra la ubicación configurada de la sede del usuario
// (cap_sedes.latitud/longitud/radio_metros). NO bloquea nada — siempre se
// guarda, y si quedó fuera del radio se marca `dentro_rango: false` para que
// el admin lo revise en la lista; el GPS del navegador no es confiable al
// 100% (sobre todo en PC/laptop) como para usarlo de candado duro.
// ═════════════════════════════════════════════════════════════════════════════
let asistenciaSchemaLista = false;
async function ensureAsistenciaSchema() {
  if (!pgPool || asistenciaSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS asistencia (
      id BIGSERIAL PRIMARY KEY,
      usuario TEXT NOT NULL,
      nombre TEXT,
      sede TEXT,
      latitud DOUBLE PRECISION NOT NULL,
      longitud DOUBLE PRECISION NOT NULL,
      precision_metros DOUBLE PRECISION,
      distancia_metros DOUBLE PRECISION,
      dentro_rango BOOLEAN,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_asistencia_usuario ON asistencia (usuario);
    CREATE INDEX IF NOT EXISTS ix_asistencia_creado  ON asistencia (creado_en);
  `);
  asistenciaSchemaLista = true;
}
// Distancia entre 2 puntos (fórmula de Haversine), en metros.
function distanciaMetros(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// POST /asistencia — el propio usuario marca su asistencia (usuario/nombre/sede
// salen del token, no del body: no se puede marcar asistencia "a nombre de otro").
app.post('/asistencia', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAsistenciaSchema(); await ensureCapMaestros();
    const b = req.body || {};
    const lat = Number(b.latitud), lng = Number(b.longitud);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ success: false, message: 'No se pudo leer tu ubicación.' });
    }
    const precision = Number.isFinite(Number(b.precision)) ? Number(b.precision) : null;
    const u = req.usuario || {};
    // Patricia (cc_patricia) tiene su cuenta en sede "call" (sin coordenadas configuradas
    // en cap_sedes), pero gestiona en Realzza Chiclayo — se fuerza esa sede SOLO para el
    // cálculo de distancia de Asistencia, sin tocar su campo `sede` real de la cuenta.
    const esPatriciaCall = (u.usuario || '').toString().trim().toLowerCase() === 'cc_patricia';
    const sedeKey = esPatriciaCall ? 'realzzachiclayo' : (u.sede || '').toString().trim().toLowerCase();

    const { rows: sedeRows } = await pgPool.query(
      `SELECT nombre, latitud, longitud, radio_metros FROM cap_sedes
       WHERE regexp_replace(lower(translate(nombre,'ñÑ','nn')),'[^a-z0-9]','','g') = $1`,
      [sedeKey]
    );
    const sedeInfo = sedeRows[0] || null;
    // El nombre que se guarda/muestra NO debe decir "Realzza" para Patricia (es Call
    // Center, solo usa esas coordenadas para validar la distancia) — las coordenadas de
    // sedeInfo (Realzza Chiclayo) se siguen usando igual más abajo.
    const sedeNombre = esPatriciaCall ? 'CALL CENTER' : (sedeInfo?.nombre || u.sede || '');

    // Solo 1 marca por usuario por día (hora de Lima) — evita duplicados si el
    // usuario le da varias veces al botón (recarga de página, doble clic, etc.).
    const { rows: yaMarco } = await pgPool.query(
      `SELECT creado_en FROM asistencia
       WHERE usuario = $1 AND (creado_en AT TIME ZONE 'America/Lima')::date = (now() AT TIME ZONE 'America/Lima')::date
       ORDER BY creado_en LIMIT 1`,
      [u.usuario || '']
    );
    if (yaMarco.length) {
      return res.status(409).json({
        success: false, yaRegistrado: true,
        message: 'Ya registraste tu asistencia hoy.', creadoEn: yaMarco[0].creado_en,
      });
    }

    let dist = null, dentroRango = null;
    const sinUbicacionConfigurada = !sedeInfo || sedeInfo.latitud == null || sedeInfo.longitud == null;
    if (!sinUbicacionConfigurada) {
      dist = distanciaMetros(lat, lng, sedeInfo.latitud, sedeInfo.longitud);
      dentroRango = dist <= (sedeInfo.radio_metros || 150);
    }

    const { rows } = await pgPool.query(
      `INSERT INTO asistencia (usuario, nombre, sede, latitud, longitud, precision_metros, distancia_metros, dentro_rango)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, creado_en`,
      [u.usuario || '', u.nombre || '', sedeNombre, lat, lng, precision, dist, dentroRango]
    );
    res.json({
      success: true, id: rows[0].id, creadoEn: rows[0].creado_en, sede: sedeNombre,
      distanciaMetros: dist != null ? Math.round(dist) : null,
      dentroRango, sinUbicacionConfigurada,
    });
  } catch (e) { console.error('❌ POST /asistencia:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /asistencia?desde=&hasta= — listado para revisión (admin).
app.get('/asistencia', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureAsistenciaSchema();
    const desde = req.query.desde ? String(req.query.desde) : null;
    const hasta = req.query.hasta ? String(req.query.hasta) : null;
    // Comparar convirtiendo a hora de Lima: creado_en se guarda en UTC (timestamptz
    // correcto), pero el "día" que el usuario elige en el date-picker es un día
    // calendario de Lima — comparando en UTC crudo, una marca de la noche en Lima
    // cae en el día SIGUIENTE en UTC y desaparecía del filtro de "hoy".
    const where = [], params = [];
    if (desde) { params.push(desde); where.push(`(creado_en AT TIME ZONE 'America/Lima') >= $${params.length}::date`); }
    if (hasta) { params.push(hasta); where.push(`(creado_en AT TIME ZONE 'America/Lima') < ($${params.length}::date + INTERVAL '1 day')`); }
    const { rows } = await pgPool.query(
      `SELECT id, usuario, nombre, sede, latitud, longitud, precision_metros, distancia_metros, dentro_rango, creado_en
       FROM asistencia ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY creado_en DESC LIMIT 1000`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /asistencia:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Maestro de SUPERVISORES (cap_supervisores) por sede ────────────────────────
app.get('/cap/supervisores', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros(); res.set('Cache-Control', 'no-store');
    const cond = [], params = [];
    if (req.query.sede) { params.push(String(req.query.sede)); cond.push(`upper(trim(sede)) = upper(trim($${params.length}))`); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(`SELECT id, nombre, sede FROM cap_supervisores ${where} ORDER BY sede, nombre`, params);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cap/supervisores:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.post('/cap/supervisores', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const b = req.body || {};
    const nombre = String(b.nombre ?? '').trim();
    if (!nombre) return res.status(400).json({ success: false, message: 'El nombre del supervisor es obligatorio.' });
    const { rows } = await pgPool.query(
      `INSERT INTO cap_supervisores (nombre, sede) VALUES ($1,$2) RETURNING id`,
      [nombre, String(b.sede ?? '').trim()]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /cap/supervisores:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.put('/cap/supervisores/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const b = req.body || {};
    const sets = [], vals = [];
    const add = (c, v) => { vals.push(String(v ?? '').trim()); sets.push(`${c} = $${vals.length}`); };
    if (b.nombre !== undefined) add('nombre', b.nombre);
    if (b.sede   !== undefined) add('sede', b.sede);
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    sets.push('actualizado_en = now()'); vals.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE cap_supervisores SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Supervisor no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /cap/supervisores/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.delete('/cap/supervisores/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const { rowCount } = await pgPool.query('DELETE FROM cap_supervisores WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Supervisor no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /cap/supervisores/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Maestro de GERENTES (cap_gerentes) — se eligen al editar una sede ──────────
app.get('/cap/gerentes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros(); res.set('Cache-Control', 'no-store');
    const { rows } = await pgPool.query(`SELECT id, nombre FROM cap_gerentes ORDER BY nombre`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /cap/gerentes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.post('/cap/gerentes', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const nombre = String((req.body || {}).nombre ?? '').trim();
    if (!nombre) return res.status(400).json({ success: false, message: 'El nombre del gerente es obligatorio.' });
    const { rows } = await pgPool.query(
      `INSERT INTO cap_gerentes (nombre) VALUES ($1) ON CONFLICT (nombre) DO UPDATE SET actualizado_en=now() RETURNING id`, [nombre]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /cap/gerentes:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.put('/cap/gerentes/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const nombre = String((req.body || {}).nombre ?? '').trim();
    if (!nombre) return res.status(400).json({ success: false, message: 'El nombre del gerente es obligatorio.' });
    // Renombra el gerente y propaga a las sedes que lo tenían.
    const prev = await pgPool.query('SELECT nombre FROM cap_gerentes WHERE id=$1', [parseInt(req.params.id, 10)]);
    if (!prev.rowCount) return res.status(404).json({ success: false, message: 'Gerente no encontrado.' });
    await pgPool.query('UPDATE cap_gerentes SET nombre=$1, actualizado_en=now() WHERE id=$2', [nombre, parseInt(req.params.id, 10)]);
    await pgPool.query('UPDATE cap_sedes SET gerente=$1, actualizado_en=now() WHERE gerente=$2', [nombre, prev.rows[0].nombre]);
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /cap/gerentes/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});
app.delete('/cap/gerentes/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapMaestros();
    const { rowCount } = await pgPool.query('DELETE FROM cap_gerentes WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gerente no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /cap/gerentes/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /cap — alta de un asesor.
app.post('/cap', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapSchema();
    const b = req.body || {};
    const vendedor = String(b.vendedor ?? '').trim();
    if (!vendedor) return res.status(400).json({ success: false, message: 'El nombre del asesor (vendedor) es obligatorio.' });
    const vals = [vendedor, String(b.sede ?? '').trim(), String(b.supervisor ?? '').trim(),
      String(b.gerente ?? '').trim(), String(b.zona ?? '').trim().toUpperCase(),
      String(b.canal ?? '').trim().toUpperCase(), (String(b.estado ?? '').trim().toUpperCase() || 'ACTIVO'),
      String(b.dni ?? '').trim()];
    const { rows } = await pgPool.query(
      `INSERT INTO cap_asesores (${CAP_COLS.join(',')}) VALUES (${CAP_COLS.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, vals);
    if (vals[6] === 'RENUNCIA') await desactivarUsuarioSiRenuncia(vendedor, vals[7]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /cap:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /cap/:id — edición (solo los campos que llegan).
app.put('/cap/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapSchema();
    const b = req.body || {};
    const sets = [], vals = [];
    const add = (col, val, upper = false) => { let s = String(val ?? '').trim(); if (upper) s = s.toUpperCase(); vals.push(s); sets.push(`${col} = $${vals.length}`); };
    if (b.vendedor   !== undefined) add('vendedor', b.vendedor);
    if (b.sede       !== undefined) add('sede', b.sede);
    if (b.supervisor !== undefined) add('supervisor', b.supervisor);
    if (b.gerente    !== undefined) add('gerente', b.gerente);
    if (b.zona       !== undefined) add('zona', b.zona, true);
    if (b.canal      !== undefined) add('canal', b.canal, true);
    if (b.estado     !== undefined) add('estado', b.estado, true);
    if (b.dni        !== undefined) add('dni', b.dni);
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    sets.push('actualizado_en = now()');
    vals.push(parseInt(req.params.id, 10));
    const { rows, rowCount } = await pgPool.query(
      `UPDATE cap_asesores SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING vendedor, dni, estado`, vals);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Asesor no encontrado.' });
    if (rows[0].estado === 'RENUNCIA') await desactivarUsuarioSiRenuncia(rows[0].vendedor, rows[0].dni);
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /cap/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 📅 HORARIOS (rotación de domingos + descanso entre semana) — por ahora solo
// Realzza Chiclayo. El calendario del mes NO se guarda día por día: se arma al
// vuelo desde estas reglas (qué par de domingos descansa cada asesor/a, y su
// grupo de rotación o día fijo entre semana) + los cambios puntuales (transpasos)
// registrados aparte. Si cambia una regla, el mes entero se recalcula solo.
// ═════════════════════════════════════════════════════════════════════════════
let horariosListos = false;
async function ensureHorariosSchema() {
  if (!pgPool || horariosListos) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS horario_slots (
      id BIGSERIAL PRIMARY KEY,
      sede TEXT NOT NULL,
      anio INTEGER NOT NULL,
      mes INTEGER NOT NULL,
      etiqueta TEXT,
      nota TEXT,
      domingos INTEGER[] NOT NULL,
      cuenta_cuota BOOLEAN NOT NULL DEFAULT true,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_horslots_sede_mes ON horario_slots (sede, anio, mes);
    CREATE TABLE IF NOT EXISTS horario_slot_asesores (
      slot_id BIGINT NOT NULL REFERENCES horario_slots(id) ON DELETE CASCADE,
      asesor TEXT NOT NULL,
      PRIMARY KEY (slot_id, asesor)
    );
    CREATE TABLE IF NOT EXISTS horario_rotacion (
      sede TEXT NOT NULL,
      asesor TEXT NOT NULL,
      grupo INTEGER,
      dia_fijo INTEGER,
      inamovible BOOLEAN NOT NULL DEFAULT false,
      nota TEXT,
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (sede, asesor)
    );
    CREATE TABLE IF NOT EXISTS horario_cambios (
      id BIGSERIAL PRIMARY KEY,
      sede TEXT NOT NULL,
      asesor TEXT NOT NULL,
      fecha DATE NOT NULL,
      tipo TEXT NOT NULL,
      motivo TEXT,
      creado_por TEXT,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_horcambios_sede_fecha ON horario_cambios (sede, fecha);
    -- Plan explícito de descansos entre semana por mes (p.ej. diciembre 2026). Si un
    -- asesor tiene fila acá para el mes, sus días de descanso entre semana son
    -- exactamente estos (en vez de la rotación automática por grupo).
    CREATE TABLE IF NOT EXISTS horario_descansos_sem (
      sede TEXT NOT NULL,
      anio INTEGER NOT NULL,
      mes INTEGER NOT NULL,
      asesor TEXT NOT NULL,
      dias INTEGER[] NOT NULL,
      PRIMARY KEY (sede, anio, mes, asesor)
    );
  `);
  horariosListos = true;
}

// GET /horarios/reglas?sede=&anio=&mes= → slots (con sus asesores) + rotación vigente.
app.get('/horarios/reglas', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureHorariosSchema();
    const sede = String(req.query.sede || '').trim();
    if (!sede) return res.status(400).json({ success: false, message: 'Falta la sede.' });
    const anio = req.query.anio ? parseInt(req.query.anio, 10) : new Date().getFullYear();
    const mes = req.query.mes ? parseInt(req.query.mes, 10) : (new Date().getMonth() + 1);
    const slots = await pgPool.query(
      `SELECT id, etiqueta, nota, domingos, cuenta_cuota AS "cuentaCuota" FROM horario_slots
       WHERE sede = $1 AND anio = $2 AND mes = $3 ORDER BY id`, [sede, anio, mes]);
    const asesoresPorSlot = await pgPool.query(
      `SELECT sa.slot_id, sa.asesor FROM horario_slot_asesores sa
       JOIN horario_slots s ON s.id = sa.slot_id WHERE s.sede = $1 AND s.anio = $2 AND s.mes = $3`, [sede, anio, mes]);
    const mapa = new Map();
    asesoresPorSlot.rows.forEach(r => { if (!mapa.has(r.slot_id)) mapa.set(r.slot_id, []); mapa.get(r.slot_id).push(r.asesor); });
    const rotacion = await pgPool.query(
      `SELECT asesor, grupo, dia_fijo AS "diaFijo", inamovible, nota FROM horario_rotacion WHERE sede = $1`, [sede]);
    const descansosSem = await pgPool.query(
      `SELECT asesor, dias FROM horario_descansos_sem WHERE sede = $1 AND anio = $2 AND mes = $3 ORDER BY asesor`, [sede, anio, mes]);
    res.json({ slots: slots.rows.map(s => ({ ...s, asesores: mapa.get(s.id) || [] })), rotacion: rotacion.rows, descansosSem: descansosSem.rows });
  } catch (e) { console.error('❌ GET /horarios/reglas:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// PUT /horarios/reglas — reemplaza las reglas de una sede+mes (slots de domingo) y la
// rotación entre semana vigente (no es por mes). Body: { sede, anio, mes,
// slots:[{etiqueta,nota,domingos,cuentaCuota,asesores:[]}], rotacion:[{asesor,grupo,diaFijo,inamovible,nota}] }
app.put('/horarios/reglas', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const client = await pgPool.connect();
  try {
    await ensureHorariosSchema();
    const b = req.body || {};
    const sede = String(b.sede || '').trim();
    const anio = parseInt(b.anio, 10);
    const mes = parseInt(b.mes, 10);
    if (!sede || !anio || !mes) return res.status(400).json({ success: false, message: 'Faltan sede/anio/mes.' });
    await client.query('BEGIN');
    await client.query(`DELETE FROM horario_slots WHERE sede = $1 AND anio = $2 AND mes = $3`, [sede, anio, mes]);
    for (const s of (b.slots || [])) {
      const { rows } = await client.query(
        `INSERT INTO horario_slots (sede, anio, mes, etiqueta, nota, domingos, cuenta_cuota) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [sede, anio, mes, s.etiqueta || '', s.nota || null, s.domingos || [], s.cuentaCuota !== false]);
      const slotId = rows[0].id;
      for (const asesor of (s.asesores || [])) {
        await client.query(`INSERT INTO horario_slot_asesores (slot_id, asesor) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [slotId, asesor]);
      }
    }
    for (const r of (b.rotacion || [])) {
      await client.query(
        `INSERT INTO horario_rotacion (sede, asesor, grupo, dia_fijo, inamovible, nota, actualizado_en)
         VALUES ($1,$2,$3,$4,$5,$6, now())
         ON CONFLICT (sede, asesor) DO UPDATE SET grupo=$3, dia_fijo=$4, inamovible=$5, nota=$6, actualizado_en=now()`,
        [sede, r.asesor, r.grupo ?? null, r.diaFijo ?? null, !!r.inamovible, r.nota || null]);
    }
    // Plan explícito del mes: solo se toca si viene en el body (clientes viejos no lo mandan).
    if (Array.isArray(b.descansosSem)) {
      await client.query(`DELETE FROM horario_descansos_sem WHERE sede = $1 AND anio = $2 AND mes = $3`, [sede, anio, mes]);
      for (const d of b.descansosSem) {
        if (!d || !d.asesor) continue;
        const dias = (d.dias || []).map(n => parseInt(n, 10)).filter(n => n >= 1 && n <= 31);
        await client.query(
          `INSERT INTO horario_descansos_sem (sede, anio, mes, asesor, dias) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (sede, anio, mes, asesor) DO UPDATE SET dias = $5`, [sede, anio, mes, d.asesor, dias]);
      }
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) { await client.query('ROLLBACK'); console.error('❌ PUT /horarios/reglas:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
  finally { client.release(); }
});

// GET /horarios/cambios?sede=&anio=&mes= → cambios directos / transpasos del mes.
app.get('/horarios/cambios', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureHorariosSchema();
    const sede = String(req.query.sede || '').trim();
    const anio = parseInt(req.query.anio, 10);
    const mes = parseInt(req.query.mes, 10);
    if (!sede || !anio || !mes) return res.status(400).json({ success: false, message: 'Faltan sede/anio/mes.' });
    const { rows } = await pgPool.query(
      `SELECT id, asesor, fecha, tipo, motivo, creado_por, creado_en FROM horario_cambios
       WHERE sede = $1 AND EXTRACT(YEAR FROM fecha) = $2 AND EXTRACT(MONTH FROM fecha) = $3
       ORDER BY fecha, asesor`, [sede, anio, mes]);
    res.json(rows);
  } catch (e) { console.error('❌ GET /horarios/cambios:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// POST /horarios/cambios — registra un cambio directo / transpaso puntual.
app.post('/horarios/cambios', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureHorariosSchema();
    const b = req.body || {};
    const sede = String(b.sede || '').trim();
    const asesor = String(b.asesor || '').trim();
    const fecha = String(b.fecha || '').trim();
    const tipo = String(b.tipo || '').trim();
    if (!sede || !asesor || !fecha || !tipo) return res.status(400).json({ success: false, message: 'Faltan datos.' });
    const creadoPor = (req.usuario && (req.usuario.nombre || req.usuario.usuario)) || '';
    const { rows } = await pgPool.query(
      `INSERT INTO horario_cambios (sede, asesor, fecha, tipo, motivo, creado_por) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [sede, asesor, fecha, tipo, String(b.motivo || '').trim() || null, creadoPor]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /horarios/cambios:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /horarios/cambios/:id — quita un cambio directo registrado.
app.delete('/horarios/cambios/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureHorariosSchema();
    const { rowCount } = await pgPool.query(`DELETE FROM horario_cambios WHERE id = $1`, [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'No encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /horarios/cambios/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// DELETE /cap/:id — baja definitiva (para "renuncia" usar estado=RENUNCIA con PUT).
app.delete('/cap/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureCapSchema();
    const { rowCount } = await pgPool.query('DELETE FROM cap_asesores WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Asesor no encontrado.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /cap/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// GET /gestion-sedes-deriv/live — respuestas del formulario EN VIVO (lee la hoja, NO la BD).
// Lo usa ventas-service para cruzar la atribución de sedes directo del formulario, así no
// depende de re-sincronizar la tabla espejo.
app.get('/gestion-sedes-deriv/live', async (req, res) => {
  try {
    const data = await leerSedesDerivSheet();
    const out = data
      .filter(r => (r['DNI CLIENTE'] || '').toString().trim() !== '')
      .map(r => ({
        marca_temporal: parseMarcaTemporal(r['Marca temporal']),
        sede: toStr(r['SEDE']),
        dni_cliente: toStr(r['DNI CLIENTE']),
        tipo_base: toStr(r['TIPO DE BASE']),
        asesor: toStr(r['ASESOR LAMBAYEQUE']) || toStr(r['ASESOR FERREÑAFE']),
        motivo_interes: toStr(r['MOTIVO INTERÉS']),
      }));
    res.json(out);
  } catch (e) {
    console.error('❌ GET /gestion-sedes-deriv/live:', e);
    res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

// POST /gestion-realzza — registra una gestión nueva desde la app (origen = 'app').
app.post('/gestion-realzza', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  if (!b.asesor_realzza || !b.dni_cliente || !b.estado_gestion) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, dni, estado de gestión).' });
  }
  try {
    await ensureGestionRealzzaSchema();
    const t = ahoraLima();
    const valorDe = {
      marca_temporal: t.ts, marca_temporal_raw: t.raw, origen: 'app',
      asesor_realzza: b.asesor_realzza, sede: b.sede || 'REALZZA', tipo_base: b.tipo_base,
      dni_cliente: b.dni_cliente, celular_gestionado: b.celular_gestionado, estado_gestion: b.estado_gestion,
      medio_primer_contacto: b.medio_primer_contacto, resultado_gestion: b.resultado_gestion,
      producto_interes: b.producto_interes, motivo_interes: b.motivo_interes, motivo_agendamiento: b.motivo_agendamiento,
      fecha_interes_agendamiento: b.fecha_interes_agendamiento, hora_interes_agendamiento: b.hora_interes_agendamiento,
      comentario_agendamiento: b.comentario_agendamiento, fecha_interes_derivacion: b.fecha_interes_derivacion,
      hora_interes_derivacion: b.hora_interes_derivacion, comentario_derivacion: b.comentario_derivacion,
      motivo_no_interes: b.motivo_no_interes, comentario_no_interes: b.comentario_no_interes,
      motivo_no_atendible: b.motivo_no_atendible, comentario_no_atendible: b.comentario_no_atendible,
      motivos_tercero_relacionado: b.motivos_tercero_relacionado, fecha_rellamada: b.fecha_rellamada,
      hora_rellamada: b.hora_rellamada, numero_titular_actual: b.numero_titular_actual,
      motivo_no_contacto: b.motivo_no_contacto, motivo_no_cierre: b.motivo_no_cierre,
      comentario_venta_no_concretada: b.comentario_venta_no_concretada,
    };
    const params = GRZ_COLS.map(c => {
      const v = valorDe[c];
      return v === undefined || v === '' ? null : v;
    });
    const ph = GRZ_COLS.map((_, i) => `$${i + 1}`).join(',');
    const { rows } = await pgPool.query(
      `INSERT INTO gestion_realzza (${GRZ_COLS.join(',')}) VALUES (${ph}) RETURNING id`, params);
    res.json({ success: true, id: rows[0].id, marca_temporal: valorDe.marca_temporal_raw });
  } catch (e) {
    console.error('❌ POST /gestion-realzza:', e);
    res.status(500).json({ success: false, message: 'No se pudo guardar la gestión.' });
  }
});

// Emite un array JSON en STREAMING por lotes (mapeando cada fila) sin materializar
// todo el array ni el string gigante en memoria → evita OOM con decenas de miles
// de filas. compression() lo gzipa al vuelo.
function streamJsonRows(res, rows, mapFn) {
  if (res.locals.filtrar) { rows = res.locals.filtrar(rows, mapFn); mapFn = (r) => r; }   // solo lo que puede ver
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.write('[');
  let first = true; let buf = [];
  for (let i = 0; i < rows.length; i++) {
    buf.push(JSON.stringify(mapFn(rows[i])));
    if (buf.length >= 500) { res.write((first ? '' : ',') + buf.join(',')); first = false; buf = []; }
  }
  if (buf.length) res.write((first ? '' : ',') + buf.join(','));
  res.write(']');
  res.end();
}

// GET /gestion-realzza?desde=&hasta= — filas con las cabeceras de la hoja.
// ⚠️ Sin desde/hasta, esta tabla ya pesa >57MB (y crece a diario) — cargarla completa en
// memoria del proceso puede tumbarlo (heap OOM, el mismo caso que /gestion). 4 pantallas
// (Agendamientos Call/KOMMO/Campo, Control Supervisor) la llaman sin filtro vía los alias
// getSheetData()/getSheetDataCampo(); por eso se acota por defecto a los últimos 90 días.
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

// ?agendaDia=YYYY-MM-DD (Agendamientos): solo los agendamientos cuya FECHA DE INTERÉS es ese
// día + las gestiones POSTERIORES de esos mismos DNI (lo único que el módulo usa para decidir
// Atendido/Reagendado/Vigente). Antes se bajaban 90 días completos (~34 MB en Realzza).
function condAgendaDia(tabla, dia, params, cond) {
  params.push(dia); const p = params.length;
  cond.push(`id IN (
    WITH ag AS (
      SELECT id, TRIM(dni_cliente) AS dni, marca_temporal FROM ${tabla}
      WHERE UPPER(TRIM(motivo_interes)) = 'CONSULTARÁ - AGENDAR PARA RESPUESTA (INTERNO)'
        AND (CASE WHEN TRIM(fecha_interes_agendamiento) ~ '^\\d{1,2}/\\d{1,2}/\\d{4}'
             THEN to_date(substring(TRIM(fecha_interes_agendamiento) from '^\\d{1,2}/\\d{1,2}/\\d{4}'), 'DD/MM/YYYY') END) = $${p}::date)
    SELECT id FROM ag
    UNION
    SELECT g.id FROM ${tabla} g JOIN ag ON ag.dni <> '' AND TRIM(g.dni_cliente) = ag.dni AND g.marca_temporal > ag.marca_temporal)`);
}

app.get('/gestion-realzza', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionRealzzaSchema();
    let desde = req.query.desde ? String(req.query.desde) : '';
    const hasta = req.query.hasta ? String(req.query.hasta) : '';
    const agendaDia = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.agendaDia || '')) ? String(req.query.agendaDia) : '';
    const deControles = !!(req.query.ctrlDesde && req.query.ctrlHasta);
    if (!desde && !hasta && !agendaDia && !deControles) {
      const d = new Date(); d.setDate(d.getDate() - 90);
      desde = d.toISOString().slice(0, 10);
    }
    const cond = []; const params = [];
    // Tienda Realzza: 'REALZZA PIURA'/'REALZZA LIMA' exactas; ?sede=REALZZA = Chiclayo/
    // histórico (todo lo que NO sea una de las otras tiendas explícitas).
    if (req.query.sede) {
      const sedeQ = String(req.query.sede).trim().toUpperCase();
      if (sedeQ === 'REALZZA') {
        params.push('REALZZA PIURA'); const p1 = params.length;
        params.push('REALZZA LIMA');  const p2 = params.length;
        cond.push(`(sede IS NULL OR UPPER(sede) NOT IN ($${p1}, $${p2}))`);
      } else {
        params.push(sedeQ); cond.push(`UPPER(sede) = $${params.length}`);
      }
    }
    if (desde) { params.push(`${desde} 00:00:00`); cond.push(`marca_temporal >= $${params.length}`); }
    if (hasta) { params.push(`${hasta} 23:59:59`); cond.push(`marca_temporal <= $${params.length}`); }
    if (agendaDia) condAgendaDia('gestion_realzza', agendaDia, params, cond);
    if (deControles) condDeControles(req.query, params, cond);
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(
      `SELECT * FROM gestion_realzza ${where} ORDER BY marca_temporal DESC NULLS LAST`, params);
    streamJsonRows(res, rows, grzRowToSheet);
  } catch (e) {
    console.error('❌ GET /gestion-realzza:', e);
    res.status(500).json({ success: false, message: 'No se pudieron obtener las gestiones.' });
  }
});

// Mapa cabecera de hoja → columna BD (Realzza), para editar desde el grid.
const REALZZA_SHEET_TO_COL = {
  'ASESOR REALZZA': 'asesor_realzza', 'SEDE': 'sede', 'TIPO DE BASE': 'tipo_base', 'DNI CLIENTE': 'dni_cliente',
  'CELULAR GESTIONADO': 'celular_gestionado', 'ESTADO DE GESTIÓN': 'estado_gestion', 'MEDIO DE PRIMER CONTACTO': 'medio_primer_contacto',
  'RESULTADO DE GESTIÓN': 'resultado_gestion', 'PRODUCTO INTERÉS': 'producto_interes', 'MOTIVO INTERÉS': 'motivo_interes',
  'MOTIVO AGENDAMIENTO': 'motivo_agendamiento', 'FECHA DE INTERÉS AGENDAMIENTO': 'fecha_interes_agendamiento',
  'HORA APROXIMADA INTERÉS AGENDAMIENTO': 'hora_interes_agendamiento', 'COMENTARIO ADICIONAL AGENDAMIENTO': 'comentario_agendamiento',
  'FECHA DE INTERÉS DERIVACIÓN': 'fecha_interes_derivacion', 'HORA APROXIMADA INTERÉS DERIVACIÓN': 'hora_interes_derivacion',
  'COMENTARIO ADICIONAL DERIVACIÓN': 'comentario_derivacion', 'MOTIVO NO INTERÉS': 'motivo_no_interes',
  'COMENTARIO ADICIONAL NO INTERÉS': 'comentario_no_interes', 'MOTIVO NO ATENDIBLE': 'motivo_no_atendible',
  'COMENTARIO ADICIONAL NO ATENDIBLE': 'comentario_no_atendible', 'MOTIVOS TERCERO RELACIONADO': 'motivos_tercero_relacionado',
  'FECHA DE RE-LLAMADA': 'fecha_rellamada', 'HORA DE RELLAMADA': 'hora_rellamada', 'NÚMERO TITULAR ACTUAL': 'numero_titular_actual',
  'MOTIVO NO CONTACTO': 'motivo_no_contacto',
  'MOTIVO DE NO CIERRE': 'motivo_no_cierre', 'COMENTARIO VENTA NO CONCRETADA': 'comentario_venta_no_concretada',
};

// Construye SET clause aceptando claves de hoja o snake_case (no toca marca_temporal/origen/id).
function construirUpdate(body, sheetToCol, colsSnake) {
  const sets = [], params = [];
  for (const [k, v] of Object.entries(body || {})) {
    const col = sheetToCol[k] || (colsSnake.includes(k) ? k : null);
    if (!col || col === 'marca_temporal' || col === 'marca_temporal_raw' || col === 'origen') continue;
    params.push(v === '' ? null : v);
    sets.push(`${col} = $${params.length}`);
  }
  return { sets, params };
}

// PUT /gestion-realzza/:id — edita una gestión.
app.put('/gestion-realzza/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionRealzzaSchema();
    const { sets, params } = construirUpdate(req.body, REALZZA_SHEET_TO_COL, GRZ_COLS);
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    params.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE gestion_realzza SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /gestion-realzza/:id', e); res.status(500).json({ success: false, message: 'No se pudo actualizar.' }); }
});

// DELETE /gestion-realzza/:id — elimina una gestión.
app.delete('/gestion-realzza/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionRealzzaSchema();
    const { rowCount } = await pgPool.query('DELETE FROM gestion_realzza WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /gestion-realzza/:id', e); res.status(500).json({ success: false, message: 'No se pudo eliminar.' }); }
});

// POST /gestion-realzza/match — { dnis: [...] } → { <dni>: {asesor, tipo_base, sede, celular} } (última gestión).
app.post('/gestion-realzza/match', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionRealzzaSchema();
    const dnis = Array.from(new Set((req.body?.dnis || []).map(d => String(d).replace(/\D/g, '').replace(/^0+/, '')).filter(Boolean)));
    if (!dnis.length) return res.json({});
    const { rows } = await pgPool.query(`
      SELECT DISTINCT ON (dnin) dnin, asesor_realzza, tipo_base, sede, celular_gestionado
      FROM (
        SELECT regexp_replace(regexp_replace(dni_cliente, '\\D', '', 'g'), '^0+', '') AS dnin,
               asesor_realzza, tipo_base, sede, celular_gestionado, marca_temporal
        FROM gestion_realzza
        WHERE regexp_replace(regexp_replace(dni_cliente, '\\D', '', 'g'), '^0+', '') = ANY($1)
      ) t
      ORDER BY dnin, marca_temporal DESC NULLS LAST
    `, [dnis]);
    const map = {};
    rows.forEach(r => { map[r.dnin] = { asesor: r.asesor_realzza || '', tipo_base: r.tipo_base || '', sede: r.sede || '', celular: r.celular_gestionado || '' }; });
    res.json(map);
  } catch (e) { console.error('❌ POST /gestion-realzza/match', e); res.status(500).json({ success: false, message: 'No se pudo hacer el match.' }); }
});

// Control Supervisor (control_supervisor) → movido a gestion-service (:4004).
// (Endpoints /control-supervisor → movidos a gestion-service.)

// ─────────────────────────────────────────────────────────────────────────────
// 📞 GESTIÓN CALL CENTER → PostgreSQL (Neon). Reemplaza el Google Form de call.
// Misma mecánica que gestión realzza (30 columnas del form + marca_temporal + origen).
// GET devuelve las MISMAS cabeceras de la hoja /data/call.
// ─────────────────────────────────────────────────────────────────────────────
const GC_COLS = [
  'marca_temporal', 'marca_temporal_raw', 'asesor_contact', 'dni_cliente', 'tipo_cliente',
  'estado_gestion', 'medio_primer_contacto', 'celular_gestionado', 'resultado_gestion',
  'producto_interes', 'motivo_interes', 'motivo_agendamiento', 'fecha_interes_agendamiento',
  'hora_interes_agendamiento', 'fecha_interes_derivacion', 'hora_interes_derivacion',
  'comentario_derivacion', 'comentario_agendamiento', 'motivo_no_interes', 'comentario_no_interes',
  'motivo_no_atendible', 'comentario_no_atendible', 'motivos_tercero_relacionado', 'fecha_rellamada',
  'hora_rellamada', 'numero_titular_actual', 'motivo_no_contacto', 'sede', 'kommo',
  'motivo_no_cierre', 'comentario_venta_no_concretada', 'origen',
];

let gcSchemaLista = false;
async function ensureGestionCallSchema() {
  if (!pgPool || gcSchemaLista) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS gestion_call (
      id                             BIGSERIAL PRIMARY KEY,
      marca_temporal                 TIMESTAMP,
      marca_temporal_raw             TEXT,
      asesor_contact                 TEXT,
      dni_cliente                    TEXT,
      tipo_cliente                   TEXT,
      estado_gestion                 TEXT,
      medio_primer_contacto          TEXT,
      celular_gestionado             TEXT,
      resultado_gestion              TEXT,
      producto_interes               TEXT,
      motivo_interes                 TEXT,
      motivo_agendamiento            TEXT,
      fecha_interes_agendamiento     TEXT,
      hora_interes_agendamiento      TEXT,
      fecha_interes_derivacion       TEXT,
      hora_interes_derivacion        TEXT,
      comentario_derivacion          TEXT,
      comentario_agendamiento        TEXT,
      motivo_no_interes              TEXT,
      comentario_no_interes          TEXT,
      motivo_no_atendible            TEXT,
      comentario_no_atendible        TEXT,
      motivos_tercero_relacionado    TEXT,
      fecha_rellamada                TEXT,
      hora_rellamada                 TEXT,
      numero_titular_actual          TEXT,
      motivo_no_contacto             TEXT,
      sede                           TEXT,
      kommo                          TEXT,
      motivo_no_cierre               TEXT,
      comentario_venta_no_concretada TEXT,
      origen                         TEXT NOT NULL DEFAULT 'app',
      creado_en                      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ix_gc_marca  ON gestion_call (marca_temporal);
    CREATE INDEX IF NOT EXISTS ix_gc_asesor ON gestion_call (asesor_contact);
    CREATE INDEX IF NOT EXISTS ix_gc_dni    ON gestion_call (dni_cliente);
  `);
  gcSchemaLista = true;
}

function mapCallRow(r, origen) {
  return [
    parseMarcaTemporal(r['Marca temporal']), toStr(r['Marca temporal']),
    toStr(r['ASESOR CONTACT']), toStr(r['DNI CLIENTE']), toStr(r['TIPO DE CLIENTE']), toStr(r['ESTADO DE GESTIÓN']),
    toStr(r['MEDIO DE PRIMER CONTACTO']), toStr(r['CELULAR GESTIONADO']), toStr(r['RESULTADO DE GESTIÓN']),
    toStr(r['PRODUCTO INTERÉS']), toStr(r['MOTIVO INTERÉS']), toStr(r['MOTIVO AGENDAMIENTO']),
    toStr(r['FECHA DE INTERÉS AGENDAMIENTO']), toStr(r['HORA APROXIMADA INTERÉS AGENDAMIENTO']),
    toStr(r['FECHA DE INTERÉS DERIVACIÓN']), toStr(r['HORA APROXIMADA INTERÉS DERIVACIÓN']),
    toStr(r['COMENTARIO ADICIONAL DERIVACIÓN']), toStr(r['COMENTARIO ADICIONAL AGENDAMIENTO']),
    toStr(r['MOTIVO NO INTERÉS']), toStr(r['COMENTARIO ADICIONAL NO INTERES']),
    toStr(r['MOTIVO NO ATENDIBLE']), toStr(r['COMENTARIO ADICIONAL NO ATENDIBLE']),
    toStr(r['MOTIVOS TERCERO RELACIONADO']), toStr(r['FECHA DE RE-LLAMADA']), toStr(r['HORA DE RELLAMADA']),
    toStr(r['NÚMERO TITULAR ACTUAL']), toStr(r['MOTIVO NO CONTACTO']), toStr(r['SEDE']), toStr(r['KOMMO']),
    toStr(r['MOTIVO DE NO CIERRE']), toStr(r['COMENTARIO VENTA NO CONCRETADA']),
    origen,
  ];
}

function gcRowToSheet(row) {
  return {
    id: row.id,
    'Marca temporal': row.marca_temporal_raw || '',
    'ASESOR CONTACT': row.asesor_contact || '',
    'DNI CLIENTE': row.dni_cliente || '',
    'TIPO DE CLIENTE': row.tipo_cliente || '',
    'ESTADO DE GESTIÓN': row.estado_gestion || '',
    'MEDIO DE PRIMER CONTACTO': row.medio_primer_contacto || '',
    'CELULAR GESTIONADO': row.celular_gestionado || '',
    'RESULTADO DE GESTIÓN': row.resultado_gestion || '',
    'PRODUCTO INTERÉS': row.producto_interes || '',
    'MOTIVO INTERÉS': row.motivo_interes || '',
    'MOTIVO AGENDAMIENTO': row.motivo_agendamiento || '',
    'FECHA DE INTERÉS AGENDAMIENTO': row.fecha_interes_agendamiento || '',
    'HORA APROXIMADA INTERÉS AGENDAMIENTO': row.hora_interes_agendamiento || '',
    'FECHA DE INTERÉS DERIVACIÓN': row.fecha_interes_derivacion || '',
    'HORA APROXIMADA INTERÉS DERIVACIÓN': row.hora_interes_derivacion || '',
    'COMENTARIO ADICIONAL DERIVACIÓN': row.comentario_derivacion || '',
    'COMENTARIO ADICIONAL AGENDAMIENTO': row.comentario_agendamiento || '',
    'MOTIVO NO INTERÉS': row.motivo_no_interes || '',
    'COMENTARIO ADICIONAL NO INTERES': row.comentario_no_interes || '',
    'MOTIVO NO ATENDIBLE': row.motivo_no_atendible || '',
    'COMENTARIO ADICIONAL NO ATENDIBLE': row.comentario_no_atendible || '',
    'MOTIVOS TERCERO RELACIONADO': row.motivos_tercero_relacionado || '',
    'FECHA DE RE-LLAMADA': row.fecha_rellamada || '',
    'HORA DE RELLAMADA': row.hora_rellamada || '',
    'NÚMERO TITULAR ACTUAL': row.numero_titular_actual || '',
    'MOTIVO NO CONTACTO': row.motivo_no_contacto || '',
    'SEDE': row.sede || '',
    'KOMMO': row.kommo || '',
    'MOTIVO DE NO CIERRE': row.motivo_no_cierre || '',
    'COMENTARIO VENTA NO CONCRETADA': row.comentario_venta_no_concretada || '',
  };
}

// (Removido) La gestión Call ya NO se migra desde Google Sheets: se registra
// directo en la BD (tabla gestion_call, POST /gestion-call) y se lee de ahí.

app.post('/gestion-call', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  const b = req.body || {};
  if (!b.asesor_contact || !b.dni_cliente || !b.estado_gestion) {
    return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (asesor, dni, estado de gestión).' });
  }
  try {
    await ensureGestionCallSchema();
    const t = ahoraLima();
    const valorDe = {
      marca_temporal: t.ts, marca_temporal_raw: t.raw, origen: 'app',
      asesor_contact: b.asesor_contact, dni_cliente: b.dni_cliente, tipo_cliente: b.tipo_cliente,
      estado_gestion: b.estado_gestion, medio_primer_contacto: b.medio_primer_contacto,
      celular_gestionado: b.celular_gestionado, resultado_gestion: b.resultado_gestion,
      producto_interes: b.producto_interes, motivo_interes: b.motivo_interes, motivo_agendamiento: b.motivo_agendamiento,
      fecha_interes_agendamiento: b.fecha_interes_agendamiento, hora_interes_agendamiento: b.hora_interes_agendamiento,
      fecha_interes_derivacion: b.fecha_interes_derivacion, hora_interes_derivacion: b.hora_interes_derivacion,
      comentario_derivacion: b.comentario_derivacion, comentario_agendamiento: b.comentario_agendamiento,
      motivo_no_interes: b.motivo_no_interes, comentario_no_interes: b.comentario_no_interes,
      motivo_no_atendible: b.motivo_no_atendible, comentario_no_atendible: b.comentario_no_atendible,
      motivos_tercero_relacionado: b.motivos_tercero_relacionado, fecha_rellamada: b.fecha_rellamada,
      hora_rellamada: b.hora_rellamada, numero_titular_actual: b.numero_titular_actual,
      motivo_no_contacto: b.motivo_no_contacto, sede: b.sede, kommo: b.kommo,
      motivo_no_cierre: b.motivo_no_cierre, comentario_venta_no_concretada: b.comentario_venta_no_concretada,
    };
    const params = GC_COLS.map(c => { const v = valorDe[c]; return v === undefined || v === '' ? null : v; });
    const ph = GC_COLS.map((_, i) => `$${i + 1}`).join(',');
    const { rows } = await pgPool.query(`INSERT INTO gestion_call (${GC_COLS.join(',')}) VALUES (${ph}) RETURNING id`, params);
    res.json({ success: true, id: rows[0].id, marca_temporal: valorDe.marca_temporal_raw });
  } catch (e) { console.error('❌ POST /gestion-call:', e); res.status(500).json({ success: false, message: 'No se pudo guardar la gestión.' }); }
});

// ⚠️ Igual que /gestion-realzza: sin desde/hasta esta tabla (aún más grande) puede tumbar
// el proceso. Se acota por defecto a los últimos 90 días.
app.get('/gestion-call', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionCallSchema();
    let desde = req.query.desde ? String(req.query.desde) : '';
    const hasta = req.query.hasta ? String(req.query.hasta) : '';
    const agendaDia = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.agendaDia || '')) ? String(req.query.agendaDia) : '';
    if (!desde && !hasta && !agendaDia) {
      const d = new Date(); d.setDate(d.getDate() - 90);
      desde = d.toISOString().slice(0, 10);
    }
    const cond = []; const params = [];
    if (desde) { params.push(`${desde} 00:00:00`); cond.push(`marca_temporal >= $${params.length}`); }
    if (hasta) { params.push(`${hasta} 23:59:59`); cond.push(`marca_temporal <= $${params.length}`); }
    if (agendaDia) condAgendaDia('gestion_call', agendaDia, params, cond);
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    const { rows } = await pgPool.query(`SELECT * FROM gestion_call ${where} ORDER BY marca_temporal DESC NULLS LAST`, params);
    streamJsonRows(res, rows, gcRowToSheet);
  } catch (e) { console.error('❌ GET /gestion-call:', e); res.status(500).json({ success: false, message: 'No se pudieron obtener las gestiones.' }); }
});

// Mapa cabecera de hoja → columna BD (Call), para editar desde el grid.
const CALL_SHEET_TO_COL = {
  'ASESOR CONTACT': 'asesor_contact', 'DNI CLIENTE': 'dni_cliente', 'TIPO DE CLIENTE': 'tipo_cliente',
  'ESTADO DE GESTIÓN': 'estado_gestion', 'MEDIO DE PRIMER CONTACTO': 'medio_primer_contacto', 'CELULAR GESTIONADO': 'celular_gestionado',
  'RESULTADO DE GESTIÓN': 'resultado_gestion', 'PRODUCTO INTERÉS': 'producto_interes', 'MOTIVO INTERÉS': 'motivo_interes',
  'MOTIVO AGENDAMIENTO': 'motivo_agendamiento', 'FECHA DE INTERÉS AGENDAMIENTO': 'fecha_interes_agendamiento',
  'HORA APROXIMADA INTERÉS AGENDAMIENTO': 'hora_interes_agendamiento', 'FECHA DE INTERÉS DERIVACIÓN': 'fecha_interes_derivacion',
  'HORA APROXIMADA INTERÉS DERIVACIÓN': 'hora_interes_derivacion', 'COMENTARIO ADICIONAL DERIVACIÓN': 'comentario_derivacion',
  'COMENTARIO ADICIONAL AGENDAMIENTO': 'comentario_agendamiento', 'MOTIVO NO INTERÉS': 'motivo_no_interes',
  'COMENTARIO ADICIONAL NO INTERES': 'comentario_no_interes', 'MOTIVO NO ATENDIBLE': 'motivo_no_atendible',
  'COMENTARIO ADICIONAL NO ATENDIBLE': 'comentario_no_atendible', 'MOTIVOS TERCERO RELACIONADO': 'motivos_tercero_relacionado',
  'FECHA DE RE-LLAMADA': 'fecha_rellamada', 'HORA DE RELLAMADA': 'hora_rellamada', 'NÚMERO TITULAR ACTUAL': 'numero_titular_actual',
  'MOTIVO NO CONTACTO': 'motivo_no_contacto', 'SEDE': 'sede', 'KOMMO': 'kommo',
  'MOTIVO DE NO CIERRE': 'motivo_no_cierre', 'COMENTARIO VENTA NO CONCRETADA': 'comentario_venta_no_concretada',
};

// PUT /gestion-call/:id — edita una gestión.
app.put('/gestion-call/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionCallSchema();
    const { sets, params } = construirUpdate(req.body, CALL_SHEET_TO_COL, GC_COLS);
    if (!sets.length) return res.status(400).json({ success: false, message: 'Nada para actualizar.' });
    params.push(parseInt(req.params.id, 10));
    const { rowCount } = await pgPool.query(`UPDATE gestion_call SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /gestion-call/:id', e); res.status(500).json({ success: false, message: 'No se pudo actualizar.' }); }
});

// DELETE /gestion-call/:id — elimina una gestión.
app.delete('/gestion-call/:id', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionCallSchema();
    const { rowCount } = await pgPool.query('DELETE FROM gestion_call WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Gestión no encontrada.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /gestion-call/:id', e); res.status(500).json({ success: false, message: 'No se pudo eliminar.' }); }
});

// POST /gestion-call/migrar-brenda-realzza?key=brenda-sep-2026 — migración one-shot.
// Mueve las gestiones de BRENDA (BERNAL BAZAN BRENDA) de gestion_call → gestion_realzza
// para septiembre-2026 en adelante (su pase de canal). Transaccional e idempotente:
// solo mueve las filas que sigan en gestion_call. tipo_cliente → tipo_base; kommo se
// descarta (no existe en Realzza). asesor_contact → asesor_realzza.
app.post('/gestion-call/migrar-brenda-realzza', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (req.query.key !== 'brenda-sep-2026') return res.status(403).json({ success: false, message: 'Clave inválida.' });
  const cliente = await pgPool.connect();
  try {
    await ensureGestionCallSchema();
    await ensureGestionRealzzaSchema();
    const WHERE = `asesor_contact ILIKE '%BERNAL BAZAN BRENDA%'
      AND marca_temporal >= '2026-09-01' AND marca_temporal < '2026-10-01'`;
    await cliente.query('BEGIN');
    const antes = await cliente.query(`SELECT COUNT(*)::int AS n FROM gestion_call WHERE ${WHERE}`);
    const ins = await cliente.query(`
      INSERT INTO gestion_realzza (
        marca_temporal, marca_temporal_raw, asesor_realzza, sede, tipo_base,
        dni_cliente, celular_gestionado, estado_gestion, medio_primer_contacto,
        resultado_gestion, producto_interes, motivo_interes, motivo_agendamiento,
        fecha_interes_agendamiento, hora_interes_agendamiento, comentario_agendamiento,
        fecha_interes_derivacion, hora_interes_derivacion, comentario_derivacion,
        motivo_no_interes, comentario_no_interes, motivo_no_atendible, comentario_no_atendible,
        motivos_tercero_relacionado, fecha_rellamada, hora_rellamada, numero_titular_actual,
        motivo_no_contacto, motivo_no_cierre, comentario_venta_no_concretada, origen)
      SELECT
        marca_temporal, marca_temporal_raw, asesor_contact, sede, tipo_cliente,
        dni_cliente, celular_gestionado, estado_gestion, medio_primer_contacto,
        resultado_gestion, producto_interes, motivo_interes, motivo_agendamiento,
        fecha_interes_agendamiento, hora_interes_agendamiento, comentario_agendamiento,
        fecha_interes_derivacion, hora_interes_derivacion, comentario_derivacion,
        motivo_no_interes, comentario_no_interes, motivo_no_atendible, comentario_no_atendible,
        motivos_tercero_relacionado, fecha_rellamada, hora_rellamada, numero_titular_actual,
        motivo_no_contacto, motivo_no_cierre, comentario_venta_no_concretada, COALESCE(origen,'app')
      FROM gestion_call WHERE ${WHERE}`);
    const del = await cliente.query(`DELETE FROM gestion_call WHERE ${WHERE}`);
    await cliente.query('COMMIT');
    res.json({ success: true, encontradas: antes.rows[0].n, insertadas: ins.rowCount, eliminadas: del.rowCount });
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    console.error('❌ POST /gestion-call/migrar-brenda-realzza', e);
    res.status(500).json({ success: false, message: 'No se pudo migrar.' });
  } finally { cliente.release(); }
});

// POST /gestion-call/migrar-call-a-realzza-nov?key=pase-realzza-nov2026 — migración one-shot.
// Mueve las gestiones de Karen Quispe, Judy, Maria Morales y Patricia Moreto (su pase de
// Call a Realzza Chiclayo) de gestion_call → gestion_realzza desde el 1-nov-2026 en
// adelante. Mismo criterio que migrar-brenda-realzza: transaccional, idempotente (solo
// mueve lo que siga en gestion_call), tipo_cliente → tipo_base, asesor_contact → asesor_realzza.
app.post('/gestion-call/migrar-call-a-realzza-nov', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  if (req.query.key !== 'pase-realzza-nov2026') return res.status(403).json({ success: false, message: 'Clave inválida.' });
  const cliente = await pgPool.connect();
  try {
    await ensureGestionCallSchema();
    await ensureGestionRealzzaSchema();
    const NOMBRES = ['QUISPE FONSECA KAREN AIMEE', 'TORRES ALVARADO JUDY ESMERALDA', 'MORALES ÑIQUE MARIA CANDELARIA', 'MORETO DELGADO PATRICIA ESTEFANY'];
    const WHERE = `(${NOMBRES.map((_, i) => `asesor_contact ILIKE $${i + 1}`).join(' OR ')})
      AND marca_temporal >= '2026-11-01'`;
    const params = NOMBRES.map(n => `%${n}%`);
    await cliente.query('BEGIN');
    const antes = await cliente.query(`SELECT COUNT(*)::int AS n FROM gestion_call WHERE ${WHERE}`, params);
    const ins = await cliente.query(`
      INSERT INTO gestion_realzza (
        marca_temporal, marca_temporal_raw, asesor_realzza, sede, tipo_base,
        dni_cliente, celular_gestionado, estado_gestion, medio_primer_contacto,
        resultado_gestion, producto_interes, motivo_interes, motivo_agendamiento,
        fecha_interes_agendamiento, hora_interes_agendamiento, comentario_agendamiento,
        fecha_interes_derivacion, hora_interes_derivacion, comentario_derivacion,
        motivo_no_interes, comentario_no_interes, motivo_no_atendible, comentario_no_atendible,
        motivos_tercero_relacionado, fecha_rellamada, hora_rellamada, numero_titular_actual,
        motivo_no_contacto, motivo_no_cierre, comentario_venta_no_concretada, origen)
      SELECT
        marca_temporal, marca_temporal_raw, asesor_contact, sede, tipo_cliente,
        dni_cliente, celular_gestionado, estado_gestion, medio_primer_contacto,
        resultado_gestion, producto_interes, motivo_interes, motivo_agendamiento,
        fecha_interes_agendamiento, hora_interes_agendamiento, comentario_agendamiento,
        fecha_interes_derivacion, hora_interes_derivacion, comentario_derivacion,
        motivo_no_interes, comentario_no_interes, motivo_no_atendible, comentario_no_atendible,
        motivos_tercero_relacionado, fecha_rellamada, hora_rellamada, numero_titular_actual,
        motivo_no_contacto, motivo_no_cierre, comentario_venta_no_concretada, COALESCE(origen,'app')
      FROM gestion_call WHERE ${WHERE}`, params);
    const del = await cliente.query(`DELETE FROM gestion_call WHERE ${WHERE}`, params);
    await cliente.query('COMMIT');
    res.json({ success: true, encontradas: antes.rows[0].n, insertadas: ins.rowCount, eliminadas: del.rowCount });
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    console.error('❌ POST /gestion-call/migrar-call-a-realzza-nov', e);
    res.status(500).json({ success: false, message: 'No se pudo migrar.' });
  } finally { cliente.release(); }
});

// POST /gestion-call/match — { dnis: [...] } → { <dni>: {asesor, tipo_cliente, sede, kommo, celular} }
// Devuelve la ÚLTIMA gestión Call de cada DNI (para atribuir las ventas del Excel).
app.post('/gestion-call/match', async (req, res) => {
  if (!pgPool) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
  try {
    await ensureGestionCallSchema();
    const dnis = Array.from(new Set((req.body?.dnis || []).map(d => String(d).replace(/\D/g, '').replace(/^0+/, '')).filter(Boolean)));
    if (!dnis.length) return res.json({});
    const { rows } = await pgPool.query(`
      SELECT DISTINCT ON (dnin) dnin, asesor_contact, tipo_cliente, sede, kommo, celular_gestionado
      FROM (
        SELECT regexp_replace(regexp_replace(dni_cliente, '\\D', '', 'g'), '^0+', '') AS dnin,
               asesor_contact, tipo_cliente, sede, kommo, celular_gestionado, marca_temporal
        FROM gestion_call
        WHERE regexp_replace(regexp_replace(dni_cliente, '\\D', '', 'g'), '^0+', '') = ANY($1)
      ) t
      ORDER BY dnin, marca_temporal DESC NULLS LAST
    `, [dnis]);
    const map = {};
    rows.forEach(r => { map[r.dnin] = { asesor: r.asesor_contact || '', tipo_cliente: r.tipo_cliente || '', sede: r.sede || '', kommo: r.kommo || '', celular: r.celular_gestionado || '' }; });
    res.json(map);
  } catch (e) { console.error('❌ POST /gestion-call/match', e); res.status(500).json({ success: false, message: 'No se pudo hacer el match.' }); }
});

// (Unificado) Sin app.listen: el servidor unificado (server.js) escucha en un solo
// puerto. Se conserva la inicialización de esquemas al cargar el módulo.
Promise.all([ensureUsuariosSchema(), ensurePermisosSchema(), ensureGestionRealzzaSchema(), ensureGestionCallSchema()])
  .then(async () => {
    if (!pgPool) return;
    console.log('🐘 [sheets] Esquemas verificados (usuarios, permisos, gestión realzza, gestión call).');
    await migrarUsuariosDesdeSheet();
  })
  .catch((e) => console.error('❌ [sheets] No se pudo verificar el esquema:', e));

module.exports = app;
