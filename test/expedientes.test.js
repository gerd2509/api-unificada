// Expedientes de motos: plazos, orden de los pasos, documentos y quién puede marcar/verificar.
const R = require('path').join(__dirname, '..') + '/'; const M = require('module');
process.env.JWT_SECRET = 'prueba'; process.env.DATABASE_URL = 'postgres://falsa'; process.env.PUSH_SCHEDULER = 'off';
let mal = 0; const ok = (n, c, x = '') => { if (!c) mal++; console.log(c ? 'OK  ' : 'MAL ', n, x); };
const X = require('../services/_expedientes');

// ── Lógica ──
const base = { codigo_cv: 1, fecha_cv: '2026-12-20', vendedor: 'A', sede: 'SEDE REALZZA STORE', cuota_inicial: '0', docs: {} };
let e = X.estadoDe(base, '2026-12-23');
ok('paso 1 a tiempo el día 3', e.paso === 1 && !e.atrasado && e.vence === '2026-12-23');
e = X.estadoDe(base, '2026-12-25');
ok('paso 1 atrasado 2 días', e.atrasado && e.diasAtraso === 2);
e = X.estadoDe({ ...base, banc_en: '2026-12-21 10:00' }, '2026-12-25');
ok('paso 2: el plazo sigue contando desde la venta', e.paso === 2 && e.vence === '2026-12-23' && e.diasAtraso === 2);
e = X.estadoDe({ ...base, banc_en: '2026-12-21', docs_en: '2026-12-22' }, '2026-12-24');
ok('paso 3 también vence a los 3 días de la venta', e.paso === 3 && e.atrasado && e.vence === '2026-12-23');
e = X.estadoDe({ ...base, banc_en: '2026-12-21', docs_en: '2026-12-22', inmat_en: '2026-12-22' }, '2026-12-23');
ok('todo dentro de los 3 días = a tiempo', e.paso === 4 && !e.atrasado);
e = X.estadoDe({ ...base, banc_en: 'a', docs_en: 'b', inmat_en: 'c', entregado_en: '2026-12-29' }, '2026-12-30');
ok('entregado no queda atrasado', e.paso === 5 && !e.atrasado && e.vence === null);
ok('inicio 2-ene-2027 para todos, admin incluido (desde cero)', X.DESDE === '2027-01-02' && X.DESDE_VISTA_PREVIA === X.DESDE);
ok('documentos: sin inicial y no casado = 7', X.documentosDe(base).length === 7);
ok('documentos: con inicial y casado = 9', X.documentosDe({ ...base, cuota_inicial: '1500', casado: true }).length === 9);
ok('orden: docs antes de bancarización = error', !!X.cambioDelAsesor(base, { paso: 'docs', hecho: true }, 'T').error);
ok('desmarcar paso con el siguiente hecho = error', !!X.cambioDelAsesor({ ...base, banc_en: 'a', docs_en: 'b' }, { paso: 'banc', hecho: false }, 'T').error);
ok('marcar bancarización guarda la hora', X.cambioDelAsesor(base, { paso: 'banc', hecho: true }, 'T').set.banc_en === 'T');
const listo = { ...base, banc_en: 'a', docs_en: 'b', inmat_en: 'c', casado: false,
  docs: { carta_poder: true, boleta_venta: true, dni_cliente: true, bancarizacion: true, foto_moto: true } };
