// Publicaciones en Market Place (services/_publicaciones.js): reglas puras, sin BD.
const path = require('path');
const p = require(path.join(__dirname, '..', 'services', '_publicaciones'));

let mal = 0;
const ok = (n, c, x = '') => { if (!c) mal++; console.log(c ? 'OK ' : 'MAL', n, c ? '' : x); };
const { PEND, OK: VAL, MAL: NOV } = p.ESTADOS;

ok('cupo: 0 y 1 subidas puede', !p.puedeSubir([]).error && !p.puedeSubir([{ estado: PEND }]).error);
ok('cupo: 2 activas no puede', !!p.puedeSubir([{ estado: PEND }, { estado: VAL }]).error);
ok('cupo: una no válida libera el cupo', !p.puedeSubir([{ estado: VAL }, { estado: NOV }]).error);

const r = { id: 1, fecha: '2027-01-04', asesor: 'A', estado: PEND };
ok('validar', p.revision(r, { ok: true }, '2027-01-04 18:00:00', 'JEFE').set.estado === VAL);
ok('no válida exige motivo', !!p.revision(r, { ok: false }, 'x', 'J').error);
ok('no válida con motivo', p.revision(r, { ok: false, motivo: p.MOTIVOS[0] }, 'x', 'J').set.motivo === p.MOTIVOS[0]);
ok('deshacer vuelve a pendiente', p.revision(r, { deshacer: true }, 'x', 'J').set.estado === PEND);
ok('no existe', !!p.revision(null, { ok: true }).error);

ok('a tiempo: revisada el mismo día', p.aFila({ ...r, estado: VAL, revisado_en: '2027-01-04 20:00' }, '2027-01-05').tardia === false);
ok('atención tardía: revisada otro día', p.aFila({ ...r, estado: VAL, revisado_en: '2027-01-05 09:00' }, '2027-01-05').tardia === true);
ok('pendiente de ayer = vencida', p.aFila(r, '2027-01-05').vencida === true && p.aFila(r, '2027-01-04').vencida === false);

const c = p.conteoPorDia([
  { fecha: '2027-01-04', asesor: 'A', estado: VAL }, { fecha: '2027-01-04', asesor: 'A', estado: VAL },
  { fecha: '2027-01-04', asesor: 'A', estado: VAL }, { fecha: '2027-01-04', asesor: 'B', estado: PEND },
  { fecha: '2027-01-04', asesor: 'B', estado: NOV }, { fecha: '2027-01-05', asesor: 'A', estado: VAL },
]);
const de = (f, a) => c.find(x => x.fecha === f && x.asesor === a);
ok('tope 2 válidas por día', de('2027-01-04', 'A').publicaciones === 2);
ok('pendiente no cuenta como válida', de('2027-01-04', 'B').publicaciones === 0 && de('2027-01-04', 'B').publicacionesPend === 1);
ok('la tardía igual cuenta', de('2027-01-05', 'A').publicaciones === 1);

const u = p.unirGestion([{ fecha: '2027-01-04', asesor: 'A', llamadas: 30, agenda: 5, market: 5, kommo: 2 }], c);
ok('une con la gestión del día', u.find(x => x.asesor === 'A' && x.fecha === '2027-01-04').publicaciones === 2
  && u.find(x => x.asesor === 'A' && x.fecha === '2027-01-04').llamadas === 30);
ok('día solo con publicaciones', u.find(x => x.asesor === 'B').llamadas === 0 && u.length === 3, JSON.stringify(u));

const eq = p.resumenDia([{ asesor: 'A', tienda: 'REALZZA' }, { asesor: 'C', tienda: 'REALZZA' }],
  [{ asesor: 'A', estado: VAL }, { asesor: 'A', estado: NOV }]);
ok('resumen del equipo', eq[0].validas === 1 && eq[0].rechazadas === 1 && eq[0].subidas === 1 && eq[1].subidas === 0);
ok('enlace', p.esEnlace('https://www.facebook.com/marketplace/item/123') && !p.esEnlace('javascript:alert(1)'));
ok('tienda', p.tiendaDeSede('Realzza Piura') === 'REALZZA PIURA' && p.tiendaDeSede('REALZZA CHICLAYO') === 'REALZZA');

console.log(mal ? mal + ' FALLARON' : 'TODO OK');
process.exit(mal ? 1 : 0);
