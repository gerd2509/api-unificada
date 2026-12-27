// Cargas que solo reemplazan los CV que cambiaron (services/_cambios.js): pura, sin BD.
const path = require('path');
const { normValor, cvsDistintos, cvsCambiados, selectNormalizado } = require(path.join(__dirname, '..', 'services', '_cambios'));

let mal = 0;
const ok = (n, c, x = '') => { if (!c) mal++; console.log(c ? 'OK ' : 'MAL', n, c ? '' : x); };
const T = ['int', 'int', 'num', 'date', 'text'];

ok('num a 2 decimales', normValor(12.5, 'num') === '12.50' && normValor('12.499', 'num') === '12.50');
ok('vacío = nulo', normValor('', 'num') === normValor(null, 'text'));
ok('-0 = 0', normValor(-0.001, 'num') === '0.00');

const guardadas = [['100', '1', '10.00', '2026-12-01', 'X'], ['100', '2', '10.00', '2027-01-01', 'X'], ['200', '1', '5.00', null, null]];
const tx = T.map(() => 'text');
// Mismo contenido en otro orden y con números sin formato → sin cambios.
let nuevas = [[100, 2, 10, '2027-01-01', 'X'], [100, 1, 10.0, '2026-12-01', 'X'], [200, 1, 5, '', null]];
ok('iguales en otro orden: nada que reemplazar', cvsDistintos(nuevas, guardadas, T, tx).size === 0,
  JSON.stringify([...cvsDistintos(nuevas, guardadas, T, tx)]));
// Un monto distinto en el CV 100.
nuevas = [[100, 1, 10, '2026-12-01', 'X'], [100, 2, 11, '2027-01-01', 'X'], [200, 1, 5, null, null]];
let d = cvsDistintos(nuevas, guardadas, T, tx);
ok('monto distinto: solo ese CV', d.size === 1 && d.has('100'), JSON.stringify([...d]));
// El CV 200 gana una cuota; aparece un CV nuevo 300.
nuevas = [[200, 1, 5, null, null], [200, 2, 5, null, null], [300, 1, 1, null, null]];
d = cvsDistintos(nuevas, guardadas, T, tx);
ok('fila extra y CV nuevo', d.size === 2 && d.has('200') && d.has('300'), JSON.stringify([...d]));

const sel = selectNormalizado(['codigo_cv', 'numero', 'capital', 'vencimiento', 'estado'], T);
ok('SQL normaliza num y fecha', /round\(capital, 2\)::text/.test(sel) && /to_char\(vencimiento, 'YYYY-MM-DD'\)/.test(sel), sel);

(async () => {
  // Cliente falso: devuelve lo guardado ya normalizado (como lo haría el SELECT).
  const consultas = [];
  const client = { async query(q, p) {
    consultas.push([q, p]);
    return { rows: guardadas.map(g => Object.fromEntries(g.map((v, j) => [`c${j}`, v]))) };
  } };
  const cols = ['codigo_cv', 'numero', 'capital', 'vencimiento', 'estado'];
  const c = await cvsCambiados(client, 'primeras_cuotas', cols, T,
    [[100, 1, 10, '2026-12-01', 'X'], [100, 2, 10, '2027-01-01', 'X'], [200, 1, 6, null, null]]);
  ok('cvsCambiados: solo el 200', c.size === 1 && c.has('200'), JSON.stringify([...c]));
  ok('una sola lectura por índice', consultas.length === 1 && /WHERE codigo_cv = ANY\(\$1::bigint\[\]\)/.test(consultas[0][0]));
  console.log(mal ? mal + ' FALLARON' : 'TODO OK');
  process.exit(mal ? 1 : 0);
})();
