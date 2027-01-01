// ─────────────────────────────────────────────────────────────────────────────
// Panel de supervisión Realzza: lo que cada jefatura tiene por hacer hoy y en la semana, y su
// cumplimiento del mes. Solo lee. Los cálculos van separados de la BD para poder probarlos.
//
// Cumplimiento del mes = promedio simple de los procesos que dependen de la jefatura:
//   evaluaciones (semanas cerradas, ver _ruge.js) · reportes del cronograma · plantilla de cierre
//   antes de las 8:30 p. m. · seguimiento diario · re-llamadas (30 al día, las 3 tiendas).
//   · El día en curso no cuenta hasta que termina.
//   · Descanso: en cada semana, el primer día sin NINGUNA actividad de la jefatura no cuenta.
//   · Seguimiento: solo se espera de los asesores que registraron gestión ese día.
//   · Un proceso que todavía no empieza queda fuera del promedio.
// ─────────────────────────────────────────────────────────────────────────────
const ruge = require('./_ruge');
const pubmp = require('./_publicaciones');

const REPORTES_DIA = 29;                 // ítems de CRONOGRAMA_REALZZA (cierre-diario.service.ts)
const META_RELLAMADAS = 30;
const META_MOTOS = 12;
// publicaciones = capturas de Market Place validadas por la jefatura (desde pubmp.DESDE).
const METAS_GESTION = { llamadas: 30, agenda: 5, market: 5, kommo: 2, publicaciones: pubmp.META_DIA };
const HORA_CIERRE = '20:30';
const MEDIR_DESDE = '2026-12-03';        // los checks del cronograma se guardan desde este día
const SEGUIMIENTO_DESDE = ruge.SUPERVISION_DESDE;
// Figura en el CAP de Chiclayo pero es de Call Center: no es parte del equipo que se supervisa (pedido del usuario).
const FUERA_DEL_PANEL = ['MORETO DELGADO PATRICIA ESTEFANY'];
const AGENDAR = 'CONSULTARÁ - AGENDAR PARA RESPUESTA (INTERNO)';

const norm = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
const tiendaDeSede = (s) => { const x = norm(s); return x.includes('PIURA') ? 'REALZZA PIURA' : x.includes('LIMA') ? 'REALZZA LIMA' : 'REALZZA'; };
const pct = (a, b) => (b ? Math.round(a / b * 100) : null);
const finDeMes = (anio, mes) => new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);

/**
 * Días del mes de una tienda. `por[fecha]` = { reportes, controles, cierre (HH:MM o null), cierreTarde, otros }
 * estado: 'cuenta' · 'descanso' · 'sin' (sin actividad, sí cuenta) · 'hoy' · 'futuro' · 'feriado' (no se mide, ruge.FERIADOS)
 */
function diasDelMes({ anio, mes, hoy, por }) {
  const fin = finDeMes(anio, mes), out = [], descansos = new Set();
  let f = `${anio}-${String(mes).padStart(2, '0')}-01`;
  if (f < MEDIR_DESDE) f = MEDIR_DESDE;
  for (; f <= fin; f = ruge.sumarDias(f, 1)) {
    const d = por[f] || {};
    const activo = !!(d.reportes || d.controles || d.cierre || d.otros);
    let estado = f > hoy ? 'futuro' : ruge.FERIADOS.includes(f) ? 'feriado' : f === hoy ? 'hoy' : activo ? 'cuenta' : 'sin';
    if (estado === 'sin') {
      const semana = ruge.lunesDe(f);
      if (!descansos.has(semana)) { descansos.add(semana); estado = 'descanso'; }
    }
    out.push({ fecha: f, estado, reportes: d.reportes || 0, controles: d.controles || 0, cierre: d.cierre || null, aTiempo: !!d.cierre && !d.cierreTarde });
  }
  return out;
}

