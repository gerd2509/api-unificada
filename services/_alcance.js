// ─────────────────────────────────────────────────────────────────────────────
// ALCANCE: qué datos puede LEER (y sobre qué filas puede escribir) cada usuario.
//
//   1. Denegado por defecto: una ruta que no esté en la lista del servicio → 403. Al crear un
//      endpoint nuevo hay que agregarlo en su lista (aplicarAlcance de cada services/*.js).
//   2. Módulo: solo entra quien tenga asignado alguno de los módulos que usan esa ruta.
//   3. Filas: el vendedor recibe SOLO lo suyo; la jefatura con sede fija, SOLO lo de su(s)
//      sede(s); quien tiene 'todas' o 'call', todo lo de sus módulos. Admin: sin límites.
//
// Todo sale de la sesión (tabla `usuarios`), nunca de lo que pida el navegador: los parámetros
// `vendedor`, `cc` o `tienda` ajenos se reemplazan por los propios.
// ─────────────────────────────────────────────────────────────────────────────
const { ASESORES_CC } = require('./_asesores');

const sinTildes = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
/** 'SEDE RELENOR FERREÑAFE' → 'sederelenorferrenafe' (igual que SedeConfigService.normalizar). */
const normSede = (v) => sinTildes(v).toLowerCase().replace(/[^a-z0-9]/g, '');
const normNombre = (v) => sinTildes(v).toUpperCase().replace(/\s+/g, ' ').trim();
const normDni = (v) => String(v ?? '').replace(/\D/g, '').replace(/^0+/, '');

const ZONAS = {
  centro: ['lambayeque', 'ferrenafe'],
  norte: ['motupe', 'olmos', 'jayanca', 'mochumi', 'morrope'],
  sur: ['oyotun', 'cayalti', 'chongoyape'],
  expansion: ['realzzapiura', 'realzzalima'],
};

// ── Módulos por defecto de quien no los tiene asignados uno por uno (modulos = null) ─────────
// Copia de DEFAULT_PERMISSIONS de permissions.service.ts; la tabla `permisos` manda sobre esto.
const M_CALL = ['agendamientos-sedes', 'gestion-sede', 'gestion-derivaciones-sede', 'control-gestion-sede', 'cierre-gestion-sedes',
  'gestion-call-sedes', 'control-call-sedes', 'evolucion-registros', 'ventas-sedes', 'pizarra-metas', 'avance-cartera',
  'tendencia-cartera', 'embudos-gestion', 'registro-gestion', 'comparativo-cartera-ventas', 'concrecion-cartera', 'maduracion-leads',
  'registro-kommo', 'gestion-kommo', 'atribucion-call', 'avance-metas', 'reporte-global', 'seguimiento-135', 'ventas-linea', 'evolutivo-asesor'];
const M_REALZZA = ['agendamientos-campo', 'gestion-campo', 'ventas-campo', 'cierre', 'avance-cartera', 'embudos-gestion', 'concrecion-cartera',
  'registro-supervisor', 'control-supervisor', 'gestion-supervisor', 'actividad-realzza', 'maduracion-leads', 'registro-kommo', 'gestion-kommo',
  'seguimiento-135', 'ventas-linea', 'evolutivo-asesor', 'listado-kommo-realzza', 'embudo-market-place', 'registro-asistencia', 'horarios',
  'cierre-diario-realzza'];
const M_ZONA = ['control-gestion-sede', 'cierre-gestion-sedes'];
const M_VENDEDOR = ['mi-panel', 'registro-gestion', 'registro-market-place', 'registro-derivaciones'];
const POR_PERFIL = (call, realzza, zona) => ({ call, realzza, zona });
const DEFECTO = {
  gerente: POR_PERFIL(M_CALL, M_REALZZA, M_ZONA),
  supervisor: POR_PERFIL(M_CALL, M_REALZZA, M_ZONA),
  vendedor: POR_PERFIL(M_VENDEDOR, [...M_VENDEDOR, 'registro-kommo', 'registro-asistencia'], M_VENDEDOR),
};
const M_JEFE_ALMACEN = ['logistica-registrar', 'logistica-entregas', 'logistica-despacho', 'logistica-calendario', 'logistica-rutas'];
const M_POR_ROL = { jefe_almacen: M_JEFE_ALMACEN, chofer: ['logistica-despacho', 'logistica-rutas'], almacenero: ['logistica-registrar', 'logistica-despacho'] };

