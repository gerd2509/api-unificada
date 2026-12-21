// Semana de evaluación Realzza con feriado (25-dic y 1-ene): sin ese día y hasta el domingo. Solo cálculo.
const R = require('path').join(__dirname, '..') + '/';
const ruge = require(R + 'services/_ruge.js');
let mal = 0;
const ok = (cond, txt) => { console.log((cond ? 'ok  ' : 'MAL ') + txt); if (!cond) mal++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

ok(eq(ruge.diasSemana('2026-12-21'), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-26', '2026-12-27']), 'semana 21-dic: sin el 25, hasta el domingo 27');
ok(ruge.ultimoDia('2026-12-21') === '2026-12-27', 'semana 21-dic vence el domingo 27');
ok(eq(ruge.diasSemana('2026-12-28'), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-02', '2027-01-03']), 'semana 28-dic: sin el 1-ene, hasta el domingo 3');
ok(ruge.ultimoDia('2026-12-28') === '2027-01-03', 'semana 28-dic vence el domingo 3-ene');
ok(eq(ruge.diasSemana('2027-01-04'), ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09']), 'semana normal: lunes a sábado');
ok(ruge.ultimoDia('2027-01-04') === '2027-01-09', 'semana normal vence el sábado');

const equipo = [{ semana: '2026-12-21', vendedor: 'A', tienda: 'REALZZA', supervisor: 'S' }, { semana: '2026-12-21', vendedor: 'B', tienda: 'REALZZA', supervisor: 'S' }];
const notas = [{ semana: '2026-12-21', vendedor: 'A', tienda: 'REALZZA', creado: '2026-12-27', nota: 4 }];
const dom = ruge.cumplimiento({ anio: 2026, mes: 12, hoy: '2026-12-27', equipo, notas, exclusiones: [] }).semanas[0];
ok(dom.sabado === '2026-12-27' && !dom.cerrada, 'el domingo 27 la semana sigue abierta');
ok(dom.tiendas[0].asesores.find(a => a.vendedor === 'A').estado === 'a_tiempo', 'nota del domingo 27 cuenta a tiempo');
ok(dom.tiendas[0].asesores.find(a => a.vendedor === 'B').estado === 'pendiente', 'el que falta sigue pendiente el domingo');
const lun = ruge.cumplimiento({ anio: 2026, mes: 12, hoy: '2026-12-28', equipo, notas, exclusiones: [] }).semanas.find(s => s.lunes === '2026-12-21');
ok(lun.cerrada && lun.tiendas[0].asesores.find(a => a.vendedor === 'B').estado === 'falta', 'el lunes 28 se cierra y el que no se evaluó queda en falta');

console.log(mal ? `FALLARON ${mal}` : 'TODO OK');
