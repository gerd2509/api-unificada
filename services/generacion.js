// ─────────────────────────────────────────────────────────────────────────────
// generacion.js — Generación de Base (fin de mes + retanqueo quincenal). SOLO ADMIN.
// Cada "generación" es una corrida (fin de mes o quincena) con sus propios archivos:
//   · AFILIACIONES (export del sistema; entran APROBADO + bancarización BOK/NB)
//   · Consulta masiva (REPORTE_FINAL; entra toda)
// AFECTACIONES (tabla ventas) y PRIMERAS CUOTAS (tabla primeras_cuotas) se cargan aparte
// en Carga de Datos porque las usan otros módulos.
// El navegador lee el Excel y manda bloques {headers, rows}; aquí se guardan por generación.
// Montado en /generacion. Ninguna ruta tiene entrada en aplicarAlcance → solo el administrador.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
const express = require('express');
const compression = require('compression');
const { Pool } = require('pg');
const { aplicarSeguridad, leerCuerpo, crearRequireAuth } = require('./_security');
const { aplicarAlcance } = require('./_alcance');

const app = express();
app.use(compression());
aplicarSeguridad(app);
app.use(crearRequireAuth());
app.use(leerCuerpo('20mb'));
// Sin reglas para nadie más que el administrador: aplicarAlcance deniega toda ruta sin entrada.
aplicarAlcance(app, [
  { ruta: '/health', modulos: ['*'], libre: true },
]);

const pgPool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 })
  : null;
if (pgPool) pgPool.on('error', (err) => console.error('⚠️ pgPool (generacion) error en cliente idle:', err.message));

const sinBD = (res) => res.status(500).json({ success: false, message: 'Base de datos no configurada.' });

// ── Helpers ──────────────────────────────────────────────────────────────────
// Cabecera normalizada: mayúsculas, sin tildes ni símbolos ('BANCARIZACIÓN' → 'BANCARIZACION').
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[^A-Z0-9]/g, '');
const txt = (v) => { if (v === null || v === undefined) return null; const s = String(v).trim(); return s === '' ? null : s; };
const ent = (v) => { const n = parseInt(String(v ?? '').replace(/[^0-9-]/g, ''), 10); return Number.isFinite(n) ? n : null; };
// DNI como texto de 8 dígitos (Excel lo guarda como número y pierde el 0 de adelante).
function dni(v) {
  const d = String(v ?? '').trim().replace(/\.0+$/, '').replace(/\D/g, '');
  if (!d) return null;
  return d.length < 8 ? d.padStart(8, '0') : d;
}

