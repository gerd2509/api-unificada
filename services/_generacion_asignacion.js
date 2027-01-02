// ─────────────────────────────────────────────────────────────────────────────
// _generacion_asignacion.js — Paso 4 de Generación de Base: a quién va cada cliente.
// Reglas (confirmadas por el usuario el 23-dic y el 27-dic-2026):
//   · Destino por zona: la propia sede si tiene vendedores ACTIVOS en el CAP. Una sede que
//     cierra se manda a otra sede (se reparte entre sus vendedores vigentes) o a Realzza.
//     Lo elegido se guarda (tabla fija generacion_zona_destino) y vale para los meses siguientes.
//   · Canal: REALZZA si el destino es Realzza; si no, VIGENTE y AFILIACIONES → PISO;
//     DORMIDO / NO VIGENTE → PISO si tuvo gestión de sede o no tiene número, si no → CONTACT
//     (con un vendedor de la sede como responsable).
//   · Call sedes: una asesora toma hasta N clientes de CONTACT en las sedes elegidas → CALL.
//   · Vendedor: el último que le vendió si sigue activo en esa sede; si no, reparto parejo
//     por tipo de base entre los vendedores activos de la sede.
// Todo en memoria (≈ 20 mil filas): la función es pura para poder probarla.
// ─────────────────────────────────────────────────────────────────────────────

// Nombre/sede normalizado para comparar: mayúsculas, sin tildes ni espacios dobles (la Ñ se queda:
// «FERREÑAFE» debe seguir viéndose igual).
const clave = (s) => String(s ?? '').toUpperCase().replace(/Ñ/g, '\u0001').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/\u0001/g, 'Ñ').replace(/\s+/g, ' ').trim();

const REALZZA = 'REALZZA CHICLAYO';
const NO_ASIGNAR = 'NO ASIGNAR';
// Desde enero-2027 estas zonas van a Realzza (decidido el 23-dic; FERREÑAFE el 2-ene-2027);
// se puede cambiar en el módulo.
const A_REALZZA = ['CHICLAYO', 'CAYALTI', 'CHONGOYAPE', 'OYOTUN', 'FERREÑAFE'];

/** Destino por defecto de una zona (sin elección guardada). null = no hay a dónde mandarla. */
function destinoPorDefecto(zona, vendedoresPorSede) {
  const k = clave(zona);
  if (A_REALZZA.includes(k)) return REALZZA;
  if ((vendedoresPorSede.get(k) || []).length) return k;
  return null;
}

/** Canal antes de Call sedes. */
function canalDe(f, destino) {
  if (clave(destino).startsWith('REALZZA')) return 'REALZZA';
  const tb = clave(f.tipo_base);
  if (tb === 'VIGENTE' || tb === 'AFILIACIONES') return 'PISO';
  return (f.fecha_gestion || !f.numeros) ? 'PISO' : 'CONTACT';
}

/**
 * filas: [{dni, zona, tipo_base, vendedor, numeros, fecha_gestion}]
 * vendedoresPorSede: Map(clave sede → [nombres ACTIVOS del CAP])
 * destinos: Map(clave zona → clave sede | 'NO ASIGNAR')   (elecciones guardadas)
 * call: {asesora, sedes: [clave sede], cantidad}
 * → {filas: [{dni, sede_asignada, canal, asignacion_piso, asignacion_final}], avisos}
 */
