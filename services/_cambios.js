// Cargas que REEMPLAZAN por CodigoCV (primeras cuotas, margen): antes borraban y volvían a
// insertar TODOS los CV del archivo aunque no hubieran cambiado, y eso gastaba el
// presupuesto de disco (Disk IO) de Supabase. Ahora se compara lo que llega con lo que ya
// está guardado y solo se reemplazan los CV cuyas filas son distintas.

// Tipos de columna para normalizar igual en JS y en SQL: 'num' = NUMERIC(14,2),
// 'date' = DATE ('YYYY-MM-DD'), cualquier otro = texto/entero.
function normValor(v, tipo) {
  if (v === null || v === undefined || v === '') return '\u2205';
  if (tipo === 'num') {
    const n = Number(v);
    if (!Number.isFinite(n)) return '\u2205';
    const r = (Math.round(n * 100) / 100).toFixed(2);
    return r === '-0.00' ? '0.00' : r;
  }
  return String(v);
}

// Firma de UNA fila (sin el codigo_cv, que va en la posición 0).
function firmaFila(fila, tipos) {
  return fila.slice(1).map((v, j) => normValor(v, tipos[j + 1])).join('\u0001');
}

// Firma de un CV = sus filas ordenadas (el orden del archivo no importa).
function firmasPorCv(filas, tipos) {
  const m = new Map();
  for (const f of filas) {
    const cv = String(f[0]);
    if (!m.has(cv)) m.set(cv, []);
    m.get(cv).push(firmaFila(f, tipos));
  }
  const out = new Map();
  for (const [cv, arr] of m) out.set(cv, arr.sort().join('\u0002'));
  return out;
}

// CV que llegan distintos (o nuevos) respecto a lo guardado. `tiposGuardadas` permite
// decir que las guardadas ya vienen normalizadas (texto) desde la BD.
function cvsDistintos(nuevas, guardadas, tipos, tiposGuardadas = tipos) {
  const a = firmasPorCv(nuevas, tipos), b = firmasPorCv(guardadas, tiposGuardadas);
  const out = new Set();
  for (const [cv, firma] of a) if (b.get(cv) !== firma) out.add(cv);
  return out;
}

// Columnas normalizadas en SQL igual que normValor (NUMERIC con 2 decimales, fecha ISO).
function selectNormalizado(cols, tipos) {
  return cols.map((c, j) => {
    if (tipos[j] === 'num') return `round(${c}, 2)::text AS c${j}`;
    if (tipos[j] === 'date') return `to_char(${c}, 'YYYY-MM-DD') AS c${j}`;
    return `${c}::text AS c${j}`;
  }).join(', ');
}

// Lee las filas guardadas de esos CV (por partes, usa el índice de codigo_cv) y devuelve
// el Set de CV (como texto) que hay que reemplazar.
async function cvsCambiados(client, tabla, cols, tipos, filas) {
  const codigos = Array.from(new Set(filas.map(f => String(f[0]))));
  const guardadas = [];
  const sel = selectNormalizado(cols, tipos);
  for (let i = 0; i < codigos.length; i += 10000) {
    const { rows } = await client.query(
      `SELECT ${sel} FROM ${tabla} WHERE ${cols[0]} = ANY($1::bigint[])`, [codigos.slice(i, i + 10000)]);
    for (const r of rows) guardadas.push(cols.map((_, j) => r[`c${j}`]));
  }
  return cvsDistintos(filas, guardadas, tipos, tipos.map(() => 'text'));
}

module.exports = { normValor, firmaFila, cvsDistintos, cvsCambiados, selectNormalizado };
