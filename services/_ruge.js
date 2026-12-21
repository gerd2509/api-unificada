// ─────────────────────────────────────────────────────────────────────────────
// Cumplimiento de los supervisores: cada semana deben evaluar a TODO su equipo, de lunes a
// sábado de ESA misma semana (no de la anterior); si hay feriado, hasta el domingo. Solo cálculo, sin BD, para poder probarlo.
//   · Vale la fecha en que se guardó por primera vez: corregir la nota después no la cambia.
//   · 100 % = cumplió · 80 % o más = parcial · menos = no cumplió. Los 3 días son una guía.
//   · No cuentan los asesores marcados como excluidos (vacaciones, descanso médico, ingreso reciente).
// ─────────────────────────────────────────────────────────────────────────────
const SUPERVISION_DESDE = '2027-01-04';   // primera semana que cuenta
const PRUEBA_DESDE = '2026-12-21';        // semanas de práctica: se ven, pero no suman
const MOTIVOS_EXCLUSION = ['VACACIONES', 'DESCANSO MÉDICO', 'INGRESO RECIENTE'];
const VARS = ['conocimiento', 'financiamiento', 'cierre', 'objeciones', 'embudo'];
const TIENDAS = ['REALZZA', 'REALZZA PIURA', 'REALZZA LIMA'];

