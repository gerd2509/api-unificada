// ─────────────────────────────────────────────────────────────────────────────
// generacion.js — Generación de Base (fin de mes + retanqueo quincenal). SOLO ADMIN.
// Cada "generación" es una corrida (fin de mes o quincena) con sus propios archivos:
//   · AFILIACIONES (export del sistema; entran APROBADO + bancarización BOK/BJR/NB/BSD)
//   · Consulta masiva (REPORTE_FINAL; entra toda)
// AFECTACIONES (tabla ventas) y PRIMERAS CUOTAS (tabla primeras_cuotas) se cargan aparte
// en Carga de Datos porque las usan otros módulos.
// El navegador lee el Excel y manda bloques {headers, rows}; aquí se guardan por generación.
// Montado en /generacion. Ninguna ruta tiene entrada en aplicarAlcance → solo el administrador.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
const express = require('express');
const compression = require('compression');
const { aplicarSeguridad, leerCuerpo, crearRequireAuth } = require('./_security');
const { aplicarAlcance } = require('./_alcance');
const { sqlCandidatos, COLS_CANDIDATO, CONDICIONES, SQL_RETANQUEO } = require('./_generacion_candidatos');
const { sqlArmado, COLS_FINAL, filaProveedor } = require('./_generacion_base');
const { asignar, clave, destinoPorDefecto, NO_ASIGNAR } = require('./_generacion_asignacion');

const app = express();
app.use(compression());
aplicarSeguridad(app);
app.use(crearRequireAuth());
app.use(leerCuerpo('20mb'));
// Sin reglas para nadie más que el administrador: aplicarAlcance deniega toda ruta sin entrada.
aplicarAlcance(app, [
  { ruta: '/health', modulos: ['*'], libre: true },
]);

