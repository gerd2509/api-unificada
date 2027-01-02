// ─────────────────────────────────────────────────────────────────────────────
// _generacion_base.js — SQL del paso 3 de Generación de Base (armado de la base).
// Replica la hoja «Sheet1» de 2_Plantilla_DniSeleccionador_Filtrado.xlsx: a cada DNI que
// entra (candidatos del paso 2 + afiliaciones) le pega
//   · los datos de su ÚLTIMA compra (hoja AFECTA = tabla ventas): nombre, dirección, teléfonos…
//   · Proveedor Externo 1-3 (hoja PROVEDOR = tabla fija generacion_proveedor)
//   · bancarización, deuda SBS, recurrencia y edad (hoja BANCA = consulta masiva de la generación)
//   · la ÚLTIMA gestión de sedes hasta el corte (hoja DRIVE = tabla gestion: el sheet de las
//     sedes + lo que Lambayeque y Ferreñafe registran en la plataforma): detalle, producto y
//     celular actualizado
//   · TipoCliente / Recurrencia / TipoBase con las fórmulas de la plantilla, y «Numeros».
// Descartes (confirmados por el usuario): compró en el mes anterior o en lo que va del mes,
// bancarización DEF-DUD u OBSERVADO (PÉRDIDA sí entra) y, en quincena, afiliaciones que ya
// están en la base del mes. Todo en una sola consulta en Postgres.
//   $1 = generación, $2 = fecha de corte (DATE), $3 = periodo 'YYYY-MM', $4 = tipo.
// ─────────────────────────────────────────────────────────────────────────────

// Columnas de generacion_final (mismo orden que el SELECT de sqlArmado).
const COLS_FINAL = [
  'dni', 'origen', 'tipo_base', 'tipo_cliente', 'recurrencia', 'vigencia', 'nombre', 'sede', 'zona',
  'microzona', 'departamento', 'provincia', 'distrito', 'centro_poblado', 'tipo_via', 'nombre_via',
  'numero_via', 'tipo_zona', 'referencia', 'telefono', 'movil', 'nextel', 'fax', 'email', 'aval1',
  'relacion_aval1', 'referidos', 'condicion_domicilio', 'cme6', 'cme12', 'vendedor', 'monto_cuota',
  'cuotas_adeuda', 'cuotas_pagadas', 'ultima_fecha_pago', 'dias', 'rango', 'proveedor1', 'proveedor2',
  'proveedor3', 'cel_actual', 'numeros', 'bancarizado', 'deuda_sbs', 'recurrencia_banca', 'edad',
  'detalle_gestion', 'producto_interes', 'fecha_gestion', 'compra_reciente', 'entra', 'motivo',
];

const NO_NC = `upper(btrim(COALESCE(v.estado_venta,''))) NOT IN ('NOTA DE CRÉDITO','NOTA DE CREDITO')`;
// Solo dígitos; '' si no hay.
const dig = (x) => `regexp_replace(COALESCE(${x}::text,''), '[^0-9]', '', 'g')`;

// Fórmula «TipoCliente» de la plantilla (C = cuotas adeuda, AF = vigencia, R = cuotas pagadas).
const SQL_TIPO_CLIENTE = `CASE
  WHEN c.cuotas_adeuda IN (1, 2) THEN 'REENGANCHE'
  WHEN c.cuotas_adeuda = 0 AND c.vigencia = 'VIGENTE' AND c.cuotas_pagadas >= 18 THEN 'LOVER A'
  WHEN c.cuotas_adeuda = 0 AND c.vigencia = 'VIGENTE' THEN 'CANCELADO'
  WHEN c.vigencia IN ('NO VIGENTE','DORMIDO') AND c.cuotas_pagadas >= 24 THEN 'LOVER B'
  WHEN c.vigencia = 'NO VIGENTE' THEN 'NO VIGENTE'
  WHEN c.vigencia = 'DORMIDO' THEN 'DORMIDO'
  ELSE '' END`;

// Bancarización de AFILIACIONES viene en código (BOK, NB…): se pasa al nombre largo de la consulta
// masiva para que la base salga en un solo formato.
const BANCA_LARGA = { NB: 'NO BANCARIZADO', BOK: 'BANCARIZADO OK', BJR: 'BANCARIZADO JUNIOR', BSD: 'BANCARIZADO SIN DEUDA',
  BPE: 'BANCARIZADO PERDIDA', BDD: 'BANCARIZADO DEF-DUD', BOB: 'BANCARIZADO OBSERVADO' };
