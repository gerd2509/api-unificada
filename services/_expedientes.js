// ─────────────────────────────────────────────────────────────────────────────
// Expedientes de motos (Realzza). Cada moto facturada en ventas_realzza tiene 4 pasos que
// MARCA el asesor que la vendió (solo checks, sin archivos):
//   1. Bancarización solicitada                  → máximo 3 días desde la factura (fecha_cv)
//   2. Documentos enviados para inmatriculación   → máximo 3 días desde el paso 1
//   3. Inmatriculación recibida                   → sin plazo (depende de registros públicos)
//   4. Expediente completo entregado              → máximo 3 días desde el paso 3
// El jefe de tienda (o el admin) lo verifica o lo observa; observado vuelve al paso 4.
// Entran todas las entidades. Solo lógica: la BD va en gestion.js para poder probar esto.
// ─────────────────────────────────────────────────────────────────────────────
const PLAZO_DIAS = 3;
const DESDE = '2026-12-01';   // ventas facturadas desde este día

/** Documentos del expediente. `aplica(v)` decide si se pide para esa venta. */
const DOCUMENTOS = [
  { clave: 'inmatriculacion', nombre: 'Inmatriculación' },
  { clave: 'carta_poder', nombre: 'Carta poder' },
  { clave: 'boleta_venta', nombre: 'Boleta de venta' },
  { clave: 'boleta_inicial', nombre: 'Boleta de inicial', aplica: (v) => Number(v.cuota_inicial) > 0 },
  { clave: 'dni_cliente', nombre: 'DNI del cliente' },
  { clave: 'dni_conyuge', nombre: 'DNI del esposo(a)', aplica: (v) => v.casado === true },
  { clave: 'bancarizacion', nombre: 'Bancarización' },
  { clave: 'foto_moto', nombre: 'Foto de la moto vendida' },
  { clave: 'foto_chasis', nombre: 'Foto del chasis' },
];
const CLAVES_DOC = new Set(DOCUMENTOS.map(d => d.clave));