const pgPool = require('./_db').pool;   // pool único compartido (ver _db.js)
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
    -- Paso 2 (candidatos): tablas fijas que antes vivían en la hoja FL del Excel.
    CREATE TABLE IF NOT EXISTS generacion_locales (
      local       TEXT PRIMARY KEY,
      sede        TEXT,
      filtro_bds  BOOLEAN NOT NULL DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS generacion_microzonas (
      microzona   TEXT PRIMARY KEY,
      zona        TEXT,
      atendida    BOOLEAN NOT NULL DEFAULT false,
      dormidos    BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE IF NOT EXISTS generacion_candidatos (
      generacion_id     BIGINT NOT NULL REFERENCES generacion_base(id) ON DELETE CASCADE,
      dni               TEXT NOT NULL,
      cuotas_adeuda     INTEGER,
      cuotas_pagadas    INTEGER,
      ultima_fecha_pago DATE,
      dias              INTEGER,
      atraso_max        INTEGER,
      ult_estado        TEXT,
      vivienda          TEXT,
      microzona         TEXT,
      tipo_cliente      TEXT,
      vcto_prox         DATE,
      atraso_ult_cv     INTEGER,
      rango             SMALLINT,
      vigencia          TEXT,
      c_adeuda BOOLEAN, c_dias BOOLEAN, c_atraso BOOLEAN, c_estado BOOLEAN, c_vivienda BOOLEAN,
      c_atencion BOOLEAN, c_pagadas BOOLEAN, c_tipo BOOLEAN, c_vcto BOOLEAN, c_rango BOOLEAN,
      dormido           BOOLEAN,
      retanqueo         BOOLEAN NOT NULL DEFAULT false,
      entra             BOOLEAN NOT NULL DEFAULT false,
      motivo            TEXT,
      PRIMARY KEY (generacion_id, dni)
    );
    ALTER TABLE generacion_base ADD COLUMN IF NOT EXISTS candidatos_en TIMESTAMPTZ;
    ALTER TABLE generacion_candidatos ADD COLUMN IF NOT EXISTS en_base BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE generacion_candidatos ADD COLUMN IF NOT EXISTS en_gestion BOOLEAN NOT NULL DEFAULT false;
    -- Paso 3: Proveedor Externo (tabla fija, hoja PROVEDOR de la plantilla DniSeleccionador).
    CREATE TABLE IF NOT EXISTS generacion_proveedor (
      dni            TEXT PRIMARY KEY,
      cel1           TEXT,
      cel2           TEXT,
      cel3           TEXT,
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS generacion_proveedor_cargas (
      id          BIGSERIAL PRIMARY KEY,
      archivo     TEXT,
      filas       INTEGER,
      modo        TEXT,
      cargado_por TEXT,
      creado_en   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Paso 3: la base armada (una fila por DNI, con los datos que pegaba el DniSeleccionador).
    CREATE TABLE IF NOT EXISTS generacion_final (
      generacion_id  BIGINT NOT NULL REFERENCES generacion_base(id) ON DELETE CASCADE,
      dni TEXT NOT NULL, origen TEXT, tipo_base TEXT, tipo_cliente TEXT, recurrencia TEXT, vigencia TEXT,
      nombre TEXT, sede TEXT, zona TEXT, microzona TEXT, departamento TEXT, provincia TEXT, distrito TEXT,
      centro_poblado TEXT, tipo_via TEXT, nombre_via TEXT, numero_via TEXT, tipo_zona TEXT, referencia TEXT,
      telefono TEXT, movil TEXT, nextel TEXT, fax TEXT, email TEXT, aval1 TEXT, relacion_aval1 TEXT,
      referidos TEXT, condicion_domicilio TEXT, cme6 TEXT, cme12 TEXT, vendedor TEXT, monto_cuota NUMERIC(14,2),
      cuotas_adeuda INTEGER, cuotas_pagadas INTEGER, ultima_fecha_pago DATE, dias INTEGER, rango SMALLINT,
      proveedor1 TEXT, proveedor2 TEXT, proveedor3 TEXT, cel_actual TEXT, numeros TEXT,
      bancarizado TEXT, deuda_sbs TEXT, recurrencia_banca TEXT, edad INTEGER,
      detalle_gestion TEXT, producto_interes TEXT, fecha_gestion DATE,
      compra_reciente BOOLEAN NOT NULL DEFAULT false,
      entra BOOLEAN NOT NULL DEFAULT false, motivo TEXT,
      PRIMARY KEY (generacion_id, dni)
    );
    ALTER TABLE generacion_base ADD COLUMN IF NOT EXISTS base_en TIMESTAMPTZ;
    -- Paso 4: asignación (canal y vendedor) + destino fijo de cada zona (sedes que cierran).
    ALTER TABLE generacion_final ADD COLUMN IF NOT EXISTS sede_asignada TEXT;
    ALTER TABLE generacion_final ADD COLUMN IF NOT EXISTS canal TEXT;
    ALTER TABLE generacion_final ADD COLUMN IF NOT EXISTS asignacion_piso TEXT;
    ALTER TABLE generacion_final ADD COLUMN IF NOT EXISTS asignacion_final TEXT;
    ALTER TABLE generacion_base ADD COLUMN IF NOT EXISTS asignado_en TIMESTAMPTZ;
    ALTER TABLE generacion_base ADD COLUMN IF NOT EXISTS asignacion_cfg JSONB;
    CREATE TABLE IF NOT EXISTS generacion_zona_destino (
      zona           TEXT PRIMARY KEY,
      destino        TEXT NOT NULL,      -- sede del CAP, 'REALZZA CHICLAYO' o 'NO ASIGNAR'
      actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await sembrarFijas();
  schemaListo = true;
}

// Primera vez: llena locales y microzonas con lo que tenía el Excel (hoja FL del
// GeneradorBBDD 30.11.2026 y del FILTRADOR AFECTA). Luego se editan desde el módulo.
async function sembrarFijas() {
  const seed = require('./generacion-seed');
  const { rows } = await pgPool.query(
    `SELECT (SELECT COUNT(*) FROM generacion_locales)::int l, (SELECT COUNT(*) FROM generacion_microzonas)::int m`);
  const c = rows[0] || {};
  if (!c.l && seed.locales.length) {
    await pgPool.query(
      `INSERT INTO generacion_locales (local, sede, filtro_bds)
       SELECT x->>'local', x->>'sede', (x->>'filtro_bds')::boolean FROM jsonb_array_elements($1::jsonb) x
       ON CONFLICT (local) DO NOTHING`, [JSON.stringify(seed.locales)]);
  }
  if (!c.m && seed.microzonas.length) {
    await pgPool.query(
      `INSERT INTO generacion_microzonas (microzona, zona, atendida, dormidos)
       SELECT x->>'microzona', x->>'zona', (x->>'atendida')::boolean, (x->>'dormidos')::boolean
       FROM jsonb_array_elements($1::jsonb) x ON CONFLICT (microzona) DO NOTHING`, [JSON.stringify(seed.microzonas)]);
  }
  // Zona (sede) de cada microzona para la columna «Zonas» de la base: solo se llena donde falta.
  if (seed.zonas && Object.keys(seed.zonas).length) {
    await pgPool.query(
      `UPDATE generacion_microzonas m SET zona = x.zona FROM jsonb_each_text($1::jsonb) x(microzona, zona)
       WHERE m.microzona = x.microzona AND (m.zona IS NULL OR m.zona = '')`, [JSON.stringify(seed.zonas)]);
  }
}

// Regla (corregida 27-dic-2026): de AFILIACIONES entran las APROBADAS con bancarización
// BOK, BJR, NB o BSD (quedan fuera BPE, BOB, BDD y lo que no esté aprobado).
// 2-ene-2027: tampoco entran las de vivienda ALQUILADA.
const BANCA_AFIL = ['BOK', 'BJR', 'NB', 'BSD'];
const esAlquilada = (v) => String(v || '').trim().toUpperCase().startsWith('ALQUILAD');
const entraAfiliacion = (estado, banca, vivienda) =>
  String(estado || '').trim().toUpperCase() === 'APROBADO' && BANCA_AFIL.includes(String(banca || '').trim().toUpperCase())
  && !esAlquilada(vivienda);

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
        txt(n.MOTIVO), entraAfiliacion(estado, banca, n.VIVIENDA), JSON.stringify(datos)];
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
             (SELECT COUNT(*)::int FROM generacion_masiva m WHERE m.generacion_id = g.id) AS masiva,
             (SELECT COUNT(*)::int FROM generacion_candidatos c WHERE c.generacion_id = g.id AND c.entra) AS candidatos,
             g.candidatos_en,
             (SELECT COUNT(*)::int FROM generacion_final f WHERE f.generacion_id = g.id AND f.entra) AS base,
             g.base_en, g.asignado_en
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

// ── Paso 2: candidatos ───────────────────────────────────────────────────────
// Calcula (en Postgres) el Filtrador con la fecha de corte de la generación y lo guarda.
// Retanqueo = pasa las 10 condiciones; FIN_MES suma además los dormidos.
// «Base actual» del mes de la fecha de corte (= hoja BASE ACTUAL del libro «OBTENER NUEVOS»):
//   · en_gestion: DNI gestionado por el CONTACT CENTER (gestion_call) en el mes en curso, hasta el corte.
//   · en_base: DNI de la base asignada de ese mes = cartera de piso guardada (Tendencia de Cartera)
//     + lo que entró en la generación de FIN DE MES de ese mes.
// En la QUINCENA solo entran los NUEVOS (ni en base ni gestionados); en FIN DE MES es informativo.
const SQL_CRUCE_BASE = `
  WITH ges AS (
    SELECT DISTINCT btrim(dni_cliente) AS dni FROM gestion_call
    WHERE marca_temporal >= date_trunc('month', $2::date) AND marca_temporal < $2::date + 1
  ), bas AS (
    SELECT btrim(dni) AS dni FROM cartera_piso_cli
    WHERE anio = EXTRACT(YEAR FROM $2::date)::int AND mes = EXTRACT(MONTH FROM $2::date)::int
    UNION
    SELECT x.dni FROM generacion_candidatos x JOIN generacion_base b ON b.id = x.generacion_id
    WHERE b.tipo = 'FIN_MES' AND b.periodo = to_char($2::date, 'YYYY-MM') AND b.id <> $1 AND x.entra
  )
  UPDATE generacion_candidatos c
  SET en_gestion = c.dni IN (SELECT dni FROM ges), en_base = c.dni IN (SELECT dni FROM bas)
  WHERE c.generacion_id = $1`;
const SQL_QUITAR_NO_NUEVOS = `
  UPDATE generacion_candidatos SET entra = false,
    motivo = CASE WHEN en_base THEN 'Ya está en la base del mes' ELSE 'Ya gestionado por el contact este mes' END
  WHERE generacion_id = $1 AND entra AND (en_base OR en_gestion)`;

const MOTIVO_SQL = 'CASE ' + CONDICIONES.map(([c, t]) => `WHEN NOT ${c} THEN '${t}'`).join(' ') + ' END';

app.post('/generaciones/:id/candidatos', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const g = await pgPool.query(`SELECT tipo, to_char(fecha_corte,'YYYY-MM-DD') corte FROM generacion_base WHERE id = $1`, [id]);
    if (!g.rows.length) return res.status(404).json({ success: false, message: 'La generación no existe.' });
    const { tipo, corte } = g.rows[0];
    const entra = tipo === 'FIN_MES' ? `(${SQL_RETANQUEO} OR dormido)` : SQL_RETANQUEO;
    const client = await pgPool.connect();
    let n = 0;
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = '90s'`);
      await client.query('DELETE FROM generacion_candidatos WHERE generacion_id = $1', [id]);
      // Las afiliaciones ya subidas se vuelven a evaluar con la regla vigente (no hay que resubirlas).
      await client.query(`UPDATE generacion_afiliaciones
        SET entra = (upper(btrim(COALESCE(estado,''))) = 'APROBADO' AND upper(btrim(COALESCE(bancarizacion,''))) = ANY($2::text[])
                     AND upper(btrim(COALESCE(vivienda,''))) NOT LIKE 'ALQUILAD%')
        WHERE generacion_id = $1`, [id, BANCA_AFIL]);
      // Cambian los candidatos → la base armada (paso 3) queda vieja: se vuelve a armar.
      await client.query('DELETE FROM generacion_final WHERE generacion_id = $1', [id]);
      await client.query('UPDATE generacion_base SET base_en = NULL, asignado_en = NULL WHERE id = $1', [id]);
      const r = await client.query(`
        INSERT INTO generacion_candidatos (generacion_id, ${COLS_CANDIDATO.join(', ')}, retanqueo, entra, motivo)
        SELECT $2::bigint, x.*, ${SQL_RETANQUEO}, ${entra},
               CASE WHEN ${entra} THEN NULL ELSE ${MOTIVO_SQL} END
        FROM (${sqlCandidatos()}) x(${COLS_CANDIDATO.join(', ')})`, [corte, id]);
      n = r.rowCount;
      await client.query(SQL_CRUCE_BASE, [id, corte]);
      if (tipo === 'QUINCENA') await client.query(SQL_QUITAR_NO_NUEVOS, [id]);
      await client.query('UPDATE generacion_base SET candidatos_en = now(), actualizado_en = now() WHERE id = $1', [id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, universo: n });
  } catch (e) {
    console.error('❌ POST /generaciones/:id/candidatos:', e);
    res.status(500).json({ success: false, message: 'No se pudo calcular los candidatos.' });
  }
});

app.get('/generaciones/:id/candidatos/resumen', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const [tot, mot, vig, gen, fuente] = await Promise.all([
      pgPool.query(`SELECT COUNT(*)::int universo, COUNT(*) FILTER (WHERE entra)::int entran,
                           COUNT(*) FILTER (WHERE retanqueo)::int retanqueo,
                           COUNT(*) FILTER (WHERE dormido)::int dormidos,
                           COUNT(*) FILTER (WHERE dormido AND NOT retanqueo)::int dormidos_extra,
                           COUNT(*) FILTER (WHERE retanqueo AND en_base)::int ret_en_base,
                           COUNT(*) FILTER (WHERE retanqueo AND en_gestion AND NOT en_base)::int ret_en_gestion,
                           COUNT(*) FILTER (WHERE retanqueo AND NOT en_base AND NOT en_gestion)::int ret_nuevos
                    FROM generacion_candidatos WHERE generacion_id = $1`, [id]),
      pgPool.query(`SELECT motivo, COUNT(*)::int n FROM generacion_candidatos
                    WHERE generacion_id = $1 AND NOT entra GROUP BY motivo ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT vigencia, COUNT(*)::int n FROM generacion_candidatos
                    WHERE generacion_id = $1 AND entra GROUP BY vigencia ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT candidatos_en FROM generacion_base WHERE id = $1`, [id]),
      // De dónde sale la «base actual» del mes (para que se vea si falta algo).
      pgPool.query(`
        SELECT to_char(g.fecha_corte, 'YYYY-MM') mes,
               (SELECT filas FROM cartera_piso_mes m WHERE m.anio = EXTRACT(YEAR FROM g.fecha_corte)::int
                  AND m.mes = EXTRACT(MONTH FROM g.fecha_corte)::int) cartera_piso,
               (SELECT COUNT(*)::int FROM generacion_candidatos x JOIN generacion_base b ON b.id = x.generacion_id
                  WHERE b.tipo = 'FIN_MES' AND b.periodo = to_char(g.fecha_corte, 'YYYY-MM') AND b.id <> g.id AND x.entra) fin_mes
        FROM generacion_base g WHERE g.id = $1`, [id]).catch(() => ({ rows: [{}] })),
    ]);
    res.json({ success: true, ...tot.rows[0], descartes: mot.rows, por_vigencia: vig.rows, base_actual: fuente.rows[0] || {},
      calculado_en: gen.rows[0]?.candidatos_en || null });
  } catch (e) { console.error('❌ GET /generaciones/:id/candidatos/resumen:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Detalle para descargar: ?todos=1 trae también los descartados (con su motivo).
app.get('/generaciones/:id/candidatos', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id), todos = req.query.todos === '1';
  try {
    await ensureSchema();
    const { rows } = await pgPool.query(`
      SELECT dni, cuotas_adeuda, cuotas_pagadas, to_char(ultima_fecha_pago,'YYYY-MM-DD') ultima_fecha_pago, dias,
             atraso_max, ult_estado, vivienda, microzona, tipo_cliente, to_char(vcto_prox,'YYYY-MM-DD') vcto_prox,
             atraso_ult_cv, rango, vigencia, retanqueo, dormido, en_base, en_gestion, entra, motivo
      FROM generacion_candidatos WHERE generacion_id = $1 ${todos ? '' : 'AND entra'}
      ORDER BY dni LIMIT 80000`, [id]);
    res.json(rows);
  } catch (e) { console.error('❌ GET /generaciones/:id/candidatos:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Paso 3: armado de la base ────────────────────────────────────────────────
// A cada DNI que entra (candidatos + afiliaciones) le pega los datos de su última compra,
// Proveedor Externo, consulta masiva y la última gestión de sedes; aplica los descartes.
app.post('/generaciones/:id/base', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const g = await pgPool.query(
      `SELECT tipo, to_char(fecha_corte,'YYYY-MM-DD') corte, periodo, candidatos_en FROM generacion_base WHERE id = $1`, [id]);
    if (!g.rows.length) return res.status(404).json({ success: false, message: 'La generación no existe.' });
    const { tipo, corte } = g.rows[0];
    const periodo = g.rows[0].periodo || String(corte).slice(0, 7);
    if (!g.rows[0].candidatos_en) return res.status(400).json({ success: false, message: 'Primero calcula los candidatos (paso 2).' });
    const client = await pgPool.connect();
    let n = 0;
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = '120s'`);
      await client.query('DELETE FROM generacion_final WHERE generacion_id = $1', [id]);
      const r = await client.query(`
        INSERT INTO generacion_final (generacion_id, ${COLS_FINAL.join(', ')})
        SELECT $1::bigint, x.* FROM (${sqlArmado()}) x`, [id, corte, periodo, tipo]);
      n = r.rowCount;
      await client.query('UPDATE generacion_base SET base_en = now(), asignado_en = NULL, actualizado_en = now() WHERE id = $1', [id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, filas: n });
  } catch (e) {
    console.error('❌ POST /generaciones/:id/base:', e);
    res.status(500).json({ success: false, message: 'No se pudo armar la base.' });
  }
});