/** seguimiento[fecha] = Set(asesores anotados) · gestionaron[fecha] = Set(asesores con registros) */
function procesosDelMes({ dias, seguimiento, gestionaron, evaluaciones }) {
  const cuentan = dias.filter(d => d.estado === 'cuenta' || d.estado === 'sin');
  const n = cuentan.length, suma = (fn) => cuentan.reduce((a, d) => a + fn(d), 0);
  let segHecho = 0, segMeta = 0;
  for (const d of cuentan) if (d.fecha >= SEGUIMIENTO_DESDE) {
    const g = gestionaron[d.fecha] || new Set(), s = seguimiento[d.fecha] || new Set();
    segMeta += g.size; for (const a of g) if (s.has(a)) segHecho++;
  }
  const p = (k, hecho, meta) => ({ k, hecho, meta, pct: pct(hecho, meta) });
  const procesos = [
    p('evaluaciones', evaluaciones?.aTiempo || 0, evaluaciones?.esperados || 0),
    p('reportes', suma(d => Math.min(d.reportes, REPORTES_DIA)), REPORTES_DIA * n),
    p('cierre', suma(d => (d.aTiempo ? 1 : 0)), n),
    p('seguimiento', segHecho, segMeta),
    p('rellamadas', suma(d => Math.min(d.controles, META_RELLAMADAS)), META_RELLAMADAS * n),
  ];
  const con = procesos.filter(x => x.pct !== null);
  return { pct: con.length ? Math.round(con.reduce((a, x) => a + x.pct, 0) / con.length) : null, dias: n, procesos };
}