let pool = null;   // lo pone _security.js (el mismo de la sesión)
const usarPool = (p) => { pool = p; };

/** Caché simple por clave con vencimiento; si la BD falla se usa lo último leído. */
function conCache(ttlMs, cargar) {
  const m = new Map();
  const fn = async (...args) => {
    const k = args.join('|');
    const hit = m.get(k);
    if (hit && Date.now() - hit.t < ttlMs) return hit.v;
    try { const v = await cargar(...args); if (m.size > 200) m.clear(); m.set(k, { t: Date.now(), v }); return v; }
    catch (e) { if (hit) return hit.v; throw e; }
  };
  fn.limpiar = () => m.clear();
  return fn;
}
const permisosBD = conCache(30 * 1000, async () => {
  try { return Object.fromEntries((await pool.query('SELECT clave, modulos FROM permisos')).rows.map(r => [r.clave, r.modulos || []])); }
  catch (e) { if (e.code === '42P01') return {}; throw e; }
});
/** Asesores (activos o no) del CAP con su sede: para tablas que no guardan la sede. */
const capBD = conCache(5 * 60 * 1000, async () =>
  (await pool.query('SELECT vendedor, sede, supervisor, gerente, estado FROM cap_asesores')).rows.map(r => ({
    nombre: normNombre(r.vendedor), sede: r.sede, activo: normNombre(r.estado) === 'ACTIVO',
    jefes: [r.supervisor, r.gerente].map(normNombre).filter(Boolean),
  })));
