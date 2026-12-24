// Pool único (_db.js): ante "max clients reached" reintenta y no falla; otros errores no se reintentan.
const R = require('path').join(__dirname, '..') + '/'; const M = require('module');
process.env.DATABASE_URL = 'postgres://falsa';
let fallasPendientes = 0, llamadas = 0, opciones = null;
class Pool {
  constructor(o) { opciones = o; }
  on() {}
  async connect() { return { query: async () => ({ rows: [] }), release() {} }; }
  async query(q) {
    llamadas++;
    if (fallasPendientes > 0) { fallasPendientes--; const e = new Error('(EMAXCONNSESSION) max clients reached in session mode'); e.code = 'EMAXCONNSESSION'; throw e; }
    if (/rompe/.test(q)) throw new Error('syntax error');
    return { rows: [{ ok: 1 }] };
  }
}
const L = M._load; M._load = function (n, ...a) { if (n === 'pg') return { Pool, Client: Pool }; return L.call(this, n, ...a); };
const rq = M.createRequire(R + 'server.js');
console.warn = () => {};
(async () => {
  let mal = 0; const ok = (n, c, x = '') => { if (!c) mal++; console.log(c ? 'OK  ' : 'MAL ', n, x); };
  const db = rq('./services/_db');
  ok('tope del pool = 10 por defecto', opciones.max === 10, opciones.max);
  ok('mismo pool para todos', rq('./services/_db').pool === db.pool);
  fallasPendientes = 2; llamadas = 0;
  const r = await db.pool.query('SELECT 1');
  ok('saturado 2 veces -> reintenta y responde', r.rows[0].ok === 1 && llamadas === 3, llamadas);
  fallasPendientes = 0; llamadas = 0;
  let err = null; try { await db.pool.query('rompe'); } catch (e) { err = e; }
  ok('otro error no se reintenta', err && llamadas === 1, llamadas);
  fallasPendientes = 99; llamadas = 0; err = null;
  try { await db.pool.query('SELECT 1'); } catch (e) { err = e; }
  ok('si sigue saturado se rinde tras 5 intentos', err && llamadas === 5, llamadas);
  ok('reconoce saturación', db.esSaturacion({ message: 'max clients reached' }) && !db.esSaturacion(new Error('x')));
  console.log(mal ? `${mal} MAL` : 'TODO OK');
})();