app.get('/generaciones/:id/base/resumen', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const [tot, mot, tb, tc, zo, gen, sr, rb] = await Promise.all([
      pgPool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE entra)::int entran,
                           COUNT(*) FILTER (WHERE entra AND origen = 'AFILIACION')::int afiliaciones,
                           COUNT(*) FILTER (WHERE entra AND numeros IS NOT NULL)::int con_numeros,
                           COUNT(*) FILTER (WHERE entra AND numeros IS NULL)::int sin_numeros,
                           COUNT(*) FILTER (WHERE entra AND proveedor1 IS NOT NULL)::int con_proveedor,
                           COUNT(*) FILTER (WHERE entra AND cel_actual IS NOT NULL)::int con_cel_actual,
                           COUNT(*) FILTER (WHERE entra AND detalle_gestion IS NOT NULL)::int con_gestion,
                           COUNT(*) FILTER (WHERE entra AND bancarizado IS NULL)::int sin_masiva,
                           COUNT(*) FILTER (WHERE entra AND edad IS NULL)::int sin_edad,
                           COUNT(*) FILTER (WHERE entra AND sede_asignada IS NOT NULL)::int asignados
                    FROM generacion_final WHERE generacion_id = $1`, [id]),
      pgPool.query(`SELECT motivo, COUNT(*)::int n FROM generacion_final WHERE generacion_id = $1 AND NOT entra
                    GROUP BY motivo ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT tipo_base k, COUNT(*)::int n FROM generacion_final WHERE generacion_id = $1 AND entra
                    GROUP BY 1 ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT tipo_cliente k, COUNT(*)::int n FROM generacion_final WHERE generacion_id = $1 AND entra
                    GROUP BY 1 ORDER BY n DESC`, [id]),
      pgPool.query(`SELECT zona, sede_asignada, COUNT(*)::int n FROM generacion_final
                    WHERE generacion_id = $1 AND entra GROUP BY 1, 2`, [id]),
      pgPool.query(`SELECT base_en FROM generacion_base WHERE id = $1`, [id]),
      // Cruces: sede (la asignada si ya se corrió el paso 4; si no, la zona) × recurrencia, y
      // recurrencia × bancarización.
      pgPool.query(`SELECT zona, sede_asignada, COALESCE(recurrencia, '(sin dato)') c, COUNT(*)::int n
                    FROM generacion_final WHERE generacion_id = $1 AND entra GROUP BY 1, 2, 3`, [id]),
      pgPool.query(`SELECT COALESCE(recurrencia, '(sin dato)') f, COALESCE(bancarizado, 'SIN BANCARIZACIÓN') c, COUNT(*)::int n
                    FROM generacion_final WHERE generacion_id = $1 AND entra GROUP BY 1, 2`, [id]),
    ]);
    // Sede de destino de cada cliente, como quedará tras el paso 4: la asignada si ya se corrió; si no,
    // el destino de su zona (elegido y guardado, o el de por defecto). Realzza se muestra como «REALZZA».
    const [vend, dest] = await Promise.all([vendedoresActivos(), destinosGuardados()]);
    const destinoDe = (zona, asignada) => {
      const d = asignada || dest.get(clave(zona)) || destinoPorDefecto(zona, vend);
      if (!d) return `${zona || '(sin zona)'} (sin destino)`;
      return clave(d).startsWith('REALZZA') ? 'REALZZA' : d;
    };
    const porSede = new Map();
    for (const r of zo.rows) {
      const k = destinoDe(r.zona, r.sede_asignada);
      const o = porSede.get(k) || { k, n: 0, zonas: new Set() };
      o.n += r.n; if (r.zona) o.zonas.add(r.zona); porSede.set(k, o);
    }
    const por_zona = [...porSede.values()].sort((a, b) => b.n - a.n)
      .map(o => ({ k: o.k, n: o.n, zonas: [...o.zonas].sort().join(', ') }));
    const sede_recurrencia = sr.rows.map(r => ({ f: destinoDe(r.zona, r.sede_asignada), c: r.c, n: r.n }));
    res.json({ success: true, ...tot.rows[0], descartes: mot.rows, por_tipo_base: tb.rows, por_tipo_cliente: tc.rows,
      por_zona, sede_recurrencia, recurrencia_banca: rb.rows, armado_en: gen.rows[0]?.base_en || null });
  } catch (e) { console.error('❌ GET /generaciones/:id/base/resumen:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Detalle para el Excel: ?todos=1 trae también los descartados (con su motivo).
app.get('/generaciones/:id/base', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id), todos = req.query.todos === '1';
  try {
    await ensureSchema();
    const cols = [...COLS_FINAL, 'sede_asignada', 'canal', 'asignacion_piso', 'asignacion_final']
      .map(c => (['ultima_fecha_pago', 'fecha_gestion'].includes(c) ? `to_char(${c},'YYYY-MM-DD') ${c}` : c));
    const { rows } = await pgPool.query(`
      SELECT ${cols.join(', ')} FROM generacion_final WHERE generacion_id = $1 ${todos ? '' : 'AND entra'}
      ORDER BY zona NULLS LAST, dni LIMIT 80000`, [id]);
    res.json(rows);
  } catch (e) { console.error('❌ GET /generaciones/:id/base:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Paso 4: asignación ───────────────────────────────────────────────────────
// Vendedores ACTIVOS del CAP por sede (clave normalizada → nombres).
async function vendedoresActivos() {
  const { rows } = await pgPool.query(
    `SELECT vendedor, sede FROM cap_asesores WHERE upper(btrim(COALESCE(estado,''))) = 'ACTIVO'
       AND btrim(COALESCE(vendedor,'')) <> '' ORDER BY sede, vendedor`);
  const m = new Map();
  for (const r of rows) {
    const k = clave(r.sede); if (!k) continue;
    const l = m.get(k) || []; if (!l.includes(r.vendedor.trim())) l.push(r.vendedor.trim()); m.set(k, l);
  }
  return m;
}
async function destinosGuardados() {
  const { rows } = await pgPool.query('SELECT zona, destino FROM generacion_zona_destino');
  return new Map(rows.map(r => [clave(r.zona), r.destino]));
}

// Estado del paso: zonas de la base con su destino, sedes activas y el resumen si ya se asignó.
app.get('/generaciones/:id/asignacion', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  try {
    await ensureSchema();
    const [vend, dest, zon, gen] = await Promise.all([
      vendedoresActivos(), destinosGuardados(),
      pgPool.query(`SELECT zona, COUNT(*)::int n FROM generacion_final WHERE generacion_id = $1 AND entra GROUP BY 1 ORDER BY 1`, [id]),
      pgPool.query(`SELECT asignado_en, asignacion_cfg FROM generacion_base WHERE id = $1`, [id]),
    ]);
    if (!gen.rows.length) return res.status(404).json({ success: false, message: 'La generación no existe.' });
    const zonas = new Map();
    for (const r of zon.rows) {
      const k = clave(r.zona) || '(SIN ZONA)';
      zonas.set(k, (zonas.get(k) || 0) + r.n);
    }
    const asignado_en = gen.rows[0].asignado_en;
    let resumen = null;
    if (asignado_en) {
      const [can, ven] = await Promise.all([
        pgPool.query(`SELECT COALESCE(sede_asignada,'—') sede, canal, COUNT(*)::int n FROM generacion_final
                      WHERE generacion_id = $1 AND entra GROUP BY 1,2 ORDER BY 1,2`, [id]),
        pgPool.query(`SELECT sede_asignada sede, asignacion_final vendedor,
                             COUNT(*) FILTER (WHERE canal = 'PISO')::int piso, COUNT(*) FILTER (WHERE canal = 'CONTACT')::int contact,
                             COUNT(*) FILTER (WHERE canal = 'REALZZA')::int realzza, COUNT(*) FILTER (WHERE canal = 'CALL')::int call,
                             COUNT(*)::int total
                      FROM generacion_final WHERE generacion_id = $1 AND entra AND asignacion_final IS NOT NULL
                      GROUP BY 1,2 ORDER BY 1,2`, [id]),
      ]);
      resumen = { por_sede_canal: can.rows, por_vendedor: ven.rows, avisos: gen.rows[0].asignacion_cfg?.avisos || null };
    }
    res.json({
      success: true,
      zonas: [...zonas].map(([zona, n]) => ({ zona, n, destino: dest.get(zona) || null, por_defecto: destinoPorDefecto(zona, vend) })),
      sedes: [...vend].map(([sede, vendedores]) => ({ sede, vendedores })),
      cfg: gen.rows[0].asignacion_cfg || null, asignado_en, resumen,
    });
  } catch (e) { console.error('❌ GET /generaciones/:id/asignacion:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Destino fijo de una zona: sede del CAP, REALZZA CHICLAYO, NO ASIGNAR o '' (= por defecto).
app.put('/config/zona-destino', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const zona = clave(req.body?.zona), destino = clave(req.body?.destino);
  if (!zona) return res.status(400).json({ success: false, message: 'Falta la zona.' });
  try {
    await ensureSchema();
    if (!destino) await pgPool.query('DELETE FROM generacion_zona_destino WHERE zona = $1', [zona]);
    else {
      const vend = await vendedoresActivos();
      if (destino !== NO_ASIGNAR && !vend.has(destino)) return res.status(400).json({ success: false, message: 'Esa sede no tiene vendedores activos en el CAP.' });
      await pgPool.query(`INSERT INTO generacion_zona_destino (zona, destino) VALUES ($1, $2)
                          ON CONFLICT (zona) DO UPDATE SET destino = EXCLUDED.destino, actualizado_en = now()`, [zona, destino]);
    }
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /config/zona-destino:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// Asigna canal y vendedor a toda la base armada. Body: {call: {asesora, sedes: [], cantidad}}.
app.post('/generaciones/:id/asignar', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const id = ent(req.params.id);
  const c = req.body?.call || {};
  const call = { asesora: String(c.asesora || '').trim().slice(0, 120), sedes: Array.isArray(c.sedes) ? c.sedes.map(clave).filter(Boolean).slice(0, 20) : [],
    cantidad: Math.max(0, Math.min(5000, parseInt(c.cantidad, 10) || 0)) };
  try {
    await ensureSchema();
    const g = await pgPool.query('SELECT base_en FROM generacion_base WHERE id = $1', [id]);
    if (!g.rows.length) return res.status(404).json({ success: false, message: 'La generación no existe.' });
    if (!g.rows[0].base_en) return res.status(400).json({ success: false, message: 'Primero arma la base (paso 3).' });
    const [vend, dest, base] = await Promise.all([
      vendedoresActivos(), destinosGuardados(),
      pgPool.query(`SELECT dni, zona, tipo_base, vendedor, numeros, fecha_gestion FROM generacion_final
                    WHERE generacion_id = $1 AND entra`, [id]),
    ]);
    const r = asignar(base.rows, vend, dest, call);
    const col = (k) => r.filas.map(f => f[k]);
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = '90s'`);
      await client.query(`UPDATE generacion_final SET sede_asignada = NULL, canal = NULL, asignacion_piso = NULL, asignacion_final = NULL
                          WHERE generacion_id = $1`, [id]);
      await client.query(`
        UPDATE generacion_final f SET sede_asignada = u.sede, canal = u.canal, asignacion_piso = u.ap, asignacion_final = u.af
        FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(dni, sede, canal, ap, af)
        WHERE f.generacion_id = $1 AND f.dni = u.dni`,
        [id, col('dni'), col('sede_asignada'), col('canal'), col('asignacion_piso'), col('asignacion_final')]);
      await client.query(`UPDATE generacion_base SET asignado_en = now(), asignacion_cfg = $2::jsonb, actualizado_en = now() WHERE id = $1`,
        [id, JSON.stringify({ call, avisos: r.avisos })]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, filas: r.filas.length, avisos: r.avisos });
  } catch (e) {
    console.error('❌ POST /generaciones/:id/asignar:', e);
    res.status(500).json({ success: false, message: 'No se pudo asignar la base.' });
  }
});

