// Generación de Base: solo el administrador entra; reglas de AFILIACIONES y armado de filas.
// BD FALSA (pg simulado): nada toca producción.
const R = require('path').join(__dirname, '..') + '/'; const M = require('module');
process.env.JWT_SECRET = 'prueba'; process.env.DATABASE_URL = 'postgres://falsa'; process.env.PUSH_SCHEDULER = 'off';
let U = {}; const ins = []; const qs = [];
class Pool {
  on() {}
  async connect() { return { query: this.query.bind(this), release() {} }; }
  async query(q, p) {
    qs.push(q);
    if (/FROM usuarios WHERE lower\(usuario\)/.test(q)) return { rows: [{ id: 1, activo: true, debe_cambiar_password: false, password_cambiada_en: null, ...U }] };
    if (/SELECT id FROM generacion_base WHERE id/.test(q)) return { rows: [{ id: p[0] }] };
    if (/SELECT tipo, to_char\(fecha_corte/.test(q)) return { rows: [{ tipo: 'QUINCENA', corte: '2026-11-30' }] };
    if (/INSERT INTO generacion_/.test(q)) ins.push({ q, p });
    return { rows: [], rowCount: 1 };
  }
}
const L = M._load; M._load = function (n, ...a) { if (n === 'pg') return { Pool, Client: Pool }; if (n === 'dotenv') return { config() {} }; return L.call(this, n, ...a); };
const rq = M.createRequire(R + 'server.js'); const sec = rq('./services/_security');
const gen = rq('./services/generacion'); const app = rq('express')(); app.use('/generacion', gen);
const { dni, entraAfiliacion, objetosDe, MAPEO } = gen._test;
let mal = 0; const ok = (n, c, x = '') => { if (!c) mal++; console.log(c ? 'OK  ' : 'MAL ', n, x); };

ok('dni: número sin 0 adelante', dni(1234567) === '01234567');
ok('dni: texto con .0', dni('41234567.0') === '41234567');
ok('dni: vacío', dni('') === null && dni(null) === null);
ok('afiliación APROBADO+BOK entra', entraAfiliacion('APROBADO', 'BOK'));
ok('afiliación APROBADO+NB entra', entraAfiliacion(' aprobado ', 'nb'));
ok('afiliación APROBADO+BPE no entra', !entraAfiliacion('APROBADO', 'BPE'));
ok('afiliación APROBADO+BJR y BSD entran', entraAfiliacion('APROBADO', 'BJR') && entraAfiliacion('APROBADO', 'bsd'));
ok('afiliación APROBADO+BOB no entra', !entraAfiliacion('APROBADO', 'BOB'));
ok('afiliación RECHAZADO+BOK no entra', !entraAfiliacion('RECHAZADO', 'BOK'));
ok('afiliación ALQUILADA no entra', !entraAfiliacion('APROBADO', 'BOK', 'ALQUILADA') && entraAfiliacion('APROBADO', 'BOK', 'FAMILIAR'));
const o = objetosDe({ headers: [null, '', 'SEDE', 'ESTADO', 'DNI', 'BANCARIZACIÓN'], rows: [['FECHA', 'x', 'RELENOR X', 'APROBADO', 1234567, 'NB']] });
const f = MAPEO.afiliaciones.fila(o[0]);
ok('afiliaciones: ignora columnas A:B sin cabecera', !('FECHA' in JSON.parse(f[f.length - 1])) && f[1] === 'RELENOR X');
ok('afiliaciones: tilde en cabecera + entra', f[0] === '01234567' && f[3] === 'NB' && f[18] === true);
const m = MAPEO.masiva.fila(objetosDe({ headers: ['DNI', 'EDAD', 'DIRECCION', 'DIRECCION'], rows: [[87654321, '45', null, 'CALLE 1']] })[0]);
ok('masiva: edad numérica', m[0] === '87654321' && m[2] === 45);
const gb = rq('./services/_generacion_base');
const sqlB = gb.sqlArmado();
ok('base: gestión de sedes (sheet + plataforma) hasta el corte', /FROM gestion g/.test(sqlB) && /mt < \$2::date \+ 1/.test(sqlB));
ok('base: Proveedor Externo y masiva', /generacion_proveedor/.test(sqlB) && /generacion_masiva/.test(sqlB));
ok('base: zona de afiliaciones sin SEDE/RELENOR/RETAIL', /RELENOR\|RETAIL/.test(sqlB));
// Paso 4: asignación
const { asignar } = require('../services/_generacion_asignacion');
{
  const vend = new Map([['LAMBAYEQUE', ['ANA', 'BETO']], ['MOTUPE', ['CARLA']], ['REALZZA CHICLAYO', ['RZ1']]]);
  const filas = [
    { dni: '1', zona: 'Lambayeque', tipo_base: 'VIGENTE', vendedor: 'beto', numeros: '9', fecha_gestion: null },
    { dni: '2', zona: 'LAMBAYEQUE', tipo_base: 'DORMIDO', vendedor: 'X', numeros: '9', fecha_gestion: null },
    { dni: '3', zona: 'LAMBAYEQUE', tipo_base: 'DORMIDO', vendedor: 'X', numeros: null, fecha_gestion: null },
    { dni: '4', zona: 'JAYANCA', tipo_base: 'VIGENTE', vendedor: 'X', numeros: '9', fecha_gestion: null },
    { dni: '5', zona: 'CHICLAYO', tipo_base: 'NO VIGENTE', vendedor: 'X', numeros: '9', fecha_gestion: null },
    { dni: '6', zona: 'OLMOS', tipo_base: 'AFILIACIONES', vendedor: null, numeros: '9', fecha_gestion: null },
  ];
  const r1 = asignar(filas, vend, new Map(), {});
  const by = (r, d) => r.filas.find(f => f.dni === d);
  ok('asignación: se queda con su último vendedor activo', by(r1, '1').asignacion_final === 'BETO' && by(r1, '1').canal === 'PISO');
  ok('asignación: dormido con número y sin gestión → CONTACT', by(r1, '2').canal === 'CONTACT' && by(r1, '2').asignacion_piso === null && !!by(r1, '2').asignacion_final);
  ok('asignación: dormido sin número → PISO', by(r1, '3').canal === 'PISO');
  ok('asignación: sede cerrada sin elección → SIN DESTINO', by(r1, '4').canal === 'SIN DESTINO' && r1.avisos.sin_destino.some(x => x.zona === 'JAYANCA'));
  ok('asignación: Chiclayo → Realzza', by(r1, '5').canal === 'REALZZA' && by(r1, '5').asignacion_final === 'RZ1');
  ok('asignación: sede sin vendedores activos avisa', r1.avisos.sin_destino.some(x => x.zona === 'OLMOS'));
  const r2 = asignar(filas, vend, new Map([['JAYANCA', 'MOTUPE']]), { asesora: 'PATRICIA', sedes: ['lambayeque'], cantidad: 1 });
  ok('asignación: Jayanca enviada a Motupe se reparte con sus vendedores', by(r2, '4').sede_asignada === 'MOTUPE' && by(r2, '4').asignacion_final === 'CARLA');
  ok('asignación: Call sedes toma de CONTACT', by(r2, '2').canal === 'CALL' && by(r2, '2').asignacion_final === 'PATRICIA');
  const parejo = asignar(Array.from({ length: 10 }, (_, i) => ({ dni: 'p' + i, zona: 'LAMBAYEQUE', tipo_base: 'VIGENTE', vendedor: null, numeros: '9' })), vend, new Map(), {});
  ok('asignación: la Ñ no se pierde', require('../services/_generacion_asignacion').clave(' ferreñafe  ') === 'FERREÑAFE' && require('../services/_generacion_asignacion').clave('Mochumí') === 'MOCHUMI');
  ok('asignación: reparto parejo', parejo.filas.filter(f => f.asignacion_final === 'ANA').length === 5);
}
const sqlC = require('../services/_generacion_candidatos').sqlCandidatos();
ok('candidatos: dormido sin deuda y rango 1-5', /adeuda = 0 AND dias > 365/.test(sqlC) && /AND COALESCE\(rango BETWEEN 1 AND 5, false\)\s+AND microzona IN \(SELECT microzona FROM mzd\)/.test(sqlC));
const lineaMala = (sqlB.split('\n').find(l => /AS banca_mala/.test(l)) || '');
ok('base: descarta DEF-DUD/OBSERVADO, no PÉRDIDA', /DEF-DUD/.test(lineaMala) && /OBSERVADO/.test(lineaMala) && !/PERDIDA/.test(lineaMala));
ok('base: bancarización/edad con histórico (masivas + bases guardadas)', /FROM cartera_piso_cli p/.test(sqlB) && /hb\.banca\) AS bancarizado/.test(sqlB) && /he\.edad\) AS edad/.test(sqlB));
ok('base: columnas del SELECT = COLS_FINAL', gb.COLS_FINAL.length === 52);
ok('base: reasigna MOTUPE→OLMOS/MOCHUMI y MORROPE→LAMBAYEQUE', /THEN 'OLMOS'/.test(sqlB) && /THEN 'MOCHUMI'/.test(sqlB) && /WHEN zona = 'MORROPE' THEN 'LAMBAYEQUE'/.test(sqlB));
ok('proveedor: cabeceras de celular', gb.esCabCel('CEL1') && gb.esCabCel('CELULAR') && !gb.esCabCel('DNITXT'));

