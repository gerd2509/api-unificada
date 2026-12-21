// Cierre de registros a las 21:00 (Lima) para tiendas Realzza, con una BD falsa (nada sale a la red).
const R = require('path').join(__dirname, '..') + '/'; const M = require('module');
process.env.JWT_SECRET = 'prueba'; process.env.DATABASE_URL = 'postgres://falsa'; process.env.PUSH_SCHEDULER = 'off';
process.env.SUPABASE_URL = 'https://falsa.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'x';
let U = {};
class Pool { on() {} async connect() { return { query: this.query.bind(this), release() {} }; }
  async query(q) {
    q = q.text || q;
    if (/FROM usuarios WHERE lower\(usuario\)/.test(q)) return { rows: [{ id: 1, activo: true, debe_cambiar_password: false, password_cambiada_en: null, modulos: null, ...U }] };
    return { rows: [], rowCount: 0 };
  } }
const L = M._load; M._load = function (n, ...a) { if (n === 'pg') return { Pool, Client: Pool }; if (n === 'dotenv') return { config() {} }; return L.call(this, n, ...a); };

// Reloj falso: `new Date()` sin argumentos devuelve la hora que fije la prueba (hora de Lima = UTC-5).
const RealDate = Date; let ahora = null;
global.Date = class extends RealDate { constructor(...a) { if (a.length === 0 && ahora) super(ahora); else super(...a); } static now() { return ahora ? ahora.getTime() : RealDate.now(); } };
const horaLimaUTC = (h, m = 0) => new RealDate(RealDate.UTC(2026, 11, 20, h + 5, m));

const rq = M.createRequire(R + 'server.js'); const sec = rq('./services/_security');
const app = rq('express')(); for (const s of ['sheets', 'gestion']) app.use('/' + s, rq('./services/' + s));
const s = app.listen(0, async () => {
  const b = 'http://localhost:' + s.address().port; let mal = 0; let n = 0;
  const ok = (t, c, x = '') => { if (!c) mal++; console.log(c ? 'OK ' : 'MAL', t, c ? '' : x); };
  const post = async (ruta, usuario) => {
    U = usuario; sec.invalidarSesiones(); n++;
    const tok = sec.firmarToken({ usuario: 'u' + n, rol: usuario.rol });
    const r = await fetch(b + ruta, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    return { s: r.status, fuera: !!j.fueraDeHorario };
  };
  const vendPiura = { usuario: 'v', rol: 'vendedor', sede: 'realzzapiura', sedes: ['realzzapiura'], canal: 'realzza' };
  const supLima = { usuario: 's', rol: 'supervisor', sede: 'realzzalima', sedes: ['realzzalima'] };

  ahora = horaLimaUTC(20, 59);
  let r = await post('/gestion/gestion-kommo', vendPiura); ok('20:59 el vendedor Realzza aún registra', !r.fuera, JSON.stringify(r));

  ahora = horaLimaUTC(21, 0);
  r = await post('/gestion/gestion-kommo', vendPiura); ok('21:00 KOMMO bloqueado', r.s === 403 && r.fuera, JSON.stringify(r));
  r = await post('/sheets/gestion-realzza', vendPiura); ok('21:00 gestión Realzza bloqueada', r.s === 403 && r.fuera, JSON.stringify(r));
  r = await post('/gestion/gestion', vendPiura); ok('21:00 gestión (vendedor de tienda) bloqueada', r.s === 403 && r.fuera, JSON.stringify(r));
  r = await post('/gestion/cierre-diario', supLima); ok('21:00 plantilla de cierre bloqueada', r.s === 403 && r.fuera, JSON.stringify(r));
  r = await post('/gestion/cronograma/marcas', supLima); ok('21:00 marcas del cronograma bloqueadas', r.s === 403 && r.fuera, JSON.stringify(r));
  r = await post('/gestion/control-supervisor', supLima); ok('21:00 registro del supervisor bloqueado', r.s === 403 && r.fuera, JSON.stringify(r));
  r = await post('/sheets/gestion-realzza/match', vendPiura); ok('21:00 la consulta match NO se bloquea', !r.fuera, JSON.stringify(r));

  ahora = horaLimaUTC(23, 59);
  r = await post('/gestion/gestion-kommo', { usuario: 'a', rol: 'admin', sede: 'todas' }); ok('23:59 el administrador sí registra', !r.fuera, JSON.stringify(r));
  r = await post('/gestion/gestion-kommo', { usuario: 'g', rol: 'gerente', sede: 'todas' }); ok('23:59 usuario de todas las sedes no se bloquea', !r.fuera, JSON.stringify(r));
  r = await post('/gestion/gestion', { usuario: 'f', rol: 'vendedor', sede: 'ferrenafe', sedes: ['ferrenafe'] }); ok('23:59 vendedor de piso (Ferreñafe) no se bloquea', !r.fuera, JSON.stringify(r));

  ahora = horaLimaUTC(0, 0);
  r = await post('/gestion/gestion-kommo', vendPiura); ok('00:00 del día siguiente vuelve a registrar', !r.fuera, JSON.stringify(r));

  console.log(mal ? `${mal} MAL` : 'TODO OK'); s.close(); process.exit(mal ? 1 : 0);
});