const SQL_BANCA_LARGA = (col) => `CASE upper(btrim(COALESCE(${col}, '')))
    ${Object.entries(BANCA_LARGA).map(([k, v]) => `WHEN '${k}' THEN '${v}'`).join(' ')}
    ELSE NULLIF(btrim(${col}), '') END`;

// Reasignación de zonas (2-ene-2027, pedido del usuario): las microzonas de MOTUPE pasan a OLMOS
// o a MOCHUMI según su lista; todo MORROPE pasa a LAMBAYEQUE. (FERREÑAFE → Realzza se decide en
// el paso 4, en _generacion_asignacion.js.) En afiliaciones la «microzona» es el centro poblado.
const MOTUPE_A_OLMOS = ['ALAN GARCIA', 'BECERRA', 'CERRO LA VIEJA', 'CRUZ VERDE', 'DESMOTADORA', 'EL SIGLO', 'EL ZAPOTE',
  'EL ZARCO', 'ESCUZA BARAJA', 'LETICIA', 'MONDRAGON', 'MOTP - CIUD/LOS COCOS', 'MOTP - CIUD/STA ROSA', 'MOTP - CIUDAD',
  'MOTP - CPM/ANCHOVIRA', 'MOTP - CPM/CHOCHOPE', 'MOTP - CPM/EL ZARCO', 'MOTP - CPM/PALO BLANCO', 'MOTP - CPM/SALAS',
  'MOTP - CPM/SALITRAL', 'MOTP - CPM/TONGORRAPE', 'MOTUPE', 'OLMOS', 'PUEBLO NUEVO SALITRAL', 'SALAS', 'SALITRAL',
  'TONGORRAPE (LA CAPILLA)'];
const MOTUPE_A_MOCHUMI = ['EL MARQUEZ', 'EL PAPAYO', 'JAYANCA', 'SAN CARRANCO', 'SAN ISIDRO'];
const lista = (xs) => xs.map(x => `'${x.replace(/'/g, "''")}'`).join(', ');
const MZ = `upper(regexp_replace(btrim(COALESCE(microzona, '')), '\\s+', ' ', 'g'))`;
const SQL_ZONA_FINAL = `CASE
    WHEN zona = 'MOTUPE' AND ${MZ} IN (${lista(MOTUPE_A_OLMOS)}) THEN 'OLMOS'
    WHEN zona = 'MOTUPE' AND ${MZ} IN (${lista(MOTUPE_A_MOCHUMI)}) THEN 'MOCHUMI'
    WHEN zona = 'MORROPE' THEN 'LAMBAYEQUE'
    ELSE zona END`;

// Orden de los descartes: el motivo es el primero que aplica.
const DESCARTES = [
  ['compra_reciente', 'Compró en el mes anterior o en este mes'],
  ['banca_mala', 'Bancarización DEF-DUD u OBSERVADO'],
  ['afil_en_base', 'Afiliación que ya está en la base del mes'],
];

// Teléfonos que se juntan en «Numeros» (sin repetir, en este orden).
const FONOS = ['cel_actual', 'movil', 'telefono', 'nextel', 'fax', 'tel_afil', 'tel_masiva', 'proveedor1', 'proveedor2', 'proveedor3'];