function asignar(filas, vendedoresPorSede, destinos, call = {}) {
  const out = new Map();
  const sinDestino = new Map();       // zona → clientes
  const sinVendedores = new Map();    // sede → clientes
  // 1) destino y canal
  for (const f of filas) {
    const z = clave(f.zona);
    const elegido = destinos.get(z);
    const dest = elegido === undefined || elegido === '' ? destinoPorDefecto(z, vendedoresPorSede) : elegido;
    if (!dest || dest === NO_ASIGNAR) {
      if (!dest) sinDestino.set(z || '(sin zona)', (sinDestino.get(z || '(sin zona)') || 0) + 1);
      out.set(f.dni, { dni: f.dni, sede_asignada: null, canal: dest === NO_ASIGNAR ? 'NO ASIGNADO' : 'SIN DESTINO', asignacion_piso: null, asignacion_final: null, _f: f });
      continue;
    }
    out.set(f.dni, { dni: f.dni, sede_asignada: dest, canal: canalDe(f, dest), asignacion_piso: null, asignacion_final: null, _f: f });
  }
  // 2) Call sedes: los primeros N de CONTACT de cada sede elegida (NO VIGENTE antes que DORMIDO).
  const asesora = String(call.asesora || '').trim();
  const cantidad = Math.max(0, Math.min(5000, parseInt(call.cantidad, 10) || 0));
  if (asesora && cantidad && Array.isArray(call.sedes)) {
    const peso = (tb) => (clave(tb) === 'NO VIGENTE' ? 0 : 1);
    for (const s of call.sedes.map(clave)) {
      const cand = [...out.values()].filter(o => o.canal === 'CONTACT' && o.sede_asignada === s)
        .sort((a, b) => peso(a._f.tipo_base) - peso(b._f.tipo_base) || String(a.dni).localeCompare(String(b.dni)));
      for (const o of cand.slice(0, cantidad)) { o.canal = 'CALL'; o.asignacion_piso = asesora; o.asignacion_final = asesora; }
    }
  }
  // 3) Vendedor: el último si sigue activo en esa sede; si no, el que menos tiene de ese tipo de base.
  const cuenta = new Map();           // sede|vendedor|tipo → n   y   sede|vendedor → n
  const suma = (k) => cuenta.set(k, (cuenta.get(k) || 0) + 1);
  const pendientes = [];
  for (const o of out.values()) {
    if (!o.sede_asignada || o.canal === 'CALL') continue;
    const vend = vendedoresPorSede.get(o.sede_asignada) || [];
    if (!vend.length) { sinVendedores.set(o.sede_asignada, (sinVendedores.get(o.sede_asignada) || 0) + 1); continue; }
    const ult = vend.find(v => clave(v) === clave(o._f.vendedor));
    if (ult) { o.asignacion_final = ult; suma(`${o.sede_asignada}|${ult}|${clave(o._f.tipo_base)}`); suma(`${o.sede_asignada}|${ult}`); }
    else pendientes.push(o);
  }
  pendientes.sort((a, b) => String(a.dni).localeCompare(String(b.dni)));
  for (const o of pendientes) {
    const tb = clave(o._f.tipo_base);
    const vend = vendedoresPorSede.get(o.sede_asignada);
    let mejor = null, mT = Infinity, mG = Infinity;
    for (const v of vend) {
      const t = cuenta.get(`${o.sede_asignada}|${v}|${tb}`) || 0, g = cuenta.get(`${o.sede_asignada}|${v}`) || 0;
      if (t < mT || (t === mT && g < mG)) { mejor = v; mT = t; mG = g; }
    }
    o.asignacion_final = mejor; suma(`${o.sede_asignada}|${mejor}|${tb}`); suma(`${o.sede_asignada}|${mejor}`);
  }
  for (const o of out.values()) {
    if (o.canal === 'PISO' || o.canal === 'REALZZA') o.asignacion_piso = o.asignacion_final;
    delete o._f;
  }
  // Vendedores activos de las sedes usadas que se quedaron sin clientes.
  const usadas = new Set([...out.values()].map(o => o.sede_asignada).filter(Boolean));
  const sinCartera = [];
  for (const s of usadas) for (const v of vendedoresPorSede.get(s) || []) if (!cuenta.get(`${s}|${v}`)) sinCartera.push({ sede: s, vendedor: v });
  return {
    filas: [...out.values()],
    avisos: {
      sin_destino: [...sinDestino].map(([zona, n]) => ({ zona, n })),
      sedes_sin_vendedores: [...sinVendedores].map(([sede, n]) => ({ sede, n })),
      vendedores_sin_cartera: sinCartera,
    },
  };
}

module.exports = { asignar, clave, destinoPorDefecto, canalDe, REALZZA, NO_ASIGNAR, A_REALZZA };