// ── Gestión del día por asesor, SIN la de agendamientos pasados (misma regla que la medición de
// Cierre de Gestión): si el último agendamiento que ese asesor hizo a ese cliente (DNI o celular),
// en un día anterior, estaba programado para antes de hoy, ese registro no suma a ninguna meta.
const digitos = (v) => String(v ?? '').replace(/\D/g, '');
const clavesCliente = (r) => {
  const dni = digitos(r.dni), cel = digitos(r.cel);
  return [dni.length >= 6 && /[1-9]/.test(dni) && `d${dni}`, cel.length >= 9 && /[1-9]/.test(cel) && `c${cel.slice(-9)}`].filter(Boolean);
};
const fechaIso = (v) => {
  const m = String(v ?? '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : /^\d{4}-\d{2}-\d{2}/.test(String(v ?? '')) ? String(v).slice(0, 10) : '';
};
/** registros: los de hoy · agendas: agendamientos de días anteriores, del más antiguo al más reciente. */
function contarGestion(registros, agendas, hoy) {
  const ultimo = new Map();
  for (const a of agendas) for (const k of clavesCliente(a)) ultimo.set(`${a.asesor}|${k}`, { ts: a.ts, limite: fechaIso(a.fecha) || a.ts.slice(0, 10) });
  const por = new Map();
  for (const r of registros) {
    const previo = clavesCliente(r).map(k => ultimo.get(`${r.asesor}|${k}`)).filter(Boolean).sort((a, b) => b.ts.localeCompare(a.ts))[0];
    if (previo && previo.limite < hoy) continue;
    if (!por.has(r.asesor)) por.set(r.asesor, { asesor: r.asesor, dnis: new Set(), agenda: 0, market: 0, kommo: 0 });
    const g = por.get(r.asesor), contacto = ['CONTACTO', 'NO CONTACTO'].includes(r.estado);
    if (String(r.motivo || '').trim() === AGENDAR) g.agenda++;
    if (!contacto) continue;
    if (r.fuente === 'G') g.dnis.add(digitos(r.dni) || `f${r.id}`);   // llamadas = 1 por DNI
    else if (['SI', 'SÍ'].includes(String(r.mp || '').trim().toUpperCase())) g.market++;
    else g.kommo++;
  }
  return [...por.values()].map(({ dnis, ...g }) => ({ ...g, llamadas: dnis.size }));
}
/** Gestión por asesor y día de un rango: misma regla que contarGestion, día por día.
 *  registros llevan `fecha` (YYYY-MM-DD); agendas, del más antiguo al más reciente. */
function gestionPorDia(registros, agendas, desde, hasta) {
  const porDia = new Map();
  for (const r of registros) if (r.fecha >= desde && r.fecha <= hasta) {
    if (!porDia.has(r.fecha)) porDia.set(r.fecha, []);
    porDia.get(r.fecha).push(r);
  }
  const out = [];
  for (const [fecha, regs] of [...porDia.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const previas = agendas.filter(a => a.ts.slice(0, 10) < fecha);
    for (const g of contarGestion(regs, previas, fecha)) out.push({ fecha, ...g });
  }
  return out;
}
async function gestionDeHoy(q, hoy) {
  const [y, m] = hoy.split('-').map(Number);
  const desde = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`;
  const TS = `to_char(marca_temporal, 'YYYY-MM-DD HH24:MI:SS') AS ts`;
  const [registros, agendas] = await Promise.all([
    q(`SELECT 'G' AS fuente, id, UPPER(TRIM(asesor_realzza)) AS asesor, dni_cliente AS dni, celular_gestionado AS cel, estado_gestion AS estado, motivo_interes AS motivo, NULL AS mp
         FROM gestion_realzza WHERE marca_temporal >= $1::date AND marca_temporal < $1::date + 1
       UNION ALL SELECT 'K', id, UPPER(TRIM(asesor)), dni_cliente, celular_gestionado, estado_gestion, motivo_interes, market_place
         FROM gestion_kommo WHERE UPPER(canal) = 'REALZZA' AND marca_temporal >= $1::date AND marca_temporal < $1::date + 1`, [hoy]),
    q(`SELECT UPPER(TRIM(asesor_realzza)) AS asesor, dni_cliente AS dni, celular_gestionado AS cel, fecha_interes_agendamiento::text AS fecha, ${TS}
         FROM gestion_realzza WHERE UPPER(TRIM(motivo_interes)) = $3 AND marca_temporal >= $1::date AND marca_temporal < $2::date
       UNION ALL SELECT UPPER(TRIM(asesor)), dni_cliente, celular_gestionado, fecha_interes_agend::text, ${TS}
         FROM gestion_kommo WHERE UPPER(canal) = 'REALZZA' AND UPPER(TRIM(motivo_interes)) = $3 AND marca_temporal >= $1::date AND marca_temporal < $2::date
       ORDER BY ts`, [desde, hoy, AGENDAR]),
  ]);
  // Publicaciones del día (la tabla se crea con la 1ª subida: si aún no existe, no hay ninguna).
  const pubs = await q(`SELECT fecha::text AS fecha, asesor, estado FROM publicaciones_mp WHERE fecha = $1::date`, [hoy]).catch(() => []);
  return pubmp.unirGestion(contarGestion(registros, agendas, hoy).map(g => ({ fecha: hoy, ...g })), pubmp.conteoPorDia(pubs));
}

/**
 * Reúne todo con consultas ligeras.
 *   jefes: async () => [{ usuario, nombre, tiendas }] · cumplimiento: async (anio, mes) => _ruge.cumplimiento
 *   motos: async (anio, mes) => [{ vendedor, motos }] o null si no se pudo leer
 */
async function cargarPanel({ query, jefes, cumplimiento, motos, ahora, anio, mes, usuario }) {
  const hoy = ahora.slice(0, 10), ayer = ruge.sumarDias(hoy, -1);
  const lunes = ruge.lunesDe(hoy), jueves = ruge.sumarDias(lunes, 3);
  const ini = `${anio}-${String(mes).padStart(2, '0')}-01`, fin = finDeMes(anio, mes);
  const RANGO = (c) => `((${c} >= $1::date AND ${c} < $2::date + 1) OR (${c} >= $3::date AND ${c} < $4::date + 1))`;
  const rango = [ini, fin, lunes < ayer ? lunes : ayer, hoy];
  const q = (sql, p = rango) => query(sql, p).then(r => r.rows).catch(e => { if (e.code === '42P01') return []; throw e; });

  const [listaJefes, capTodo, marcas, controles] = await Promise.all([
    jefes(),
    q(`SELECT vendedor, sede, supervisor, UPPER(TRIM(estado)) = 'ACTIVO' AS activo FROM cap_asesores WHERE sede ILIKE 'REALZZA%' ORDER BY id`, []),
    q(`SELECT to_char(fecha, 'YYYY-MM-DD') AS fecha, usuario, nombre, corte, item, to_char(marcado_en AT TIME ZONE 'America/Lima', 'HH24:MI') AS hora
         FROM cronograma_realzza_marcas WHERE hecho AND ${RANGO('fecha')}`),
    q(`SELECT to_char(marca_temporal, 'YYYY-MM-DD') AS fecha, registrado_por, asesor, COUNT(*)::int AS n
         FROM control_supervisor WHERE ${RANGO('marca_temporal')} GROUP BY 1, 2, 3`),
  ]);
  const fuera = new Set(FUERA_DEL_PANEL.map(norm));
  const cap = capTodo.filter(a => !fuera.has(norm(a.vendedor)));
  const [cierres, soporte, gestion] = await Promise.all([
    q(`SELECT to_char(fecha, 'YYYY-MM-DD') AS fecha, tienda, registrado_por, to_char(creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM-DD HH24:MI') AS creado
         FROM cierre_diario_realzza WHERE ${RANGO('fecha')}`),
    q(`SELECT DISTINCT to_char(fecha, 'YYYY-MM-DD') AS fecha, vendedor FROM eval_soporte WHERE ${RANGO('fecha')}`),
    gestionDeHoy(q, hoy),
  ]);
  // Quién gestionó cada día: solo hace falta cuando el seguimiento diario ya se mide.
  const trabajaron = fin < SEGUIMIENTO_DESDE ? [] : await q(`
    SELECT DISTINCT to_char(f, 'YYYY-MM-DD') AS fecha, asesor FROM (
      SELECT marca_temporal::date AS f, asesor_realzza AS asesor FROM gestion_realzza WHERE marca_temporal >= $1::date AND marca_temporal < $2::date + 1
      UNION SELECT marca_temporal::date, asesor FROM gestion_kommo WHERE UPPER(canal) = 'REALZZA' AND marca_temporal >= $1::date AND marca_temporal < $2::date + 1
    ) x`, [ini > SEGUIMIENTO_DESDE ? ini : SEGUIMIENTO_DESDE, fin]);
  const mesSemana = [+jueves.slice(0, 4), +jueves.slice(5, 7)];
  const cumplMes = await cumplimiento(anio, mes);
  const cumplSemana = mesSemana[0] === anio && mesSemana[1] === mes ? cumplMes : await cumplimiento(...mesSemana);
  const ventas = await motos(anio, mes);

  const tiendaDeAsesor = new Map(cap.map(a => [norm(a.vendedor), tiendaDeSede(a.sede)]));
  const tiendasDeJefe = new Map();
  for (const j of listaJefes) { tiendasDeJefe.set(`u:${j.usuario}`, j.tiendas); tiendasDeJefe.set(`n:${norm(j.nombre)}`, j.tiendas); }
  const gestionDe = new Map(gestion.map(g => [norm(g.asesor), g]));
  const motosDe = ventas && new Map(ventas.map(v => [norm(v.vendedor), v.motos]));
  const nombre = (v) => String(v || '').toUpperCase().replace(/\s+/g, ' ').trim();

  // Las motos son de la tienda aunque quien las vendió ya no esté: suman las de retirados (con su
  // tienda del CAP) y figuran aparte. La meta es solo del equipo activo.
  const motosTienda = (tienda, equipo, claves) => {
    const retirados = [...new Map(cap.filter(a => !a.activo && tiendaDeSede(a.sede) === tienda && !activosCap.has(norm(a.vendedor)))
      .map(a => [norm(a.vendedor), nombre(a.vendedor)])).entries()].filter(([k]) => !claves.has(k) && tiendaDeAsesor.get(k) === tienda && motosDe.get(k) > 0);
    const filas = [...equipo.map(([k, n]) => ({ asesor: n, motos: motosDe.get(k) || 0, retirado: false })),
      ...retirados.map(([k, n]) => ({ asesor: n, motos: motosDe.get(k), retirado: true }))]
      .sort((a, b) => b.motos - a.motos || a.asesor.localeCompare(b.asesor));
    return { total: filas.reduce((a, f) => a + f.motos, 0), meta: equipo.length * META_MOTOS, enMeta: filas.filter(f => f.motos >= META_MOTOS).length, porAsesor: filas };
  };
  const activosCap = new Set(cap.filter(a => a.activo).map(a => norm(a.vendedor)));

  const tiendas = ruge.TIENDAS.map(tienda => {
    const activos = cap.filter(a => a.activo && tiendaDeSede(a.sede) === tienda);
    const equipo = [...new Map(activos.map(a => [norm(a.vendedor), nombre(a.vendedor)])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const claves = new Set(equipo.map(([k]) => k));
    const esDe = (tiendasJefe) => (tiendasJefe || []).includes(tienda);

    const por = {}, dia = (f) => (por[f] ||= { reportes: 0, controles: 0, cierre: null, cierreTarde: false, otros: 0 });
    const hechos = new Map();   // fecha|corte|item: si dos jefes marcan lo mismo cuenta una vez
    for (const m of marcas) if (esDe(tiendasDeJefe.get(`u:${m.usuario}`))) {
      const k = `${m.fecha}|${m.corte}|${m.item}`, mio = m.usuario === usuario;
      if (!hechos.has(k)) dia(m.fecha).reportes++;
      if (!hechos.has(k) || mio) hechos.set(k, { corte: m.corte, item: m.item, hora: m.hora, quien: m.nombre || m.usuario, mio });
    }
    for (const c of controles) {
      const t = tiendasDeJefe.get(`n:${norm(c.registrado_por)}`);
      if (t?.length === 1 ? t[0] === tienda : tiendaDeAsesor.get(norm(c.asesor)) === tienda) dia(c.fecha).controles += c.n;
    }
    for (const c of cierres) if (c.tienda === tienda) {
      const d = dia(c.fecha);
      d.cierre = c.creado.slice(11); d.cierreQuien = c.registrado_por;
      d.cierreTarde = c.creado.slice(0, 10) > c.fecha || c.creado.slice(11) > HORA_CIERRE;
    }
    const seguimiento = {}, gestionaron = {};
    for (const s of soporte) if (tiendaDeAsesor.get(norm(s.vendedor)) === tienda) {
      (seguimiento[s.fecha] ||= new Set()).add(norm(s.vendedor)); dia(s.fecha).otros++;
    }
    for (const t of trabajaron) if (claves.has(norm(t.asesor))) (gestionaron[t.fecha] ||= new Set()).add(norm(t.asesor));

    const semanaRuge = cumplSemana.semanas.find(s => s.lunes === lunes);
    const semTienda = semanaRuge?.tiendas.find(t => t.tienda === tienda);
    const dias = diasDelMes({ anio, mes, hoy, por });
    const cierreDe = (f) => (por[f]?.cierre ? { hora: por[f].cierre, tarde: por[f].cierreTarde, quien: por[f].cierreQuien || null } : null);
    return {
      tienda, supervisor: nombre([...activos].reverse().find(a => String(a.supervisor || '').trim())?.supervisor),
      asesores: equipo.map(([k, n]) => {
        const g = gestionDe.get(k), ev = semTienda?.asesores.find(a => norm(a.vendedor) === k);
        return {
          asesor: n, llamadas: g?.llamadas || 0, agenda: g?.agenda || 0, market: g?.market || 0, kommo: g?.kommo || 0,
          publicaciones: g?.publicaciones || 0, publicacionesPend: g?.publicacionesPend || 0,
          evaluacion: ev?.estado || null, exclusion: ev?.exclusion?.motivo || null,
          seguimiento: Object.keys(seguimiento).filter(f => f >= lunes && f <= hoy && seguimiento[f].has(k)).sort(),
        };
      }),
      hoy: {
        marcas: [...hechos.entries()].filter(([k]) => k.startsWith(`${hoy}|`)).map(([, m]) => m),
        controles: por[hoy]?.controles || 0, cierre: cierreDe(hoy), cierreAyer: cierreDe(ayer),
      },
      semana: semTienda ? { esperados: semTienda.esperados, aTiempo: semTienda.aTiempo, faltan: semTienda.faltan, resultado: semTienda.resultado } : null,
      mes: {
        ...procesosDelMes({ dias, seguimiento, gestionaron, evaluaciones: cumplMes.resumen.find(r => r.tienda === tienda) }),
        calendario: dias,
        semanas: cumplMes.semanas.map(s => {
          const t = s.tiendas.find(x => x.tienda === tienda);
          return { lunes: s.lunes, sabado: s.sabado, dias: s.dias, cerrada: s.cerrada, prueba: s.prueba, aTiempo: t.aTiempo, esperados: t.esperados, resultado: t.resultado };
        }),
        motos: motosDe && motosTienda(tienda, equipo, claves),
      },
    };
  });
  return {
    hoy, ayer, hora: ahora.slice(11, 16), anio, mes, lunes, sabado: ruge.ultimoDia(lunes), diasSemana: ruge.diasSemana(lunes),
    prueba: lunes < ruge.SUPERVISION_DESDE, midiendo: lunes >= ruge.PRUEBA_DESDE, evaluacionesDesde: ruge.SUPERVISION_DESDE,
    metas: { ...METAS_GESTION, publicacionesDesde: pubmp.DESDE, rellamadas: META_RELLAMADAS, motos: META_MOTOS, reportes: REPORTES_DIA }, tiendas,
  };
}

module.exports = { FUERA_DEL_PANEL, contarGestion, gestionPorDia, AGENDAR, REPORTES_DIA, META_RELLAMADAS, MEDIR_DESDE, SEGUIMIENTO_DESDE, diasDelMes, procesosDelMes, cargarPanel };
