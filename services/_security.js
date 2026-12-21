// ─────────────────────────────────────────────────────────────────────────────
// Middlewares de seguridad comunes a los 4 sub-servicios (sheets/ventas/gestion/aula).
// Cada services/*.js es su propia app de Express (montada por prefijo en server.js),
// así que cada una necesita aplicar esto por separado — los settings de Express
// (como trust proxy) NO se heredan entre una app padre y una app montada.
// ─────────────────────────────────────────────────────────────────────────────
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { usarPool, modulosDe, limpiarAlcance, esJefaturaRealzza } = require('./_alcance');

// Firma los tokens de sesión (JWT) y los de servicio (llamadas internas entre
// microservicios). OBLIGATORIO en producción — sin esto el servidor no arranca,
// a propósito: mejor que falle al desplegar a que corra "autenticando" con un
// secreto vacío/adivinable.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('Falta JWT_SECRET en las variables de entorno — es obligatorio para firmar/validar sesiones.');
}

// ALLOWED_ORIGINS en el .env: lista separada por comas, sin espacios, p.ej.
//   ALLOWED_ORIGINS=https://dashboard-leoncito.onrender.com
// Si NO está configurada, se permite cualquier origen (comportamiento de antes) —
// nunca el default "más seguro" a costa de bloquear al propio frontend en
// producción. En cuanto se setee ALLOWED_ORIGINS, ahí sí se restringe a esa lista.
const origenesPermitidos = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

const corsOptions = {
  origin(origin, cb) {
    if (!origenesPermitidos.length) return cb(null, true);   // sin configurar → abierto
    // Sin origin = llamada no-browser (curl, health-check del hosting, servidor a
    // servidor) — se deja pasar. CORS es una política que solo aplica DENTRO del
    // navegador; no es un control de acceso real (eso lo hace la autenticación).
    if (!origin || origenesPermitidos.includes(origin)) return cb(null, true);
    cb(null, false);   // origen no permitido → sin cabecera CORS (el navegador bloquea la lectura)
  },
  // El navegador guarda 24 h el resultado del "preflight" (OPTIONS → 204). Sin esto repetía
  // la verificación antes de casi cada petición: ~89 mil OPTIONS extra al mes.
  maxAge: 86400,
};

/** Límite general por IP: 600 peticiones / 15 min (dashboard con varias pantallas
 *  consultando seguido — generoso a propósito para no afectar el uso normal). */
const limiteGeneral = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Demasiadas solicitudes. Intenta de nuevo en unos minutos.' },
});

/** Límite para el login: frena fuerza bruta de contraseñas sin bloquear el uso
 *  real. OJO: muchas personas de la MISMA tienda/oficina comparten una sola IP
 *  pública (NAT) — con 15/15min, dos o tres personas probando usuario/clave en
 *  la misma ventana (o alguien reintentando) ya tumbaba el login para TODOS los
 *  que están detrás de esa IP. 60 sigue siendo demasiado bajo para que un
 *  ataque de fuerza bruta real llegue a algo contra bcrypt, pero no golpea el
 *  uso normal de varias personas a la vez. Se aplica SOLO a /auth/login y
 *  /auth/cambiar-password, no a todo el servicio. */
const limiteLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Demasiados intentos de inicio de sesión. Espera unos minutos.' },
});

/** Límite de la consulta pública de marca del login (frena el barrido de usuarios). */
const limiteMarca = rateLimit({ windowMs: 15 * 60 * 1000, max: 200, standardHeaders: true, legacyHeaders: false, message: {} });

/** Límite para "olvidé mi contraseña" (pedir y usar el código): más estricto que el login. */
const limiteRecuperar = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Demasiados intentos. Espera unos minutos y vuelve a probar.' },
});

// Freno de fuerza bruta POR CUENTA (el límite por IP no basta: los usuarios son DNIs). En
// memoria: el servicio corre en 1 sola instancia. 8 fallos desde la misma IP, o 40 en total
// (ataque repartido), bloquean esa cuenta 15 min.
const FALLOS_VENTANA_MS = 15 * 60 * 1000;
const fallosLogin = new Map();   // clave → { n, hasta }
const clavesFallo = (usuario, ip) => {
  const u = String(usuario || '').trim().toLowerCase().slice(0, 100);
  return [[`${u}|${ip}`, 8], [`${u}|*`, 40]];
};
function cuentaBloqueada(usuario, ip) {
  return clavesFallo(usuario, ip).some(([k, max]) => {
    const f = fallosLogin.get(k);
    return !!f && f.hasta > Date.now() && f.n >= max;
  });
}
function registrarFallo(usuario, ip) {
  const ahora = Date.now();
  if (fallosLogin.size > 5000) for (const [k, f] of fallosLogin) if (f.hasta <= ahora) fallosLogin.delete(k);
  for (const [k] of clavesFallo(usuario, ip)) {
    const f = fallosLogin.get(k);
    if (f && f.hasta > ahora) f.n++; else fallosLogin.set(k, { n: 1, hasta: ahora + FALLOS_VENTANA_MS });
  }
}
function limpiarFallos(usuario, ip) { for (const [k] of clavesFallo(usuario, ip)) fallosLogin.delete(k); }

