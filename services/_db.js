'use strict';
// Conexión ÚNICA a PostgreSQL (Supabase) para todo api-unificada.
//
// Antes cada sub-servicio creaba su propio Pool (4 de 10 + 3 + 2 = hasta 45 conexiones),
// pero el pooler de Supabase en modo sesión admite solo `pool_size` (15) a la vez: en
// ráfagas fallaba con EMAXCONNSESSION ("max clients reached", p. ej. 22-dic-2026 al
// registrar derivaciones). Ahora hay UN pool con tope (PG_POOL_MAX, 10 por defecto):
// lo que exceda espera su turno en cola en vez de fallar, y si aun así Supabase responde
// "saturado" (otro cliente usando conexiones) se reintenta unas veces antes de rendirse.
const { Pool } = require('pg');

const MAX = Math.max(1, Number(process.env.PG_POOL_MAX) || 10);
const REINTENTOS = 5;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/** ¿El error es de conexiones agotadas? (la consulta nunca llegó a ejecutarse: reintentar es seguro). */
function esSaturacion(e) {
  if (!e) return false;
  if (e.code === 'EMAXCONNSESSION' || e.code === '53300') return true;
  return /max clients reached|too many clients|remaining connection slots/i.test(String(e.message || ''));
}

async function conReintento(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (!esSaturacion(e) || i >= REINTENTOS - 1) throw e;
      console.warn(`⚠️ BD saturada, reintento ${i + 1}/${REINTENTOS - 1}: ${e.message}`);
      await espera(400 * (i + 1));
    }
  }
}

const pool = process.env.DATABASE_URL
  ? new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: MAX,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 60000,   // espera en cola como máximo 60 s (Cloudflare corta a ~100 s)
  })
  : null;

if (pool) {
  // Sin este listener, un cliente IDLE al que Supabase le corta la conexión dispara un
  // 'error' no manejado que tumba todo el proceso.
  pool.on('error', (err) => console.error('⚠️ pgPool error en cliente idle:', err.message));
  const query = pool.query.bind(pool);
  const connect = pool.connect.bind(pool);
  // Solo la forma con promesa (la que usa todo el código); con callback se deja tal cual.
  pool.query = (...a) => (typeof a[a.length - 1] === 'function' ? query(...a) : conReintento(() => query(...a)));
  pool.connect = (...a) => (a.length ? connect(...a) : conReintento(() => connect()));
}

module.exports = { pool, esSaturacion, conReintento, PG_POOL_MAX: MAX };