ok('entregar con un documento faltante = error', /Foto del chasis/.test(X.cambioDelAsesor(listo, { entregar: true }, 'T').error || ''));
ok('entregar completo', X.cambioDelAsesor({ ...listo, docs: { ...listo.docs, foto_chasis: true } }, { entregar: true }, 'T').set.entregado_en === 'T');
ok('entregar sin decir si es casado = error', !!X.cambioDelAsesor({ ...listo, casado: null, docs: { ...listo.docs, foto_chasis: true } }, { entregar: true }, 'T').error);
ok('no se edita lo entregado', !!X.cambioDelAsesor({ ...listo, entregado_en: 'x' }, { doc: 'foto_moto', ok: false }, 'T').error);
ok('jefe no verifica lo no entregado', !!X.cambioDelJefe(base, { ok: true }, 'T', 'J').error);
const nota = X.cambioDelJefe(base, { ok: false, observacion: 'Pide la bancarización hoy' }, 'T', 'J').set;
ok('atrasado: el jefe deja una nota sin tocar los pasos', nota && nota.observacion === 'Pide la bancarización hoy' && !('entregado_en' in nota) && !('verificado_en' in nota));
ok('atrasado: nota vacía = error', !!X.cambioDelJefe(base, { ok: false }, 'T', 'J').error);
const obs = X.cambioDelJefe({ ...listo, entregado_en: 'x' }, { ok: false, observacion: 'Falta firma' }, 'T', 'J').set;
ok('observar devuelve al asesor', obs.entregado_en === null && obs.observacion === 'Falta firma');
ok('observar sin texto = error', !!X.cambioDelJefe({ ...listo, entregado_en: 'x' }, { ok: false }, 'T', 'J').error);
const res = X.resumenPorVendedor([X.aFila(base, '2026-12-25'), X.aFila({ ...listo, entregado_en: 'x', verificado_en: 'y' }, '2026-12-25')]);
ok('resumen por vendedor', res[0].motos === 2 && res[0].p1 === 1 && res[0].verificados === 1 && res[0].atrasados === 1);

// ── Acceso (BD falsa) ──
let U = {};
const VENTA = { codigo_cv: 5, fecha_cv: '2026-12-20', vendedor: 'Z Z', sede: 'SEDE RETAIL REALZZA PIURA', tipo_producto: 'MOTO LINEAL', docs: {}, cuota_inicial: '0' };
const guardados = [];
class Pool { on() {} async connect() { return { query: this.query.bind(this), release() {} }; } async query(q, p) {
  if (/FROM usuarios WHERE lower\(usuario\)/.test(q)) return { rows: [{ id: 1, activo: true, debe_cambiar_password: false, password_cambiada_en: null, ...U }] };
  if (/FROM ventas_realzza v LEFT JOIN expedientes_moto/.test(q)) return { rows: [VENTA] };
  if (/INSERT INTO expedientes_moto/.test(q)) guardados.push(p);
  return { rows: [], rowCount: 0 };
} }
const L = M._load; M._load = function (n, ...a) { if (n === 'pg') return { Pool, Client: Pool }; if (n === 'dotenv') return { config() {} }; return L.call(this, n, ...a); };
const rq = M.createRequire(R + 'server.js'); const sec = rq('./services/_security'); const app = rq('express')(); app.use('/gestion', rq('./services/gestion'));
const s = app.listen(0, async () => {
  const b = 'http://localhost:' + s.address().port;
  const go = async (m, u, body) => { sec.invalidarSesiones(); const r = await fetch(b + u, { method: m, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sec.firmarToken({ usuario: 'u', rol: U.rol }) }, body: body ? JSON.stringify(body) : undefined }); return r.status; };
  const vend = (n) => ({ rol: 'vendedor', sede: 'realzzapiura', vendedor: n, nombre: n, modulos: ['mi-panel'] });
  U = vend('Z Z'); ok('asesor marca su moto', await go('POST', '/gestion/expedientes-moto/5', { paso: 'banc', hecho: true }) === 200);
  ok('se guardó', guardados.length === 1);
  U = vend('OTRO'); ok('asesor no marca moto ajena', await go('POST', '/gestion/expedientes-moto/5', { paso: 'banc', hecho: true }) === 403);
  ok('asesor no ve el control de jefatura', await go('GET', '/gestion/expedientes-moto') === 403);
  ok('asesor no verifica', await go('POST', '/gestion/expedientes-moto/5/verificar', { ok: true }) === 403);
  U = { rol: 'gerente', sede: 'realzzachiclayo', modulos: ['panel-supervisor'] };
  ok('jefe de Chiclayo no verifica Piura', await go('POST', '/gestion/expedientes-moto/5/verificar', { ok: true }) === 403);
  U = { rol: 'gerente', sede: 'realzzapiura', modulos: ['panel-supervisor'] };
  ok('jefe de Piura llega a verificar (400: no entregado)', await go('POST', '/gestion/expedientes-moto/5/verificar', { ok: true }) === 400);
  ok('jefe de Piura ve el control', await go('GET', '/gestion/expedientes-moto') === 200);
  console.log(mal ? mal + ' FALLARON' : 'TODO OK'); process.exit(mal ? 1 : 0);
});