/** Aplica trust proxy + helmet + CORS + límite general. Llamar justo después de
 *  crear la app, ANTES de crearRequireAuth, leerCuerpo y las rutas. */
function aplicarSeguridad(app) {
  // Render sirve *.onrender.com detrás de Cloudflare — la cadena real es
  // cliente → Cloudflare → proxy de Render → esta app, 2 saltos antes de
  // llegar acá. Con trust proxy=1 (un solo salto) el req.ip resuelto era el
  // del proxy interno de Render, NO el del cliente — y como ese proxy es el
  // MISMO para toda la app, todo el tráfico terminaba compartiendo un único
  // cupo de rate limit (el incidente real: alguien probando varias cuentas
  // agotó el límite de login para cualquiera que entrara después). Con 2 se
  // resuelve la IP real del cliente, uno por persona.
  app.set('trust proxy', 2);
  app.use(helmet({
    contentSecurityPolicy: false,   // API JSON pura, sin CSP (eso lo maneja el front)
    // El front vive en OTRO origen (Render del backend ≠ Render del front) — el
    // default 'same-origin' de Helmet bloquearía la lectura cross-origin en el
    // navegador aunque CORS la permita (son mecanismos distintos). 'cross-origin'
    // deja que CORS sea quien decida.
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }));
  app.use(cors(corsOptions));
  app.use(limiteGeneral);
}

// ─────────────────────────────────────────────────────────────────────────────
// Autenticación (JWT): el login firma un token con la identidad del usuario;
// cada ruta (salvo las explícitamente públicas) lo exige en el header
// `Authorization: Bearer <token>` y lo deja en `req.usuario`.
// ─────────────────────────────────────────────────────────────────────────────

/** Firma el token de sesión de un usuario logueado. 12h = una jornada; después
 *  tiene que volver a loguearse (igual que el cierre por inactividad del front,
 *  pero validado del lado del servidor, no solo de palabra). */
function firmarToken(usuario) {
  const payload = {
    usuario: usuario.usuario, nombre: usuario.nombre, rol: usuario.rol,
    sede: usuario.sede, sedes: usuario.sedes, vendedor: usuario.vendedor,
    canal: usuario.canal, modulos: usuario.modulos,
  };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '12h' });
}

/** Token de SERVICIO (no de un usuario) para las llamadas internas entre
 *  microservicios (p.ej. gestion.js → GET /sheets/data/sedes). Larga duración:
 *  es interno, no lo ve ningún navegador, y rotarlo requiere redeploy de ambos
 *  lados a la vez. */
function firmarTokenServicio() {
  return jwt.sign({ servicio: true }, JWT_SECRET, { expiresIn: '3650d' });
}

// ─────────────────────────────────────────────────────────────────────────────
// Sesión VIGENTE: el token solo dice quién es. El rol, las sedes y los módulos se leen de la
// tabla `usuarios` (caché de 30 s), nunca del navegador ni de lo que decía el token al
// iniciar sesión. Así, desactivar a alguien, cambiarle el rol o la contraseña corta o
// actualiza sus sesiones abiertas en segundos.
// ─────────────────────────────────────────────────────────────────────────────
const poolSesion = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 2 })
  : null;
if (poolSesion) poolSesion.on('error', (e) => console.error('⚠️ pool de sesión:', e.message));
usarPool(poolSesion);
const SESION_TTL_MS = 30 * 1000;
const sesiones = new Map();   // usuario (minúsculas) → { t, u }

async function usuarioVigente(usuario) {
  const k = String(usuario || '').toLowerCase();
  const hit = sesiones.get(k);
  if (hit && Date.now() - hit.t < SESION_TTL_MS) return hit.u;
  try {
    const { rows } = await poolSesion.query('SELECT * FROM usuarios WHERE lower(usuario) = $1 LIMIT 1', [k]);
    const r = rows[0];
    const u = r && r.activo ? {
      nombre: r.nombre || '', rol: r.rol || '', sede: r.sede || '',
      sedes: Array.isArray(r.sedes) && r.sedes.length ? r.sedes : (r.sede ? [r.sede] : []),
      vendedor: r.vendedor || '', canal: r.canal || '',
      modulos: Array.isArray(r.modulos) ? r.modulos : null,
      debeCambiar: !!r.debe_cambiar_password,
      claveDesde: r.password_cambiada_en ? Math.floor(new Date(r.password_cambiada_en).getTime() / 1000) : 0,
    } : null;
    sesiones.set(k, { t: Date.now(), u });
    return u;
  } catch (e) {
    if (hit) return hit.u;   // la BD falló un momento: vale lo último que se leyó de ella
    throw e;
  }
}
/** Olvida lo cacheado (llamar al crear/editar/borrar usuarios o cambiar contraseñas). */
function invalidarSesiones() { sesiones.clear(); limpiarAlcance(); }