function sqlArmado() {
  return `
WITH cand AS (
  SELECT c.*, CASE WHEN c.retanqueo THEN 'RETANQUEO' ELSE 'DORMIDO' END AS origen
  FROM generacion_candidatos c WHERE c.generacion_id = $1 AND c.entra
),
-- Afiliaciones que entran (1 por DNI). Si el DNI ya viene como candidato, manda el candidato.
afi AS (
  SELECT DISTINCT ON (a.dni) a.* FROM generacion_afiliaciones a
  WHERE a.generacion_id = $1 AND a.entra AND a.dni IS NOT NULL AND a.dni NOT IN (SELECT dni FROM cand)
  ORDER BY a.dni, a.id DESC
),
un AS (SELECT dni, origen FROM cand UNION ALL SELECT dni, 'AFILIACION' FROM afi),
-- Última compra de cada candidato (= INDEX/MATCH sobre AFECTA ordenada por CV descendente).
-- AFECTA solo trae créditos: se prefiere la última venta con cuota (monto de cuota y vendedor).
uv AS (
  SELECT DISTINCT ON (btrim(v.doc_identidad)) btrim(v.doc_identidad) AS dni,
         v.cliente_venta, v.sede, v.vendedor, v.monto_cuota, v.departamento, v.provincia, v.distrito,
         v.centro_poblado, v.tipo_via, v.nombre_via, v.numero_via, v.tipo_zona, v.referencia, v.telefono,
         v.fax, v.movil, v.nextel, v.referidos, v.condicion_domicilio, v.cme6, v.cme12,
         to_jsonb(v)->>'email' AS email, to_jsonb(v)->>'aval1' AS aval1, to_jsonb(v)->>'relacion_aval1' AS relacion_aval1
  FROM ventas v
  WHERE btrim(v.doc_identidad) IN (SELECT dni FROM cand) AND v.fecha_cv <= $2::date
    AND COALESCE(v.monto_consolidado,0) <> 0 AND ${NO_NC}
  ORDER BY btrim(v.doc_identidad), (COALESCE(v.monto_cuota,0) > 0) DESC, v.codigo_cv DESC
),
-- Compró (cualquier venta, no NC) desde el 1º del mes anterior al de la base hasta el corte.
vr AS (
  SELECT DISTINCT btrim(v.doc_identidad) AS dni FROM ventas v
  WHERE v.fecha_cv >= (to_date($3 || '-01', 'YYYY-MM-DD') - INTERVAL '1 month') AND v.fecha_cv <= $2::date
    AND COALESCE(v.monto_consolidado,0) <> 0 AND ${NO_NC}
    AND btrim(v.doc_identidad) IN (SELECT dni FROM un)
),
ms AS (
  SELECT DISTINCT ON (dni) dni, telefono, edad, bancarizacion, cliente, datos
  FROM generacion_masiva WHERE generacion_id = $1 ORDER BY dni, id DESC
),
-- Histórico de bancarización y edad para quien NO viene en la consulta masiva de esta generación:
-- consultas masivas de generaciones anteriores + bases asignadas guardadas (Tendencia de Cartera,
-- desde jul-2026). Se toma el dato más reciente hasta el corte; la edad se corre los años pasados.
hist AS (
  SELECT btrim(m.dni) AS dni, NULLIF(btrim(m.bancarizacion), '') AS banca, NULLIF(m.edad, 0) AS edad, b.fecha_corte::date AS f
  FROM generacion_masiva m JOIN generacion_base b ON b.id = m.generacion_id
  WHERE m.generacion_id <> $1 AND b.fecha_corte <= $2::date AND btrim(m.dni) IN (SELECT dni FROM un)
  UNION ALL
  SELECT btrim(p.dni), NULLIF(btrim(p.bancarizado), ''), NULLIF(p.edad, 0), make_date(p.anio, p.mes, 1)
  FROM cartera_piso_cli p
  WHERE make_date(p.anio, p.mes, 1) <= $2::date AND (p.bancarizado IS NOT NULL OR p.edad IS NOT NULL)
    AND btrim(p.dni) IN (SELECT dni FROM un)
),
hb AS (SELECT DISTINCT ON (dni) dni, banca FROM hist WHERE banca IS NOT NULL ORDER BY dni, f DESC),
he AS (SELECT DISTINCT ON (dni) dni, edad + EXTRACT(YEAR FROM age($2::date, f))::int AS edad
       FROM hist WHERE edad IS NOT NULL ORDER BY dni, f DESC),
-- Última gestión de sedes hasta el corte (sheet de sedes + registros de la plataforma).
ge AS (
  SELECT DISTINCT ON (dni) dni, det, producto_interes, celular_actualizado, mt FROM (
    SELECT btrim(g.dni_cliente) AS dni, COALESCE(g.motivo_contacto, g.motivo_no_contacto) AS det,
           g.producto_interes, g.celular_actualizado,
           COALESCE(g.marca_temporal, g.creado_en AT TIME ZONE 'America/Lima') AS mt, g.id
    FROM gestion g WHERE btrim(g.dni_cliente) IN (SELECT dni FROM un)
  ) x WHERE mt < $2::date + 1
  ORDER BY dni, mt DESC, id DESC
),
-- Base del mes (para no repetir afiliaciones en la quincena): igual que el paso 2.
bas AS (
  SELECT btrim(dni) AS dni FROM cartera_piso_cli
  WHERE anio = EXTRACT(YEAR FROM $2::date)::int AND mes = EXTRACT(MONTH FROM $2::date)::int
  UNION
  SELECT x.dni FROM generacion_final x JOIN generacion_base b ON b.id = x.generacion_id
  WHERE b.tipo = 'FIN_MES' AND b.periodo = to_char($2::date, 'YYYY-MM') AND b.id <> $1 AND x.entra
),
fi AS (
  SELECT u.dni, u.origen,
    CASE WHEN a.dni IS NOT NULL THEN 'AFILIACIONES' ELSE c.vigencia END AS tipo_base,
    CASE WHEN a.dni IS NOT NULL THEN 'AFILIACIONES' ELSE ${SQL_TIPO_CLIENTE} END AS tipo_cliente,
    CASE WHEN a.dni IS NOT NULL THEN 'AFILIACIONES' WHEN c.rango IS NOT NULL THEN 'R-' || c.rango END AS recurrencia,
    COALESCE(c.vigencia, a.vigencia) AS vigencia,
    COALESCE(uv.cliente_venta, NULLIF(concat_ws(' ', a.datos->>'APELLIDO PATERNO', a.datos->>'APELLIDO MATERNO', a.datos->>'NOMBRES'), '')) AS nombre,
    COALESCE(uv.sede, a.sede) AS sede,
    -- Sin microzona (afiliaciones): la sede sin «SEDE»/«RELENOR»/«RETAIL» ni número → «LAMBAYEQUE».
    COALESCE(mz.zona, NULLIF(btrim(regexp_replace(regexp_replace(upper(btrim(COALESCE(a.sede, uv.sede, ''))),
      '^(SEDE[[:space:]]+)?((RELENOR|RETAIL)[[:space:]]+)?', ''), '[[:space:]]+[0-9]+$', '')), '')) AS zona,
    COALESCE(c.microzona, a.centro_poblado) AS microzona,
    COALESCE(uv.departamento, a.departamento) AS departamento,
    COALESCE(uv.provincia, a.provincia) AS provincia,
    COALESCE(uv.distrito, a.distrito) AS distrito,
    COALESCE(uv.centro_poblado, a.centro_poblado) AS centro_poblado,
    uv.tipo_via, COALESCE(uv.nombre_via, a.direccion) AS nombre_via, uv.numero_via, uv.tipo_zona, uv.referencia,
    uv.telefono, uv.movil, uv.nextel, uv.fax, uv.email, uv.aval1, uv.relacion_aval1, uv.referidos,
    COALESCE(c.vivienda, a.vivienda, uv.condicion_domicilio) AS condicion_domicilio,
    COALESCE(uv.cme6, a.datos->>'CME 6 MESES') AS cme6, COALESCE(uv.cme12, a.datos->>'CME 12 MESES') AS cme12,
    COALESCE(uv.vendedor, a.asesor_venta) AS vendedor, uv.monto_cuota,
    c.cuotas_adeuda, c.cuotas_pagadas, c.ultima_fecha_pago, c.dias, c.rango,
    pv.cel1 AS proveedor1, pv.cel2 AS proveedor2, pv.cel3 AS proveedor3,
    CASE WHEN ${dig('ge.celular_actualizado')} ~ '^9[0-9]{8}$' THEN ${dig('ge.celular_actualizado')} END AS cel_actual,
    a.telefono AS tel_afil, ms.telefono AS tel_masiva,
    COALESCE(NULLIF(btrim(ms.bancarizacion), ''), ${SQL_BANCA_LARGA('a.bancarizacion')}, hb.banca) AS bancarizado,
    COALESCE(ms.datos->>'DEUDASBS', ms.datos->>'DEUDA SBS') AS deuda_sbs,
    ms.cliente AS recurrencia_banca,
    COALESCE(NULLIF(ms.edad, 0), (
      SELECT EXTRACT(YEAR FROM age($2::date, fn))::int FROM (SELECT CASE
        WHEN s ~ '^[0-9]{1,2}/[0-9]{1,2}/[0-9]{4}$' THEN to_date(s, 'DD/MM/YYYY')
        WHEN s ~ '^[0-9]{5}([.][0-9]+)?$' THEN DATE '1899-12-30' + floor(s::numeric)::int
        END AS fn FROM (SELECT btrim(COALESCE(ms.datos->>'FECHANAMCIMIENTO', ms.datos->>'FECHANACIMIENTO', '')) AS s) s0) f0
      WHERE fn IS NOT NULL), he.edad) AS edad,
    ge.det AS detalle_gestion, ge.producto_interes, ge.mt::date AS fecha_gestion,
    (vr.dni IS NOT NULL) AS compra_reciente,
    (upper(COALESCE(ms.bancarizacion, '')) LIKE '%DEF-DUD%' OR upper(COALESCE(ms.bancarizacion, '')) LIKE '%OBSERVADO%') AS banca_mala,
    ($4 = 'QUINCENA' AND a.dni IS NOT NULL AND a.dni IN (SELECT dni FROM bas)) AS afil_en_base
  FROM un u
  LEFT JOIN cand c ON c.dni = u.dni AND u.origen <> 'AFILIACION'
  LEFT JOIN afi a ON a.dni = u.dni AND u.origen = 'AFILIACION'
  LEFT JOIN uv ON uv.dni = u.dni
  LEFT JOIN generacion_microzonas mz ON mz.microzona = c.microzona
  LEFT JOIN generacion_proveedor pv ON pv.dni = u.dni
  LEFT JOIN ms ON ms.dni = u.dni
  LEFT JOIN ge ON ge.dni = u.dni
  LEFT JOIN vr ON vr.dni = u.dni
  LEFT JOIN hb ON hb.dni = u.dni
  LEFT JOIN he ON he.dni = u.dni
)
SELECT dni, origen, tipo_base, tipo_cliente, recurrencia, vigencia, nombre, sede, ${SQL_ZONA_FINAL} AS zona, microzona, departamento,
       provincia, distrito, centro_poblado, tipo_via, nombre_via, numero_via, tipo_zona, referencia, telefono, movil,
       nextel, fax, email, aval1, relacion_aval1, referidos, condicion_domicilio, cme6, cme12, vendedor, monto_cuota,
       cuotas_adeuda, cuotas_pagadas, ultima_fecha_pago, dias, rango, proveedor1, proveedor2, proveedor3, cel_actual,
       (SELECT string_agg(t, ' - ' ORDER BY o) FROM (
          SELECT t, MIN(o) AS o FROM unnest(ARRAY[${FONOS.map(f => dig(f)).join(', ')}]) WITH ORDINALITY z(t, o)
          WHERE t ~ '^[0-9]{6,}$' AND t !~ '^0+$' GROUP BY t) n) AS numeros,
       bancarizado, deuda_sbs, recurrencia_banca, edad, detalle_gestion, producto_interes, fecha_gestion,
       compra_reciente,
       NOT (${DESCARTES.map(([c]) => c).join(' OR ')}) AS entra,
       CASE ${DESCARTES.map(([c, t]) => `WHEN ${c} THEN '${t}'`).join(' ')} END AS motivo
FROM fi`;
}