let schemaListo = false;
async function ensureSchema() {
  if (!pgPool || schemaListo) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS generacion_base (
      id           BIGSERIAL PRIMARY KEY,
      tipo         TEXT NOT NULL CHECK (tipo IN ('FIN_MES', 'QUINCENA')),
      periodo      TEXT NOT NULL,          -- mes de la base que se entrega, 'YYYY-MM'
      fecha_corte  DATE NOT NULL,
      estado       TEXT NOT NULL DEFAULT 'BORRADOR',
      creado_por   TEXT,
      creado_en    TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS generacion_afiliaciones (
      id             BIGSERIAL PRIMARY KEY,
      generacion_id  BIGINT NOT NULL REFERENCES generacion_base(id) ON DELETE CASCADE,
      dni            TEXT,
      sede           TEXT,
      estado         TEXT,
      bancarizacion  TEXT,
      recurrencia    TEXT,
      tipo_cliente   TEXT,
      asesor_venta   TEXT,
      fecha_registro TEXT,
      departamento   TEXT,
      provincia      TEXT,
      distrito       TEXT,
      centro_poblado TEXT,
      direccion      TEXT,
      telefono       TEXT,
      vivienda       TEXT,
      vigencia       TEXT,
      canal          TEXT,
      motivo         TEXT,
      entra          BOOLEAN NOT NULL DEFAULT false,
      datos          JSONB
    );
    CREATE INDEX IF NOT EXISTS ix_gen_afil ON generacion_afiliaciones (generacion_id, dni);
    CREATE TABLE IF NOT EXISTS generacion_masiva (
      id             BIGSERIAL PRIMARY KEY,
      generacion_id  BIGINT NOT NULL REFERENCES generacion_base(id) ON DELETE CASCADE,
      dni            TEXT,
      telefono       TEXT,
      edad           INTEGER,
      bancarizacion  TEXT,
      respuesta      TEXT,
      nivel_riesgo   TEXT,
      vigencia       TEXT,
      cliente        TEXT,
      score          TEXT,
      datos          JSONB
    );
    CREATE INDEX IF NOT EXISTS ix_gen_masiva ON generacion_masiva (generacion_id, dni);
    CREATE TABLE IF NOT EXISTS generacion_archivos (
      id             BIGSERIAL PRIMARY KEY,
      generacion_id  BIGINT NOT NULL REFERENCES generacion_base(id) ON DELETE CASCADE,
      tipo           TEXT NOT NULL,       -- 'afiliaciones' | 'masiva'
      archivo        TEXT,
      filas          INTEGER,
      cargado_por    TEXT,
      creado_en      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  schemaListo = true;
}

// Regla confirmada (23-dic-2026): de AFILIACIONES solo entran las APROBADAS con
// bancarización OK (BOK) o NO BANCARIZADO (NB).
const BANCA_AFIL = ['BOK', 'NB'];
const entraAfiliacion = (estado, banca) =>
  String(estado || '').trim().toUpperCase() === 'APROBADO' && BANCA_AFIL.includes(String(banca || '').trim().toUpperCase());

// Arma un objeto {CABECERA_NORMALIZADA: valor} por fila; ignora columnas sin cabecera
// (en AFILIACIONES, A:B son metadatos del reporte).
function objetosDe(body) {
  const headers = Array.isArray(body && body.headers) ? body.headers : null;
  const rows = Array.isArray(body && body.rows) ? body.rows : null;
  if (!headers || !headers.length || !rows || rows.length > 6000) return null;
  const claves = headers.map(norm);
  const crudas = headers.map(h => String(h ?? '').trim());
  return rows.filter(Array.isArray).map(f => {
    const n = {}, datos = {};
    claves.forEach((k, i) => {
      if (!k) return;
      const v = f[i] ?? null;
      if (!(k in n) || (n[k] === null && v !== null)) n[k] = v;   // cabecera repetida: gana la que tiene dato
      if (v !== null && v !== '') datos[crudas[i]] = v;
    });
    return { n, datos };
  });
}

const MAPEO = {
  afiliaciones: {
    tabla: 'generacion_afiliaciones',
    cols: ['dni', 'sede', 'estado', 'bancarizacion', 'recurrencia', 'tipo_cliente', 'asesor_venta', 'fecha_registro',
      'departamento', 'provincia', 'distrito', 'centro_poblado', 'direccion', 'telefono', 'vivienda', 'vigencia',
      'canal', 'motivo', 'entra', 'datos'],
    fila: ({ n, datos }) => {
      const estado = txt(n.ESTADO), banca = txt(n.BANCARIZACION);
      return [dni(n.DNI), txt(n.SEDE), estado, banca, txt(n.RECURRENCIA), txt(n.TIPOCLIENTE), txt(n.ASESORDEVENTA),
        txt(n.FECHOREGISTRO ?? n.FECHAREGISTRO), txt(n.DEPARTAMENTO), txt(n.PROVINCIA), txt(n.DISTRITO),
        txt(n.CENTROPOBLADO), txt(n.DIRECCION), txt(n.TELEFONO), txt(n.VIVIENDA), txt(n.VIGENCIA), txt(n.CANAL),
        txt(n.MOTIVO), entraAfiliacion(estado, banca), JSON.stringify(datos)];
    },
  },
  masiva: {
    tabla: 'generacion_masiva',
    cols: ['dni', 'telefono', 'edad', 'bancarizacion', 'respuesta', 'nivel_riesgo', 'vigencia', 'cliente', 'score', 'datos'],
    fila: ({ n, datos }) => [dni(n.DNI), txt(n.TELEFONO), ent(n.EDAD), txt(n.BANCARIZACION), txt(n.RESPUESTA),
      txt(n.NIVELRIESGO), txt(n.VIGENCIA), txt(n.CLIENTE), txt(n.SCORE), JSON.stringify(datos)],
  },
};

async function generacionExiste(id) {
  const { rows } = await pgPool.query('SELECT id FROM generacion_base WHERE id = $1', [id]);
  return rows.length > 0;
}
const quien = (req) => req.usuario?.nombre || req.usuario?.usuario || null;

// ── Endpoints ────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true, service: 'generacion' }));

// Lista de generaciones con lo que ya tiene cada una.
app.get('/generaciones', async (_req, res) => {
  if (!pgPool) return sinBD(res);
  try {
    await ensureSchema();
    const { rows } = await pgPool.query(`
      SELECT g.id, g.tipo, g.periodo, to_char(g.fecha_corte, 'YYYY-MM-DD') AS fecha_corte, g.estado,
             g.creado_por, g.creado_en,
             (SELECT COUNT(*)::int FROM generacion_afiliaciones a WHERE a.generacion_id = g.id) AS afiliaciones,
             (SELECT COUNT(*)::int FROM generacion_afiliaciones a WHERE a.generacion_id = g.id AND a.entra) AS afiliaciones_entran,
             (SELECT COUNT(*)::int FROM generacion_masiva m WHERE m.generacion_id = g.id) AS masiva
      FROM generacion_base g ORDER BY g.id DESC LIMIT 50`);
    res.json(rows);
  } catch (e) { console.error('❌ GET /generaciones:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

app.post('/generaciones', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const b = req.body || {};
  const tipo = String(b.tipo || '').toUpperCase();
  const periodo = String(b.periodo || '');
  const fecha = String(b.fecha_corte || '');
  if (!['FIN_MES', 'QUINCENA'].includes(tipo)) return res.status(400).json({ success: false, message: 'Tipo inválido.' });
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodo)) return res.status(400).json({ success: false, message: 'Periodo inválido (AAAA-MM).' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ success: false, message: 'Fecha de corte inválida.' });
  try {
    await ensureSchema();
    const { rows } = await pgPool.query(
      `INSERT INTO generacion_base (tipo, periodo, fecha_corte, creado_por) VALUES ($1,$2,$3,$4) RETURNING id`,
      [tipo, periodo, fecha, quien(req)]);
    res.json({ success: true, id: rows[0].id });
  } catch (e) { console.error('❌ POST /generaciones:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Borra una generación en borrador (y sus archivos, por ON DELETE CASCADE).
app.delete('/generaciones/:id', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const { rowCount } = await pgPool.query(`DELETE FROM generacion_base WHERE id = $1 AND estado = 'BORRADOR'`, [id]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'No existe o ya no está en borrador.' });
    res.json({ success: true });
  } catch (e) { console.error('❌ DELETE /generaciones/:id:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Carga por bloques de un archivo de la generación. El 1er bloque (inicio=true) borra lo
// que hubiera de ese archivo: volver a subirlo REEMPLAZA, no suma.
app.post('/generaciones/:id/archivo/:tipo/lote', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id), cfg = MAPEO[req.params.tipo];
  if (!cfg) return res.status(400).json({ success: false, message: 'Archivo desconocido.' });
  const objs = objetosDe(req.body);
  if (!objs) return res.status(400).json({ success: false, message: 'Bloque inválido.' });
  if (!objs.length || !('DNI' in objs[0].n)) return res.status(400).json({ success: false, message: 'El archivo no tiene la columna DNI.' });
  try {
    await ensureSchema();
    if (!(await generacionExiste(id))) return res.status(404).json({ success: false, message: 'La generación no existe.' });
    const filas = objs.map(cfg.fila).filter(f => f[0]);   // sin DNI no sirve
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      if (req.body.inicio) await client.query(`DELETE FROM ${cfg.tabla} WHERE generacion_id = $1`, [id]);
      const cols = ['generacion_id', ...cfg.cols];
      const CH = Math.floor(60000 / cols.length);
      for (let i = 0; i < filas.length; i += CH) {
        const params = [], tuples = filas.slice(i, i + CH).map((f, k) => {
          params.push(id, ...f);
          return '(' + cols.map((_, j) => `$${k * cols.length + j + 1}`).join(',') + ')';
        });
        await client.query(`INSERT INTO ${cfg.tabla} (${cols.join(',')}) VALUES ${tuples.join(',')}`, params);
      }
      await client.query('UPDATE generacion_base SET actualizado_en = now() WHERE id = $1', [id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, filas: filas.length, sin_dni: objs.length - filas.length });
  } catch (e) { console.error('❌ POST /generaciones/:id/archivo/:tipo/lote:', e); res.status(500).json({ success: false, message: 'No se pudo guardar el bloque.' }); }
});

app.post('/generaciones/:id/archivo/:tipo/fin', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id), tipo = req.params.tipo;
  if (!MAPEO[tipo]) return res.status(400).json({ success: false, message: 'Archivo desconocido.' });
  try {
    await ensureSchema();
    await pgPool.query(
      `INSERT INTO generacion_archivos (generacion_id, tipo, archivo, filas, cargado_por) VALUES ($1,$2,$3,$4,$5)`,
      [id, tipo, txt(req.body?.archivo), ent(req.body?.filas) || 0, quien(req)]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /generaciones/:id/archivo/:tipo/fin:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Resumen de lo cargado en una generación (para revisar antes de calcular).
app.get('/generaciones/:id/resumen', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const [afil, afilEstado, masiva, masivaBanca, archivos] = await Promise.all([
      pgPool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE entra)::int entran,
                           COUNT(DISTINCT dni) FILTER (WHERE entra)::int dnis_entran
                    FROM generacion_afiliaciones WHERE generacion_id = $1`, [id]),
      pgPool.query(`SELECT COALESCE(estado,'(vacío)') estado, COALESCE(bancarizacion,'(vacío)') bancarizacion,
                           COUNT(*)::int n, bool_or(entra) entra
                    FROM generacion_afiliaciones WHERE generacion_id = $1 GROUP BY 1,2 ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT COUNT(*)::int total, COUNT(DISTINCT dni)::int dnis,
                           COUNT(*) FILTER (WHERE telefono IS NOT NULL)::int con_telefono
                    FROM generacion_masiva WHERE generacion_id = $1`, [id]),
      pgPool.query(`SELECT COALESCE(bancarizacion,'(vacío)') bancarizacion, COUNT(*)::int n
                    FROM generacion_masiva WHERE generacion_id = $1 GROUP BY 1 ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT DISTINCT ON (tipo) tipo, archivo, filas, cargado_por, creado_en
                    FROM generacion_archivos WHERE generacion_id = $1 ORDER BY tipo, id DESC`, [id]),
    ]);
    res.json({
      success: true,
      afiliaciones: { ...afil.rows[0], por_estado: afilEstado.rows },
      masiva: { ...masiva.rows[0], por_bancarizacion: masivaBanca.rows },
      archivos: archivos.rows,
    });
  } catch (e) { console.error('❌ GET /generaciones/:id/resumen:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

module.exports = app;
module.exports._test = { norm, dni, entraAfiliacion, objetosDe, MAPEO };
