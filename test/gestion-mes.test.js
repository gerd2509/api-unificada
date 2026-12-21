// Gestión del mes por asesor y día (Evaluación de Vendedores): misma regla del panel, día por día. Solo cálculo.
const R = require('path').join(__dirname, '..') + '/';
const panel = require(R + 'services/_panel.js');
let mal = 0;
const ok = (cond, txt) => { console.log((cond ? 'ok  ' : 'MAL ') + txt); if (!cond) mal++; };

const AG = panel.AGENDAR;
const reg = (fecha, asesor, extra) => ({ fuente: 'G', id: Math.random(), fecha, asesor, dni: '45678912', cel: '987654321', estado: 'CONTACTO', motivo: '', mp: null, ...extra });
const registros = [
  reg('2026-12-01', 'ANA', { dni: '11111111', cel: '911111111' }),
  reg('2026-12-01', 'ANA', { dni: '22222222', cel: '922222222', motivo: AG }),
  reg('2026-12-01', 'ANA', { fuente: 'K', dni: '33333333', cel: '933333333', mp: 'SI' }),
  reg('2026-12-01', 'ANA', { fuente: 'K', dni: '44444444', cel: '944444444', mp: 'NO' }),
  // El 05 vuelve a llamar al cliente agendado el 01 para el 03 (ya pasado): no suma.
  reg('2026-12-05', 'ANA', { dni: '22222222', cel: '922222222' }),
  reg('2026-12-05', 'BETO', { dni: '55555555', cel: '955555555' }),
  reg('2026-12-10', 'ANA', { dni: '66666666', cel: '966666666' }),   // fuera del rango pedido
];
const agendas = [{ asesor: 'ANA', dni: '22222222', cel: '922222222', fecha: '2026-12-03', ts: '2026-12-01 10:00:00' }];
const out = panel.gestionPorDia(registros, agendas, '2026-12-01', '2026-12-09');
const d1 = out.find(x => x.fecha === '2026-12-01' && x.asesor === 'ANA');
ok(d1 && d1.llamadas === 2 && d1.agenda === 1 && d1.market === 1 && d1.kommo === 1, 'día 1: 2 llamadas, 1 agenda, 1 MP, 1 KOMMO');
ok(!out.some(x => x.fecha === '2026-12-05' && x.asesor === 'ANA'), 'día 5: la re-llamada de un agendamiento pasado no suma');
ok(out.some(x => x.fecha === '2026-12-05' && x.asesor === 'BETO' && x.llamadas === 1), 'día 5: otro asesor sí suma');
ok(!out.some(x => x.fecha === '2026-12-10'), 'fuera del rango no aparece');
ok(out.every((x, i) => !i || out[i - 1].fecha <= x.fecha), 'ordenado por fecha');

console.log(mal ? `FALLARON ${mal}` : 'TODO OK');