const sumarDias = (f, n) => new Date(Date.parse(`${f}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const diasEntre = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const dia = (ts) => (ts ? String(ts).slice(0, 10) : null);
const tiendaDeSede = (s) => { const x = String(s || '').toUpperCase(); return x.includes('PIURA') ? 'REALZZA PIURA' : x.includes('LIMA') ? 'REALZZA LIMA' : 'REALZZA'; };

/** Documentos que pide esa venta, con su check. La inmatriculación se marca sola con el paso 3. */
function documentosDe(v) {
  const docs = v.docs || {};
  return DOCUMENTOS.filter(d => !d.aplica || d.aplica(v)).map(d => ({
    clave: d.clave, nombre: d.nombre, ok: d.clave === 'inmatriculacion' ? !!v.inmat_en : docs[d.clave] === true,
  }));
}

/**
 * Estado de un expediente. `v` = venta + su fila de expedientes_moto (si tiene).
 *   paso      1..4 = el que falta · 5 = entregado (por verificar o verificado)
 *   vence     día límite del paso que falta (null en el paso 3 y al entregar)
 *   atrasado  hoy ya pasó `vence` · diasAtraso cuántos días
 */
function estadoDe(v, hoy) {
  const fecha = dia(v.fecha_cv);
  const documentos = documentosDe(v);
  const completos = documentos.filter(d => d.ok).length;
  let paso, desde;
  if (v.entregado_en) paso = 5;
  else if (!v.banc_en) { paso = 1; desde = fecha; }
  else if (!v.docs_en) { paso = 2; desde = dia(v.banc_en); }
  else if (!v.inmat_en) paso = 3;
  else { paso = 4; desde = dia(v.inmat_en); }
  const vence = desde ? sumarDias(desde, PLAZO_DIAS) : null;
  const diasAtraso = vence && hoy > vence ? diasEntre(vence, hoy) : 0;
  return {
    paso, vence, atrasado: diasAtraso > 0, diasAtraso, dias: fecha ? diasEntre(fecha, hoy) : 0,
    documentos, completos, total: documentos.length,
    verificado: !!v.verificado_en, observado: !v.entregado_en && !!v.observacion,
  };
}

/** Fila para la web. */
function aFila(v, hoy) {
  return {
    codigo_cv: Number(v.codigo_cv), fecha_cv: dia(v.fecha_cv), vendedor: v.vendedor || '', tienda: tiendaDeSede(v.sede),
    producto: v.productos || '', tipo_producto: v.tipo_producto || '', entidad: v.entidad || '', monto: Number(v.monto_consolidado) || 0,
    cuota_inicial: Number(v.cuota_inicial) || 0, dni: String(v.doc_identidad || ''),
    casado: v.casado ?? null, banc_en: v.banc_en || null, docs_en: v.docs_en || null, inmat_en: v.inmat_en || null,
    entregado_en: v.entregado_en || null, verificado_en: v.verificado_en || null, verificado_por: v.verificado_por || '',
    observacion: v.observacion || '', ...estadoDe(v, hoy),
  };
}

/**
 * Valida una marca del asesor y devuelve los cambios a guardar, o { error }.
 * cuerpo: { paso: 'banc'|'docs'|'inmat', hecho } · { casado } · { doc, ok } · { entregar: true }
 */
function cambioDelAsesor(v, cuerpo, ahora) {
  const b = cuerpo || {};
  if (v.entregado_en) return { error: 'El expediente ya fue entregado.' };
  const PASOS = { banc: ['banc_en', null], docs: ['docs_en', 'banc_en'], inmat: ['inmat_en', 'docs_en'] };
  const SIGUIENTE = { banc_en: 'docs_en', docs_en: 'inmat_en', inmat_en: null };
  if (b.paso !== undefined) {
    const p = PASOS[b.paso];
    if (!p) return { error: 'Paso inválido.' };
    const [col, previo] = p;
    if (b.hecho) {
      if (previo && !v[previo]) return { error: 'Primero marca el paso anterior.' };
      return { set: { [col]: v[col] || ahora } };
    }
    if (SIGUIENTE[col] && v[SIGUIENTE[col]]) return { error: 'Primero desmarca el paso siguiente.' };
    return { set: { [col]: null } };
  }
  if (b.casado !== undefined) {
    if (typeof b.casado !== 'boolean') return { error: 'Valor inválido.' };
    return { set: { casado: b.casado } };
  }
  if (b.doc !== undefined) {
    if (!CLAVES_DOC.has(b.doc) || b.doc === 'inmatriculacion') return { error: 'Documento inválido.' };
    return { set: { docs: { ...(v.docs || {}), [b.doc]: b.ok === true } } };
  }
  if (b.entregar === true) {
    if (!v.inmat_en) return { error: 'Faltan pasos antes de entregar el expediente.' };
    if (v.casado === null || v.casado === undefined) return { error: 'Indica si el cliente es casado(a).' };
    const faltan = documentosDe(v).filter(d => !d.ok);
    if (faltan.length) return { error: `Faltan: ${faltan.map(d => d.nombre).join(', ')}.` };
    return { set: { entregado_en: ahora, observacion: null, verificado_en: null, verificado_por: null } };
  }
  return { error: 'Nada que guardar.' };
}

/** Visto bueno del jefe: { ok: true } verifica · { ok: false, observacion } lo devuelve al asesor. */
function cambioDelJefe(v, cuerpo, ahora, quien) {
  const b = cuerpo || {};
  if (!v.entregado_en) return { error: 'El asesor todavía no entrega el expediente.' };
  if (b.ok === true) return { set: { verificado_en: ahora, verificado_por: quien, observacion: null } };
  const obs = String(b.observacion || '').trim().slice(0, 300);
  if (!obs) return { error: 'Escribe qué falta o qué está mal.' };
  return { set: { entregado_en: null, verificado_en: null, verificado_por: quien, observacion: obs } };
}

/** Resumen por vendedor para el control del jefe. */
function resumenPorVendedor(filas) {
  const m = new Map();
  for (const f of filas) {
    const r = m.get(f.vendedor) || m.set(f.vendedor, { vendedor: f.vendedor, tienda: f.tienda, motos: 0, p1: 0, p2: 0, p3: 0, p4: 0, porVerificar: 0, verificados: 0, atrasados: 0 }).get(f.vendedor);
    r.motos++;
    if (f.paso <= 4) r['p' + f.paso]++;
    else if (f.verificado) r.verificados++;
    else r.porVerificar++;
    if (f.atrasado) r.atrasados++;
  }
  return [...m.values()].sort((a, b) => b.motos - a.motos || a.vendedor.localeCompare(b.vendedor));
}

module.exports = { PLAZO_DIAS, DESDE, DOCUMENTOS, documentosDe, estadoDe, aFila, cambioDelAsesor, cambioDelJefe, resumenPorVendedor, tiendaDeSede, sumarDias };