const sumarDias = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const lunesDe = (iso) => sumarDias(iso, -((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7));
/**
 * Feriados que no se cuentan en la semana de evaluación. Si uno cae de lunes a sábado,
 * ese día se quita y la semana se extiende hasta el domingo (sigue teniendo 6 días).
 */
const FERIADOS = ['2026-12-25', '2027-01-01'];
/** Días que cuentan en la semana que empieza en `lunes` (lunes a sábado; con feriado, hasta el domingo). */
function diasSemana(lunes) {
  const dias = [0, 1, 2, 3, 4, 5].map(i => sumarDias(lunes, i)).filter(d => !FERIADOS.includes(d));
  if (dias.length < 6) dias.push(sumarDias(lunes, 6));
  return dias;
}
/** Último día para evaluar la semana: el sábado, o el domingo si la semana tiene feriado. */
const ultimoDia = (lunes) => diasSemana(lunes).at(-1);
const clave = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();

/** Lunes de las semanas del mes (la semana es del mes en que cae su jueves), ya empezadas. */
function semanasDelMes(anio, mes, hoy) {
  const pref = `${anio}-${String(mes).padStart(2, '0')}`;
  const out = [];
  for (let l = lunesDe(`${pref}-01`), i = 0; i < 6; i++, l = sumarDias(l, 7)) {
    if (sumarDias(l, 3).startsWith(pref) && l >= PRUEBA_DESDE && l <= hoy) out.push(l);
  }
  return out;
}

const pct = (a, b) => (b ? Math.round(a / b * 1000) / 10 : null);
const resultadoDe = (aTiempo, esperados) =>
  (!esperados ? 'sin_equipo' : aTiempo >= esperados ? 'cumplio' : aTiempo / esperados >= 0.8 ? 'parcial' : 'no_cumplio');

/**
 * equipo:     [{ semana, vendedor, tienda, supervisor }]
 * notas:      [{ semana, vendedor, tienda, creado (aaaa-mm-dd, Lima), nota, evaluador, ...VARS }]
 * exclusiones:[{ id, semana, vendedor, tienda, motivo, registrado_por }]
 */
function cumplimiento({ anio, mes, hoy, equipo, notas, exclusiones }) {
  const semanas = semanasDelMes(anio, mes, hoy).map(lunes => {
    const sabado = ultimoDia(lunes);   // último día de la semana (domingo si hubo feriado)
    const cerrada = hoy > sabado;
    const tiendas = TIENDAS.map(tienda => {
      const gente = new Map();
      let supervisor = '';
      for (const e of equipo) if (e.semana === lunes && e.tienda === tienda) {
        gente.set(clave(e.vendedor), { vendedor: e.vendedor });
        if (e.supervisor) supervisor = e.supervisor;
      }
      // Quien fue evaluado esa semana cuenta aunque después haya salido del equipo.
      for (const n of notas) if (n.semana === lunes && n.tienda === tienda) {
        const k = clave(n.vendedor);
        gente.set(k, { ...(gente.get(k) || { vendedor: n.vendedor }), ev: n });
      }
      const asesores = [...gente.entries()].map(([k, g]) => {
        const ex = exclusiones.find(x => x.semana === lunes && clave(x.vendedor) === k);
        const aTiempo = !!g.ev && g.ev.creado <= sabado;
        const estado = g.ev && aTiempo ? 'a_tiempo' : ex ? 'excluido' : g.ev ? 'tarde' : cerrada ? 'falta' : 'pendiente';
        return {
          vendedor: g.vendedor, estado, fecha: g.ev?.creado || null, evaluador: g.ev?.evaluador || null, nota: g.ev?.nota ?? null,
          ...Object.fromEntries(VARS.map(v => [v, g.ev?.[v] ?? null])),
          exclusion: ex ? { id: ex.id, motivo: ex.motivo, registrado_por: ex.registrado_por } : null,
        };
      }).sort((a, b) => a.vendedor.localeCompare(b.vendedor));
      const cuenta = (...es) => asesores.filter(a => es.includes(a.estado)).length;
      const aTiempo = cuenta('a_tiempo'), esperados = asesores.length - cuenta('excluido');
      return {
        tienda, supervisor, esperados, aTiempo, tarde: cuenta('tarde'), faltan: cuenta('falta', 'pendiente'), excluidos: cuenta('excluido'),
        pct: pct(aTiempo, esperados),
        resultado: cerrada ? resultadoDe(aTiempo, esperados) : (esperados && aTiempo >= esperados ? 'cumplio' : 'en_curso'),
        dias: [...new Set(asesores.filter(a => a.estado === 'a_tiempo').map(a => a.fecha))].sort(),
        asesores,
      };
    });
    return { lunes, sabado, dias: diasSemana(lunes), cerrada, prueba: lunes < SUPERVISION_DESDE, tiendas };
  });
  // Resumen del mes: solo semanas cerradas que ya cuentan.
  const cerradas = semanas.filter(s => s.cerrada && !s.prueba);
  const resumen = TIENDAS.map(tienda => {
    const ts = cerradas.map(s => s.tiendas.find(t => t.tienda === tienda)).filter(t => t.esperados);
    const suma = (k) => ts.reduce((a, t) => a + t[k], 0);
    const ult = [...semanas].reverse().map(s => s.tiendas.find(t => t.tienda === tienda)).find(t => t.supervisor);
    return {
      tienda, supervisor: ult?.supervisor || '', semanas: ts.length,
      cumplidas: ts.filter(t => t.resultado === 'cumplio').length,
      parciales: ts.filter(t => t.resultado === 'parcial').length,
      noCumplidas: ts.filter(t => t.resultado === 'no_cumplio').length,
      esperados: suma('esperados'), aTiempo: suma('aTiempo'), tarde: suma('tarde'), faltan: suma('faltan'),
      pct: pct(suma('aTiempo'), suma('esperados')),
    };
  });
  return { anio, mes, hoy, desde: SUPERVISION_DESDE, semanas, resumen };
}

/** Recorta la respuesta a las tiendas del usuario. */
const soloTiendas = (d, ok) => ({
  ...d, semanas: d.semanas.map(s => ({ ...s, tiendas: s.tiendas.filter(t => ok(t.tienda)) })), resumen: d.resumen.filter(t => ok(t.tienda)),
});

module.exports = { SUPERVISION_DESDE, PRUEBA_DESDE, MOTIVOS_EXCLUSION, TIENDAS, FERIADOS, sumarDias, lunesDe, diasSemana, ultimoDia, semanasDelMes, cumplimiento, soloTiendas };