const rolDe = (req) => String(req.usuario?.rol || '').trim().toLowerCase();
const esAdmin = (req) => !!req.usuario?.servicio || rolDe(req) === 'admin';
const ROLES_JEFATURA = ['admin', 'gerente', 'supervisor', 'jefe_almacen'];
const ESCRITURA = ['POST', 'PUT', 'PATCH', 'DELETE'];

/** Reglas por rol, aplicadas en el SERVIDOR. Van después de crearRequireAuth y antes de las rutas.
 *   nivel 'admin'    → solo administrador.
 *   nivel 'jefatura' → admin / gerente / supervisor / jefe de almacén (y con el módulo, si hay `modulos`).
 *  `roles`: otros roles que también pasan (p. ej. chofer).
 *  `modulos`: hay que tener asignado alguno de esos módulos en Seguridad.
 *  `jefaturaRz`: la jefatura Realzza también pasa sin el módulo (Plantilla de Cierre).
 *  `metodos`: por defecto solo los que escriben (POST/PUT/PATCH/DELETE). */
function aplicarReglas(app, reglas) {
  for (const { rutas, nivel, metodos = ESCRITURA, modulos = [], roles = [], jefaturaRz = false } of reglas) {
    app.use(rutas, (req, res, next) => {
      if (!metodos.includes(req.method) || esAdmin(req)) return next();
      // Con `modulos`, ser de jefatura no basta: hay que tener alguno de esos módulos.
      const suyos = req.usuario?.modulosEfectivos || [];
      const pasa = modulos.length
        ? roles.includes(rolDe(req)) || modulos.some(m => suyos.includes(m)) || (jefaturaRz && esJefaturaRealzza(req.usuario, suyos))
        : nivel === 'jefatura' && ROLES_JEFATURA.includes(rolDe(req));
      if (pasa) { req.reglaOk = true; return next(); }
      console.warn(`🚫 Acceso denegado: ${req.usuario?.usuario || '?'} (${rolDe(req) || 'sin rol'}) ${req.method} ${req.baseUrl}${req.path}`);
      res.status(403).json({ success: false, message: 'No tienes permiso para hacer esto.' });
    });
  }
}

/** Crea el middleware que exige el token en cada request, salvo las rutas
 *  públicas que se le pasen (método + path EXACTOS, relativos al mount point:
 *  dentro de sheets.js un POST a /sheets/auth/login llega como '/auth/login'). */
function crearRequireAuth(rutasPublicas = []) {
  return async function requireAuth(req, res, next) {
    const esPublica = rutasPublicas.some(r => r.metodo === req.method && r.ruta === req.path);
    if (esPublica) return next();

    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    if (!token) return res.status(401).json({ success: false, message: 'No autenticado.' });

    const invalida = () => res.status(401).json({ success: false, message: 'Sesión inválida o expirada. Vuelve a iniciar sesión.' });
    let datos;
    try { datos = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }); } catch (e) { return invalida(); }
    if (!datos.servicio) {
      if (!poolSesion) return res.status(500).json({ success: false, message: 'Base de datos no configurada.' });
      let vigente, modulosEfectivos;
      try {
        vigente = await usuarioVigente(datos.usuario);
        if (vigente) modulosEfectivos = await modulosDe(vigente);
      } catch (e) {
        console.error('❌ No se pudo validar la sesión:', e.message);
        return res.status(503).json({ success: false, message: 'No se pudo validar tu sesión. Intenta de nuevo.' });
      }
      // Dado de baja, o token anterior al último cambio de contraseña.
      if (!vigente || (datos.iat || 0) < vigente.claveDesde) return invalida();
      // Clave inicial sin cambiar: no se entra a nada hasta cambiarla. Es 401 para que la web cierre
      // la sesión; al volver a ingresar, el login pide la clave nueva (esa ruta es pública).
      if (vigente.debeCambiar) return res.status(401).json({ success: false, message: 'Primero cambia tu contraseña inicial. Vuelve a iniciar sesión.' });
      const { claveDesde, debeCambiar, ...actual } = vigente;
      datos = { ...datos, ...actual, modulosEfectivos };
    }
    req.usuario = datos;
    next();
  };
}