// ── Proveedor Externo (tabla fija) ───────────────────────────────────────────
// Hoy la lista es fija; si el proveedor la actualiza se vuelve a subir:
//   modo 'combinar' (por defecto) = actualiza los DNI que vienen y agrega los nuevos.
//   modo 'reemplazar' = el 1er bloque borra la lista anterior.
app.get('/proveedor', async (_req, res) => {
  if (!pgPool) return sinBD(res);
  try {
    await ensureSchema();
    const [t, c] = await Promise.all([
      pgPool.query(`SELECT COUNT(*)::int dnis, COUNT(*) FILTER (WHERE cel1 IS NOT NULL)::int con_celular,
                           MAX(actualizado_en) actualizado_en FROM generacion_proveedor`),
      pgPool.query(`SELECT archivo, filas, modo, cargado_por, creado_en FROM generacion_proveedor_cargas ORDER BY id DESC LIMIT 1`),
    ]);
    res.json({ success: true, ...t.rows[0], ultima_carga: c.rows[0] || null });
  } catch (e) { console.error('❌ GET /proveedor:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

app.post('/proveedor/lote', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const objs = objetosDe(req.body);
  if (!objs) return res.status(400).json({ success: false, message: 'Bloque inválido.' });
  const cabs = req.body.headers.map(norm);
  if (!cabs.some(c => ['DNITXT', 'DNI', 'NRODOCUMENTOCPT', 'NRODOCUMENTO', 'DOCUMENTO', 'DNICLIENTE'].includes(c))) {
    return res.status(400).json({ success: false, message: 'El archivo no tiene la columna del DNI.' });
  }
  const reemplazar = req.body.modo === 'reemplazar';
  // Un DNI repetido en el bloque: gana la última fila (ON CONFLICT no admite el mismo DNI 2 veces).
  const porDni = new Map();
  for (const o of objs) { const f = filaProveedor(o.n, cabs, dni); if (f) porDni.set(f[0], f); }
  const filas = [...porDni.values()];
  try {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      if (req.body.inicio && reemplazar) await client.query('DELETE FROM generacion_proveedor');
      for (let i = 0; i < filas.length; i += 2000) {
        const params = [], tuples = filas.slice(i, i + 2000).map((f, k) => { params.push(...f); return `($${k * 4 + 1},$${k * 4 + 2},$${k * 4 + 3},$${k * 4 + 4})`; });
        await client.query(
          `INSERT INTO generacion_proveedor (dni, cel1, cel2, cel3) VALUES ${tuples.join(',')}
           ON CONFLICT (dni) DO UPDATE SET cel1 = EXCLUDED.cel1, cel2 = EXCLUDED.cel2, cel3 = EXCLUDED.cel3, actualizado_en = now()`, params);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ success: true, filas: filas.length, sin_dni: objs.length - filas.length });
  } catch (e) { console.error('❌ POST /proveedor/lote:', e); res.status(500).json({ success: false, message: 'No se pudo guardar el bloque.' }); }
});

app.post('/proveedor/fin', async (req, res) => {
  if (!pgPool) return sinBD(res);
  try {
    await ensureSchema();
    await pgPool.query(`INSERT INTO generacion_proveedor_cargas (archivo, filas, modo, cargado_por) VALUES ($1,$2,$3,$4)`,
      [txt(req.body?.archivo), ent(req.body?.filas) || 0, req.body?.modo === 'reemplazar' ? 'reemplazar' : 'combinar', quien(req)]);
    res.json({ success: true });
  } catch (e) { console.error('❌ POST /proveedor/fin:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

// ── Tablas fijas (editables) ─────────────────────────────────────────────────
app.get('/config', async (_req, res) => {
  if (!pgPool) return sinBD(res);
  try {
    await ensureSchema();
    const [l, m] = await Promise.all([
      pgPool.query('SELECT local, sede, filtro_bds FROM generacion_locales ORDER BY sede, local'),
      pgPool.query('SELECT microzona, zona, atendida, dormidos FROM generacion_microzonas ORDER BY microzona'),
    ]);
    res.json({ success: true, locales: l.rows, microzonas: m.rows });
  } catch (e) { console.error('❌ GET /config:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

app.put('/config/local', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const local = txt(req.body?.local);
  if (!local) return res.status(400).json({ success: false, message: 'Falta el local.' });
  try {
    await ensureSchema();
    await pgPool.query(
      `INSERT INTO generacion_locales (local, sede, filtro_bds) VALUES ($1,$2,$3)
       ON CONFLICT (local) DO UPDATE SET filtro_bds = EXCLUDED.filtro_bds, sede = COALESCE(EXCLUDED.sede, generacion_locales.sede)`,
      [local, txt(req.body?.sede), req.body?.filtro_bds !== false]);
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /config/local:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

app.put('/config/microzona', async (req, res) => {
  if (!pgPool) return sinBD(res);
  const mz = txt(req.body?.microzona);
  if (!mz) return res.status(400).json({ success: false, message: 'Falta la microzona.' });
  try {
    await ensureSchema();
    await pgPool.query(
      `INSERT INTO generacion_microzonas (microzona, zona, atendida, dormidos) VALUES ($1,$2,$3,$4)
       ON CONFLICT (microzona) DO UPDATE SET atendida = EXCLUDED.atendida, dormidos = EXCLUDED.dormidos,
         zona = COALESCE(EXCLUDED.zona, generacion_microzonas.zona)`,
      [mz, txt(req.body?.zona), req.body?.atendida === true, req.body?.dormidos === true]);
    res.json({ success: true });
  } catch (e) { console.error('❌ PUT /config/microzona:', e); res.status(500).json({ success: false, message: 'Error interno del servidor.' }); }
});

module.exports = app;
module.exports._test = { norm, dni, entraAfiliacion, objetosDe, MAPEO, MOTIVO_SQL };
