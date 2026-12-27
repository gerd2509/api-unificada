// ─────────────────────────────────────────────────────────────────────────────
// _generacion_candidatos.js — SQL del paso 2 de Generación de Base (candidatos).
// Replica la hoja «Filtrador» del 3.GeneradorBBDD (validado 24-dic-2026 contra el del
// 30.11: 99,5 % de los DNIs del retanqueo coinciden) leyendo `ventas` (AFECTACIONES)
// y `primeras_cuotas`. Todo se calcula en Postgres: el servidor no carga las cuotas.
//   $1 = fecha de corte (DATE).
// Las tablas fijas (locales FILTRO BDS y microzonas) van en las 3 primeras CTE para que
// las pruebas puedan reemplazarlas.
// ─────────────────────────────────────────────────────────────────────────────

const CTE_FIJAS = `
  loc AS (SELECT local FROM generacion_locales WHERE filtro_bds),
  mza AS (SELECT microzona FROM generacion_microzonas WHERE atendida),
  mzd AS (SELECT microzona FROM generacion_microzonas WHERE dormidos)`;

// Columnas que se guardan en generacion_candidatos (mismo orden que el SELECT final).
const COLS_CANDIDATO = [
  'dni', 'cuotas_adeuda', 'cuotas_pagadas', 'ultima_fecha_pago', 'dias', 'atraso_max', 'ult_estado',
  'vivienda', 'microzona', 'tipo_cliente', 'vcto_prox', 'atraso_ult_cv', 'rango', 'vigencia',
  'c_adeuda', 'c_dias', 'c_atraso', 'c_estado', 'c_vivienda', 'c_atencion', 'c_pagadas', 'c_tipo',
  'c_vcto', 'c_rango', 'dormido',
];

// Orden de las condiciones: el «motivo» de descarte es la primera que falla.
const CONDICIONES = [
  ['c_adeuda',   'Adeuda 3 o más cuotas'],
  ['c_dias',     'Más de 1500 días sin pagar'],
  ['c_atraso',   'Atraso máximo mayor a 120 días'],
  ['c_estado',   'Estado de la última compra'],
  ['c_vivienda', 'Vivienda no propia ni familiar'],
  ['c_atencion', 'Microzona no atendida'],
  ['c_pagadas',  'Menos de 3 cuotas pagadas'],
  ['c_tipo',     'No es CLIENTE'],
  ['c_vcto',     'Cuota vencida sin pagar al corte'],
  ['c_rango',    'Atraso de la última compra fuera de rango'],
];