/** Lee el cuerpo JSON. Va DESPUÉS de crearRequireAuth: sin sesión (rutas públicas del login) solo
 *  se aceptan 20 KB, para que nadie de fuera llene la memoria con envíos grandes. */
function leerCuerpo(limite) {
  const conSesion = express.json({ limit: limite });
  const publico = express.json({ limit: '20kb' });
  return (req, res, next) => (req.usuario ? conSesion : publico)(req, res, (e) => {
    if (!e) return next();
    const grande = e.type === 'entity.too.large';
    res.status(grande ? 413 : 400).json({ success: false, message: grande ? 'El envío es demasiado grande.' : 'La solicitud no es válida.' });
  });
}

// ── Fotos en Storage. La ruta se arma con la clave maestra de Supabase: solo se aceptan las que
// genera el propio servidor ("123/0.jpg", "auditoria-kommo/45/0-1700000000000.jpg"), nunca "../". ──
const esFotoNueva = (v) => typeof v === 'string' && /^data:image\/\w+;base64,/.test(v);
const esRutaFoto = (v) => typeof v === 'string' && /^(?:auditoria-kommo\/)?\d+\/[\w-]+\.\w+$/.test(v);

/** Dirección de avisos push: solo los servicios de los navegadores (Chrome/Edge/Android, Firefox, Safari). */
function esDestinoPush(v) {
  try {
    const u = new URL(String(v));
    return u.protocol === 'https:' && !u.port && !u.username && !u.password
      && /^(?:fcm\.googleapis\.com|(?:[\w-]+\.)*push\.services\.mozilla\.com|(?:[\w-]+\.)*push\.apple\.com|(?:[\w-]+\.)+notify\.windows\.com)$/.test(u.hostname);
  } catch { return false; }
}

// ── Cierre de registros a las 21:00 (hora de Lima) para las tiendas Realzza ──────────────
// Asesores/vendedores y jefaturas cuya sede es SOLO de Realzza (realzzachiclayo, realzzapiura,
// realzzalima) no pueden registrar ni editar desde las 21:00 hasta la medianoche: gestión,
// KOMMO, market place, plantilla de cierre, marcas del cronograma y registro del supervisor.
// El administrador, los usuarios de "todas" las sedes y los tokens de servicio no se bloquean.
const HORA_CIERRE_REGISTRO = 21;
function horaLima(fecha = new Date()) {
  const h = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour: '2-digit', hour12: false }).format(fecha);
  return parseInt(h, 10) % 24;
}
const claveSede = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
function esUsuarioTiendaRealzza(u) {
  if (!u || u.servicio || String(u.rol || '').toLowerCase() === 'admin') return false;
  const sedes = (Array.isArray(u.sedes) && u.sedes.length ? u.sedes : [u.sede]).map(claveSede).filter(Boolean);
  return sedes.length > 0 && sedes.every(s => s.startsWith('realzza'));
}
function fueraDeHorarioRegistro(u, fecha = new Date()) {
  return esUsuarioTiendaRealzza(u) && horaLima(fecha) >= HORA_CIERRE_REGISTRO;
}
const MSG_FUERA_DE_HORARIO = 'El registro cierra a las 9:00 p. m. Ya no es posible registrar hoy; podrás hacerlo de nuevo mañana.';
/** Bloquea escrituras de registro fuera de horario. `rutas`: prefijos del servicio. Las
 *  consultas por POST (match, sync) no se bloquean. Va DESPUÉS de crearRequireAuth. */
function bloquearRegistroNocturno(app, rutas, metodos = ['POST', 'PUT', 'PATCH']) {
  app.use(rutas, (req, res, next) => {
    if (!metodos.includes(req.method) || /(^|\/)(match|lead-match|sync[\w-]*)(\/|$)/.test(req.path)) return next();
    if (!fueraDeHorarioRegistro(req.usuario)) return next();
    console.warn(`🌙 Registro fuera de horario: ${req.usuario?.usuario || '?'} ${req.method} ${req.baseUrl}${req.path}`);
    res.status(403).json({ success: false, fueraDeHorario: true, message: MSG_FUERA_DE_HORARIO });
  });
}

module.exports = {
  bloquearRegistroNocturno, fueraDeHorarioRegistro, horaLima,
  leerCuerpo, esFotoNueva, esRutaFoto, esDestinoPush,
  aplicarSeguridad, limiteLogin, limiteRecuperar, limiteMarca, firmarToken, firmarTokenServicio, crearRequireAuth,
  aplicarReglas, esAdmin, invalidarSesiones, cuentaBloqueada, registrarFallo, limpiarFallos,
};