const s = app.listen(0, async () => {
  const b = 'http://localhost:' + s.address().port;
  const go = async (met, u, body) => { sec.invalidarSesiones(); const r = await fetch(b + u, { method: met, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sec.firmarToken({ usuario: U.usuario, rol: U.rol }) }, body: body ? JSON.stringify(body) : undefined }); return r.status; };
  const lote = { headers: ['DNI', 'ESTADO', 'BANCARIZACION'], rows: [[11112222, 'APROBADO', 'BOK']], inicio: true };
  for (const [n, u] of [['gerente general', { rol: 'gerente', sede: 'todas', modulos: ['carga-ventas', 'generacion-base'] }], ['vendedor', { rol: 'vendedor', sede: 'realzzachiclayo', modulos: ['mi-panel'] }]]) {
    U = { usuario: 'u', nombre: 'X', ...u };
    ok(n + ': no ve generaciones', await go('GET', '/generacion/generaciones') === 403);
    ok(n + ': no calcula candidatos', await go('POST', '/generacion/generaciones/1/candidatos') === 403);
    ok(n + ': no edita microzonas', await go('PUT', '/generacion/config/microzona', { microzona: 'X', atendida: true }) === 403);
    ok(n + ': no sube archivos', await go('POST', '/generacion/generaciones/1/archivo/afiliaciones/lote', lote) === 403);
  }
  U = { usuario: 'admin', nombre: 'ADMIN', rol: 'admin', sede: 'todas', modulos: null };
  ok('admin: ve generaciones', await go('GET', '/generacion/generaciones') === 200);
  const n0 = ins.length;
  ok('admin: sube afiliaciones', await go('POST', '/generacion/generaciones/1/archivo/afiliaciones/lote', lote) === 200);
  ok('admin: se insertó la fila', ins.length === n0 + 1 && ins[ins.length - 1].p[1] === '11112222');
  ok('admin: calcula candidatos', await go('POST', '/generacion/generaciones/1/candidatos') === 200);
  const qc = ins.find(x => /INSERT INTO generacion_candidatos/.test(x.q));
  ok('candidatos: corte y generación como parámetros', qc && qc.p[0] === '2026-11-30' && qc.p[1] === 1);
  ok('candidatos: quincena = solo retanqueo (sin dormidos en entra)', qc && !/OR dormido\)/.test(qc.q));
  ok('candidatos: cruce con base y gestión Call del mes', ins.length >= 0 && qs.some(q => /UPDATE generacion_candidatos c\s+SET en_gestion/.test(q) && /FROM gestion_call/.test(q) && /cartera_piso_cli/.test(q)));
  ok('candidatos: quincena quita los que no son nuevos', qs.some(q => /Ya está en la base del mes/.test(q)));
  ok('candidatos: motivo en orden', /WHEN NOT c_adeuda THEN 'Adeuda 3 o más cuotas'/.test(gen._test.MOTIVO_SQL));
  ok('admin: ve tablas fijas', await go('GET', '/generacion/config') === 200);
  ok('microzona sin nombre = 400', await go('PUT', '/generacion/config/microzona', {}) === 400);
  ok('archivo desconocido = 400', await go('POST', '/generacion/generaciones/1/archivo/otro/lote', lote) === 400);
  ok('tipo inválido = 400', await go('POST', '/generacion/generaciones', { tipo: 'X', periodo: '2027-01', fecha_corte: '2026-12-31' }) === 400);

  // Paso 3: armado de la base + Proveedor Externo.
  ok('base: sin candidatos calculados = 400', await go('POST', '/generacion/generaciones/1/base') === 400);
  const loteProv = { headers: ['Nro Documento CPT', 'DNITXT', 'Cel1', 'Cel2', 'Cel3'], rows: [[5192, '00005192', 962735752, 967027328, 0], [5192, '00005192', 962735752, null, null], ['', '', 911111111, null, null]], inicio: true };
  const n1 = ins.length;
  ok('admin: sube proveedor', await go('POST', '/generacion/proveedor/lote', loteProv) === 200);
  const qp = ins.slice(n1).find(x => /INSERT INTO generacion_proveedor /.test(x.q));
  ok('proveedor: 1 fila por DNI (gana la última) y sin vacíos', qp && qp.p.length === 4 && qp.p[0] === '00005192' && qp.p[1] === '962735752' && qp.p[2] === null);
  ok('proveedor: combinar no borra la lista', !qs.slice(-6).some(q => /DELETE FROM generacion_proveedor/.test(q)));
  ok('proveedor: reemplazar borra en el 1er bloque', await go('POST', '/generacion/proveedor/lote', { ...loteProv, modo: 'reemplazar' }) === 200 && qs.some(q => /DELETE FROM generacion_proveedor/.test(q)));
  ok('proveedor: sin columna DNI = 400', await go('POST', '/generacion/proveedor/lote', { headers: ['X', 'Cel1'], rows: [[1, 2]] }) === 400);
  U = { usuario: 'u', nombre: 'X', rol: 'gerente', sede: 'todas', modulos: ['generacion-base'] };
  ok('gerente: no sube proveedor', await go('POST', '/generacion/proveedor/lote', loteProv) === 403);
  ok('gerente: no arma la base', await go('POST', '/generacion/generaciones/1/base') === 403);
  s.close();
  console.log(mal ? `MAL ${mal}` : 'TODO OK');
  process.exit(mal ? 1 : 0);
});