// ── Proveedor Externo (tabla fija DNI → hasta 3 celulares) ───────────────────
// Cabeceras de la hoja PROVEDOR: «Nro Documento CPT», «DNITXT», «Cel1», «Cel2», «Cel3».
const CLAVES_DNI_PROV = ['DNITXT', 'DNI', 'NRODOCUMENTOCPT', 'NRODOCUMENTO', 'DOCUMENTO', 'DNICLIENTE'];
const esCabCel = (k) => /^(CEL|CELULAR|TELEFONO|TEL|MOVIL)[0-9]*$/.test(k);
const cel = (v) => { const d = String(v ?? '').replace(/\.0+$/, '').replace(/\D/g, ''); return d.length >= 6 && !/^0+$/.test(d) ? d : null; };

/** {n: {CABECERA_NORMALIZADA: valor}, cabs: [claves en orden]} → [dni, cel1, cel2, cel3] o null. */
function filaProveedor(n, cabs, dniFn) {
  const k = CLAVES_DNI_PROV.find(c => n[c] !== undefined && n[c] !== null && String(n[c]).trim() !== '');
  const d = k ? dniFn(n[k]) : null;
  if (!d) return null;
  const cels = [];
  for (const c of cabs) {
    if (!esCabCel(c)) continue;
    const v = cel(n[c]);
    if (v && !cels.includes(v)) cels.push(v);
    if (cels.length === 3) break;
  }
  return [d, cels[0] || null, cels[1] || null, cels[2] || null];
}

module.exports = { sqlArmado, COLS_FINAL, DESCARTES, SQL_TIPO_CLIENTE, FONOS, filaProveedor, esCabCel, MOTUPE_A_OLMOS, MOTUPE_A_MOCHUMI };