/** DNIs de la cartera asignada a esas sedes en el mes (cartera de piso guardada). */
const carteraBD = conCache(5 * 60 * 1000, async (claves, anio, mes) => {
  const sedes = claves.split(',');
  try {
    const { rows } = await pool.query(
      `SELECT dni FROM cartera_piso_cli WHERE anio = $1 AND mes = $2
         AND regexp_replace(lower(translate(COALESCE(sede,''),'ñÑáéíóúÁÉÍÓÚ','nnaeiouaeiou')),'[^a-z0-9]','','g') = ANY($3)`, [anio, mes, sedes]);
    return new Set(rows.map(r => normDni(r.dni)).filter(Boolean));
  } catch (e) { if (e.code === '42P01') return new Set(); throw e; }
});
/** DNIs que compraron ese mes en esas sedes. */
const compradoresBD = conCache(5 * 60 * 1000, async (claves, anio, mes) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT doc_identidad AS dni FROM ventas WHERE anio_cv = $1 AND mes_cv = $2
       AND regexp_replace(lower(translate(COALESCE(sede,''),'ñÑ','nn')),'[^a-z0-9]','','g') LIKE ANY($3)`,
    [anio, mes, claves.split(',').map(k => `%${k}%`)]);
  return new Set(rows.map(r => normDni(r.dni)).filter(Boolean));
});
const limpiarAlcance = () => { permisosBD.limpiar(); capBD.limpiar(); };

/** Módulos que de verdad tiene un usuario: los suyos o, si no tiene, los de su rol-perfil. */
async function modulosDe(u) {
  if (Array.isArray(u.modulos)) return u.modulos;
  const rol = String(u.rol || '').trim().toLowerCase();
  const s = normSede(u.sede);
  const perfil = s.startsWith('realzza') ? 'realzza' : (ZONAS[s] ? 'zona' : 'call');
  const bd = (await permisosBD())[`${rol}-${perfil}`];
  return Array.isArray(bd) ? bd : (DEFECTO[rol]?.[perfil] || M_POR_ROL[rol] || []);
}

// Realzza "pura" (no compartida con Call): define a la jefatura Realzza con sede "todas".
const SOLO_REALZZA = M_REALZZA.filter(m => !M_CALL.includes(m));
/** Jefatura de Realzza: la misma regla con la que el navegador le muestra el Cronograma y la
 *  Plantilla de Cierre (gerente/supervisor de una tienda Realzza, o general con módulos de Realzza). */
function esJefaturaRealzza(u, modulos) {
  const rol = String(u?.rol || '').trim().toLowerCase();
  if (rol !== 'gerente' && rol !== 'supervisor') return false;
  if (String(u?.canal || '').trim().toLowerCase() === 'realzza') return true;
  const sedes = (Array.isArray(u?.sedes) && u.sedes.length ? u.sedes : [u?.sede]).map(normSede);
  if (sedes.some(s => s.startsWith('realzza') || s === 'expansion')) return true;
  return sedes.includes('todas') && (modulos || []).some(m => SOLO_REALZZA.includes(m));
}

const tiendaDe = (label) => {
  const s = normSede(label);
  return s.includes('piura') ? 'REALZZA PIURA' : s.includes('lima') ? 'REALZZA LIMA' : 'REALZZA';
};

/** Contexto de alcance de la petición (null = sin límites: administrador o servicio interno). */
function alcanceDe(req) {
  const u = req.usuario;
  if (!u) return undefined;
  const rol = String(u.rol || '').trim().toLowerCase();
  if (u.servicio || rol === 'admin') return null;
  const claves = new Set();
  let global = false;
  for (const x of (Array.isArray(u.sedes) && u.sedes.length ? u.sedes : [u.sede])) {
    const k = normSede(x);
    if (!k) continue;
    if (k === 'todas' || k === 'call') global = true;
    else (ZONAS[k] || [k]).forEach(z => claves.add(z));
  }
  const nombres = new Set([u.vendedor, u.nombre].map(normNombre).filter(Boolean));
  if ([...nombres].some(n => n.includes('BERNAL BAZAN BRENDA'))) nombres.add('BERNAL BAZAN BRENDA NICOLL');
  const cc = (ASESORES_CC.find(([n]) => nombres.has(normNombre(n))) || [])[1] || '';
  if (cc) nombres.add(cc);
  const ctx = {
    rol, usuario: u.usuario, propio: rol === 'vendedor', nombres, cc,
    nombrePropio: String(u.vendedor || u.nombre || '').trim(),
    modulos: new Set(u.modulosEfectivos || []), global, claves: [...claves],
    asesoresSede: new Set(),
    jefaturaRz: esJefaturaRealzza(u, u.modulosEfectivos),
  };
  ctx.tiendas = [...claves].filter(k => k.startsWith('realzza')).map(tiendaDe);
  ctx.tiene = (lista) => lista.includes('*') || lista.some(m => ctx.modulos.has(m));
  // ¿La etiqueta de sede es de las suyas? `rz`: tabla solo de Realzza (sin Piura/Lima = Chiclayo).
  ctx.sedeOk = (label, rz = false) => {
    if (ctx.global) return true;
    const s = normSede(label);
    return ctx.claves.some(k => k.startsWith('realzza')
      ? (rz || s.includes('realzza')) && tiendaDe(s) === tiendaDe(k)
      : !!s && s.includes(k));
  };
  ctx.esMio = (v) => { const n = normNombre(v); return !!n && nombres.has(n); };
  return ctx;
}

/** Tiendas Realzza que el usuario tiene a cargo según el CAP (supervisor o gerente de asesores
 *  activos). "Henry Cedron" = "CEDRON SOTO HENRY ENRIQUE": cuentan todas las palabras de su nombre. */
async function tiendasACargo(ctx) {
  const mios = [...ctx.nombres].map(n => n.split(' ')).filter(p => p.length >= 2);
  const esJefe = (j) => { const t = new Set(j.split(' ')); return mios.some(p => p.every(x => t.has(x))); };
  return [...new Set((await capBD()).filter(a => a.activo && normSede(a.sede).startsWith('realzza') && a.jefes.some(esJefe))
    .map(a => normSede(a.sede)))];
}

/** Tiendas Realzza de una jefatura (fila de `usuarios`): la de su sede o, con sede "todas", las del CAP. */
async function tiendasDeJefatura(u) {
  if (!esJefaturaRealzza(u, await modulosDe(u))) return [];
  const ctx = alcanceDe({ usuario: u });
  const tiendas = ctx.tiendas.length || !ctx.global ? ctx.tiendas : (await tiendasACargo(ctx)).map(tiendaDe);
  return [...new Set(tiendas)];
}

const valores = (fila, cols) => (cols instanceof RegExp ? Object.keys(fila).filter(c => cols.test(c)) : [].concat(cols)).map(c => fila[c]);

/** ¿Puede ver la fila? `r` = regla de la ruta, `base` = DNIs de su cartera (si aplica). */
function filaPermitida(fila, r, ctx, base) {
  if (!fila || typeof fila !== 'object') return false;
  if (ctx.propio && !r.porSede) return !!r.asesor && valores(fila, r.asesor).some(ctx.esMio);
  if (ctx.global) return true;
  if (r.sede && valores(fila, r.sede).some(v => ctx.sedeOk(v, r.rz))) return true;
  if (r.sedeEnColumna && Object.keys(fila).some(c => r.sedeEnColumna.test(c) && String(fila[c] ?? '').trim() && ctx.sedeOk(c))) return true;
  if (r.cap && r.asesor && valores(fila, r.asesor).some(v => ctx.asesoresSede.has(normNombre(v)))) return true;
  return !!base && !!r.dni && base.has(normDni(valores(fila, r.dni).find(Boolean)));
}

// Lo único que un asesor recibe de las gestiones que OTRO hizo a un cliente suyo: hace falta
// para que Agendamientos diga si ya fue atendido/reagendado. Sin asesor, celular ni comentarios.
const CAMPOS_COMPARTIDOS = new Set(['Marca temporal', 'DNI CLIENTE', 'DNI CLIENTE REALZZA', 'RESULTADO DE GESTIÓN', 'MOTIVO INTERÉS',
  'ESTADO DE GESTIÓN', 'ESTADO DE GESTIÓN REALZZA',
  'marca', 'dni_cliente', 'resultado_gestion', 'motivo_interes', 'estado_gestion']);   // los mismos, con nombre de columna (/call-sedes)
const soloCompartido = (fila) => Object.fromEntries(Object.entries(fila).map(([k, v]) => [k, CAMPOS_COMPARTIDOS.has(k) ? v : '']));
const DNI_HOJA = ['DNI CLIENTE', 'DNI CLIENTE REALZZA', 'dni_cliente'];

/** `map` convierte la fila de la BD a la que se envía. Se convierte de una en una y solo se guarda
 *  lo permitido: estas tablas son grandes y materializarlas enteras agota la memoria. */
function filtrarFilas(filas, r, ctx, base, map = (f) => f) {
  const out = [];
  if (!ctx.propio || !r.compartir || !ctx.tiene(r.compartir)) {
    for (const x of filas) { const f = map(x); if (filaPermitida(f, r, ctx, base)) out.push(f); }
    return out;
  }
  const dniDe = (f) => normDni(valores(f, DNI_HOJA).find(Boolean));
  const misDnis = new Set();
  for (const x of filas) { const f = map(x); if (filaPermitida(f, r, ctx, base)) { const d = dniDe(f); if (d) misDnis.add(d); } }
  for (const x of filas) {
    const f = map(x);
    if (filaPermitida(f, r, ctx, base)) out.push(f);
    else if (misDnis.has(dniDe(f))) out.push(soloCompartido(f));
  }
  return out;
}

/** Reemplaza parámetros de la URL (Express 4: req.query es un objeto normal). */
const forzar = (req, cambios) => { req.query = { ...req.query, ...cambios }; };
const anioMes = (req) => {
  const m = String(req.query.desde || req.query.hasta || '').match(/^(\d{4})-(\d{2})/);
  const lima = new Date(Date.now() - 5 * 3600 * 1000);
  const anio = parseInt(req.query.anio, 10) || (m ? +m[1] : lima.getUTCFullYear());
  const mes = parseInt(req.query.mes, 10) || (m ? +m[2] : lima.getUTCMonth() + 1);
  return [anio, mes];
};

const denegar = (req, res, motivo) => {
  console.warn(`🚫 Sin alcance (${motivo}): ${req.usuario?.usuario || '?'} (${req.usuario?.rol || 'sin rol'}) ${req.method} ${req.baseUrl}${req.path}`);
  res.status(403).json({ success: false, message: 'No tienes permiso para ver esta información.' });
};

/**
 * Protege un servicio. Va después de crearRequireAuth y aplicarReglas, antes de las rutas.
 * Cada regla: { ruta, modulos, ... }
 *   metodo      GET por defecto (incluye HEAD); también POST/PUT/PATCH/DELETE.
 *   asesor      columna(s) con el nombre del asesor: el vendedor solo recibe las suyas.
 *   sede        columna(s) con la sede; `rz` si la tabla es solo de Realzza.
 *   cap         la jefatura también ve las filas de los asesores de su sede según el CAP.
 *   dni         con el módulo Avance de Cartera, también las de los DNIs de la cartera de su sede.
 *   porSede     al vendedor se le limita por sede y no por nombre (Logística).
 *   libre       no tiene filas que recortar (totales, catálogos o ya limitado en la consulta).
 *   soloGlobal  solo jefatura sin sede fija (o administrador).
 *   tienda      parámetro de tienda Realzza: se fuerza a la propia.
 *   identidad   parámetro con el asesor: si no es él mismo, se reemplaza por el de la sesión.
 *   forma       transforma la respuesta cuando no es una lista simple: (datos, ctx, filtrar) => datos.
 *   jefaturaRz  también pasa la jefatura Realzza aunque no tenga el módulo (Plantilla de Cierre).
 *   tiendaCap   jefatura con sede "todas" que en el CAP tiene tienda(s) Realzza a cargo: solo esas.
 *   todoCon     módulo que, asignado a una jefatura de tienda, le abre TODAS las filas de esa ruta
 *               (p. ej. 'gestion': jefatura de Realzza Chiclayo que además ve la gestión de Call).
 *   antes       paso previo: (req, ctx, base) — devolver false = 403.
 */
function aplicarAlcance(app, reglas) {
  const lista = reglas.flatMap(r => [].concat(r.ruta).map(ruta => ({
    ...r, re: new RegExp('^' + ruta.toLowerCase().replace(/:[a-z]+/g, '[^/]+') + '$'),
  })));
  app.use(async (req, res, next) => {
    const ctx = alcanceDe(req);
    if (ctx === undefined || ctx === null) return next();   // ruta pública, administrador o servicio
    const metodo = req.method === 'HEAD' ? 'GET' : req.method;
    if (metodo === 'OPTIONS') return next();
    const ruta = req.path.toLowerCase().replace(/\/+$/, '') || '/';
    const r = lista.find(x => (x.metodo || 'GET') === metodo && x.re.test(ruta));
    if (!r) return (metodo !== 'GET' && req.reglaOk) ? next() : denegar(req, res, 'ruta no habilitada');
    if (!ctx.tiene(r.modulos) && !(r.jefaturaRz && ctx.jefaturaRz)) return denegar(req, res, 'sin el módulo');
    try {
      if (r.tiendaCap && ctx.global && !ctx.propio) {
        const suyas = await tiendasACargo(ctx);
        if (suyas.length) { ctx.global = false; ctx.claves = suyas; ctx.tiendas = suyas.map(tiendaDe); }
      }
      if (r.todoCon && !ctx.propio && ctx.modulos.has(r.todoCon)) ctx.global = true;
      const limitado = !ctx.global && (!ctx.propio || r.porSede);
      if (r.soloGlobal && (limitado || ctx.propio)) return denegar(req, res, 'solo jefatura general');
      if (limitado && r.cap) ctx.asesoresSede = new Set((await capBD()).filter(a => ctx.sedeOk(a.sede)).map(a => a.nombre));
      let base = null;
      if (limitado && r.dni && ctx.modulos.has('avance-cartera') && ctx.claves.length) base = await carteraBD(ctx.claves.join(','), ...anioMes(req));
      // Pantalla de agendamientos (sin pedir un asesor): se traen todas y `compartir` decide qué ve.
      const pideCompartido = r.compartir && ctx.propio && !req.query[r.identidad] && ctx.tiene(r.compartir);
      if (r.identidad && !pideCompartido && !ctx.esMio(req.query[r.identidad])) {
        if (ctx.propio || r.siempreMio) forzar(req, { [r.identidad]: (r.usaCC && ctx.cc) || ctx.nombrePropio || '-' });
      }
      if (r.tienda && (limitado || (ctx.propio && !r.asesor))) {
        const suyas = ctx.tiendas.length ? ctx.tiendas : (ctx.global ? null : []);
        if (suyas) {
          if (!suyas.length) return res.json([]);
          const pedida = String(req.query[r.tienda] || '').trim().toUpperCase();
          if (!suyas.includes(pedida)) forzar(req, { [r.tienda]: suyas[0] });
        }
      }
      if (r.antes && (await r.antes(req, ctx)) === false) return denegar(req, res, 'fuera de su sede');
      if (r.libre || metodo !== 'GET') return next();

      const filtrar = (filas, extra) => filtrarFilas(filas || [], { ...r, ...(extra || {}) }, ctx, base);
      const filtrarCon = (filas, map) => filtrarFilas(filas, r, ctx, base, map);
      const sinLimite = ctx.global && (!ctx.propio || r.porSede);
      if (sinLimite && !r.forma) return next();
      // Las rutas grandes escriben por lotes sin pasar por res.json: usan este filtro.
      if (!sinLimite) res.locals.filtrar = filtrarCon;
      const json = res.json.bind(res);
      res.json = (datos) => {
        if (res.statusCode >= 400) return json(datos);
        if (r.forma) return json(r.forma(datos, ctx, filtrar));
        if (Array.isArray(datos)) return json(filtrar(datos));
        res.status(403);   // respuesta con una forma no prevista: no se entrega sin filtrar
        return json({ success: false, message: 'No tienes permiso para ver esta información.' });
      };
      next();
    } catch (e) {
      console.error('❌ Alcance:', e.message);
      res.status(503).json({ success: false, message: 'No se pudo validar tu acceso. Intenta de nuevo.' });
    }
  });
}

/** Registro hecho por un asesor: el nombre sale de su sesión, no de lo que mande el navegador. */
const registroPropio = (...campos) => (req, ctx) => {
  const b = req.body || (req.body = {});
  if (ctx.propio && req.usuario.vendedor) {
    for (const c of campos) if (!ctx.esMio(b[c])) b[c] = ctx.nombrePropio;
  }
  if ('registrado_por' in b && req.usuario.nombre) b.registrado_por = req.usuario.nombre;
};

/** Escritura sobre una o varias filas ya guardadas: deben ser de su sede (o suyas).
 *  `sql` recibe $1 = lista de ids (texto) y devuelve columnas `sede` y `asesor`. */
const filaPropia = (sql, { rz = false, cap = false, porSede = false, ids = (req) => [req.path.replace(/\/+$/, '').split('/').pop()] } = {}) => async (req, ctx) => {
  if (ctx.global && (!ctx.propio || porSede)) return true;
  const lista = ids(req).map(x => { try { return decodeURIComponent(String(x)); } catch { return ''; } });
  if (!lista.length) return true;   // sin ids: el endpoint responde su propio error
  const { rows } = await pool.query(sql, [lista.map(x => x.trim())]);
  if (cap && !ctx.propio) ctx.asesoresSede = new Set((await capBD()).filter(a => ctx.sedeOk(a.sede)).map(a => a.nombre));
  const regla = { sede: 'sede', asesor: 'asesor', rz, cap, porSede };
  // Un id que no existe tal cual (p. ej. '12abc', que parseInt leería como 12) también se rechaza.
  return rows.length >= new Set(lista).size && rows.every(f => filaPermitida(f, regla, ctx, null));
};

/** La sede/tienda que viene en el cuerpo debe ser de las suyas. */
const cuerpoDeSuSede = (campo, rz = false) => (req, ctx) => ctx.sedeOk(req.body?.[campo], rz);

/** El asesor que viene en el cuerpo debe ser de su sede según el CAP. */
const cuerpoDeSuEquipo = (campo, campoSede) => async (req, ctx) => {
  if (ctx.propio) return false;
  if (ctx.global) return true;
  const n = normNombre(req.body?.[campo]);
  return ctx.sedeOk(req.body?.[campoSede], true) && (await capBD()).some(a => a.nombre === n && ctx.sedeOk(a.sede));
};

module.exports = {
  cuerpoDeSuEquipo, tiendasDeJefatura, esJefaturaRealzza, usarPool, modulosDe, limpiarAlcance, alcanceDe, aplicarAlcance, registroPropio, filaPropia, cuerpoDeSuSede,
  carteraBD, compradoresBD, anioMes, normSede, normNombre, normDni, forzar,
};