function sqlCandidatos(cteFijas = CTE_FIJAS) {
  return `
WITH ${cteFijas},
-- Afectaciones que entran (FILTRADOR AFECTA KS=OK + Eliminador «solo CRÉDITO»).
af AS (
  SELECT v.codigo_cv, btrim(v.doc_identidad) AS dni, btrim(COALESCE(v.estado_venta,'')) AS estado,
         v.fecha_ultimo_pago AS fp, COALESCE(v.dias_atrasados,0) AS dias_atrasados,
         v.condicion_domicilio, v.zona, v.clase_cliente
  FROM ventas v
  WHERE v.anio_cv >= 2020 AND v.fecha_cv <= $1::date
    AND COALESCE(v.monto_consolidado,0) <> 0
    AND upper(btrim(COALESCE(v.estado_venta,''))) NOT IN ('NOTA DE CRÉDITO','NOTA DE CREDITO')
    AND btrim(COALESCE(v.local_venta,'')) IN (SELECT local FROM loc)
    AND COALESCE(btrim(v.doc_identidad),'') <> ''
    AND ( COALESCE(v.cuotas,0) > 1
       OR ( v.cuotas = 1 AND v.monto_consolidado >= COALESCE(v.monto_contado,0) AND v.fecha_ultimo_pago IS NOT NULL
            AND NOT (v.fecha_ultimo_pago - v.fecha_cv <= 7 AND v.monto_consolidado - COALESCE(v.cancelado,0) <= 0) ) )
),
-- Datos de la ÚLTIMA compra (CV mayor) de cada DNI.
ult AS (
  SELECT DISTINCT ON (dni) dni, estado,
         COALESCE(NULLIF(btrim(condicion_domicilio),''),'-') AS vivienda,
         COALESCE(btrim(zona),'') AS microzona,
         COALESCE(NULLIF(btrim(clase_cliente),''),'CLIENTE') AS tipo
  FROM af ORDER BY dni, codigo_cv DESC
),
agg AS (
  SELECT dni, MAX(fp) AS ufp, MAX(CASE WHEN estado = 'ACTIVO' THEN dias_atrasados ELSE 0 END) AS atraso_max
  FROM af GROUP BY dni
),
-- Cuotas de esas ventas tal como estaban al corte (un pago posterior no cuenta).
pc AS (
  SELECT a.dni, a.codigo_cv, a.estado, p.numero IS NOT NULL AS es_cuota, p.vencimiento AS ven,
         CASE WHEN p.fecha_pago <= $1::date THEN p.fecha_pago END AS fpg,
         CASE WHEN p.fecha_pago > $1::date THEN 0 ELSE COALESCE(p.monto_pagado,0) END AS mp,
         COALESCE(p.monto_cuota,0) AS mcu
  FROM primeras_cuotas p JOIN af a ON a.codigo_cv = p.codigo_cv
),
pc2 AS (
  -- Pagada: cubre la cuota, o la venta es PRONTO PAGO (paga menos por el descuento) y tiene fecha.
  SELECT *, ((mcu > 0 AND mp >= mcu - 0.01) OR (estado = 'PRONTO PAGO' AND fpg IS NOT NULL)) AS pag FROM pc
),
pc3 AS (
  SELECT *, CASE
      WHEN NOT es_cuota THEN 0
      WHEN estado = 'PRONTO PAGO' AND fpg IS NOT NULL THEN COALESCE(fpg - ven, 0)
      WHEN estado = 'PRONTO PAGO' THEN 0
      WHEN ven IS NULL OR ven > $1::date THEN 0
      WHEN NOT pag THEN $1::date - ven
      ELSE COALESCE(fpg - ven, 0) END AS atraso
  FROM pc2
),
ultcv AS (
  SELECT DISTINCT ON (dni) dni, GREATEST(0, MAX(atraso)) AS atr
  FROM pc3 GROUP BY dni, codigo_cv ORDER BY dni, codigo_cv DESC
),
cuo AS (
  SELECT dni,
         COUNT(*) FILTER (WHERE es_cuota AND pag)::int AS pagadas,
         COUNT(*) FILTER (WHERE es_cuota AND NOT pag)::int AS adeuda,
         MIN(ven) FILTER (WHERE es_cuota AND NOT pag) AS vprox
  FROM pc3 GROUP BY dni
),
base AS (
  SELECT c.dni, c.adeuda, c.pagadas, g.ufp, ($1::date - g.ufp) AS dias, g.atraso_max,
         u.estado, u.vivienda, u.microzona, u.tipo, c.vprox, uc.atr,
         CASE WHEN uc.atr IS NULL THEN NULL WHEN uc.atr <= 15 THEN 1 WHEN uc.atr <= 30 THEN 2
              WHEN uc.atr <= 60 THEN 3 WHEN uc.atr <= 90 THEN 4 WHEN uc.atr <= 120 THEN 5 ELSE 6 END AS rango
  FROM cuo c JOIN agg g USING (dni) JOIN ult u USING (dni) LEFT JOIN ultcv uc USING (dni)
)
SELECT dni, adeuda, pagadas, ufp, dias, atraso_max, estado, vivienda, microzona, tipo, vprox, atr, rango,
       CASE WHEN adeuda <> 0 THEN 'VIGENTE' WHEN ufp IS NULL THEN '-' WHEN dias < 183 THEN 'VIGENTE'
            WHEN dias < 366 THEN 'NO VIGENTE' ELSE 'DORMIDO' END AS vigencia,
       adeuda <= 2                                                     AS c_adeuda,
       (ufp IS NOT NULL AND dias <= 1500)                              AS c_dias,
       atraso_max <= 120                                               AS c_atraso,
       estado IN ('ACTIVO','CANCELADO','MORAS MAL COBRADA','ERROR EN EL SISTEMA','PRONTO PAGO') AS c_estado,
       vivienda IN ('FAMILIAR','PROPIA','-')                           AS c_vivienda,
       microzona IN (SELECT microzona FROM mza)                        AS c_atencion,
       pagadas >= 3                                                    AS c_pagadas,
       tipo = 'CLIENTE'                                                AS c_tipo,
       (adeuda = 0 OR (vprox IS NOT NULL AND vprox > $1::date))        AS c_vcto,
       COALESCE(rango BETWEEN 1 AND 5, false)                          AS c_rango,
       -- Dormido = vigencia DORMIDO (no debe cuotas y >365 días sin pagar), rango 1-5 como el
       -- retanqueo (en la base real nunca hay R-6 ni vigentes con deuda entre los dormidos).
       (ufp IS NOT NULL AND adeuda = 0 AND dias > 365 AND dias <= 1460 AND vivienda = 'PROPIA'
        AND COALESCE(rango BETWEEN 1 AND 5, false)
        AND microzona IN (SELECT microzona FROM mzd))                  AS dormido
FROM base`;
}

// Retanqueo = pasa las 10 condiciones (filtros del «0. Pasos.txt»).
const SQL_RETANQUEO = `(c_adeuda AND c_dias AND c_atraso AND c_estado AND c_vivienda AND c_atencion
                    AND c_pagadas AND c_tipo AND c_vcto AND c_rango)`;

module.exports = { sqlCandidatos, COLS_CANDIDATO, CONDICIONES, SQL_RETANQUEO, CTE_FIJAS };
