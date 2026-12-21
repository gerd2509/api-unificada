// Corre todas las pruebas del servidor: `npm test`.
// Cada prueba carga los servicios reales con una BD FALSA (pg simulado): nada sale a la red
// ni toca la base de producción. Cada una corre en su propio proceso y debe imprimir "TODO OK".
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const archivos = fs.readdirSync(__dirname).filter(f => f.endsWith('.test.js')).sort();
let fallas = 0;
for (const f of archivos) {
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { encoding: 'utf8', timeout: 120000 });
  const salida = (r.stdout || '') + (r.stderr || '');
  const ok = /TODO OK/.test(salida) && !/^MAL/m.test(salida);
  console.log(`${ok ? 'OK ' : 'MAL'} ${f}`);
  if (!ok) { fallas++; console.log(salida.split('\n').filter(l => /MAL|Error/.test(l)).slice(0, 15).join('\n')); }
}
console.log(fallas ? `\n${fallas} prueba(s) con fallas` : `\nTODAS OK (${archivos.length})`);
process.exit(fallas ? 1 : 0);
