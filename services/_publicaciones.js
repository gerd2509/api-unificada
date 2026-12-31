// ─────────────────────────────────────────────────────────────────────────────
// Publicaciones en Market Place (Realzza). Pedido del usuario (30-dic-2026):
//   · Cada asesor hace 2 publicaciones al día (según su horario) y sube la CAPTURA como
//     constancia desde Mi Panel. En la captura debe verse la fecha/hora de la publicación.
//   · El sistema guarda la hora de subida (del servidor), solo acepta capturas del mismo día
//     y rechaza una captura repetida (misma imagen).
//   · La jefatura de la tienda la valida EN EL DÍA (Panel del supervisor). Si la revisa otro
//     día queda como «atención tardía», pero igual le cuenta al asesor.
//   · Solo cuentan las VÁLIDAS (hasta 2 por día): es la 5ª meta de la Gestión del mes (llave 90 %).
// Solo lógica: la BD va en gestion.js para poder probar esto.
// ─────────────────────────────────────────────────────────────────────────────
const META_DIA = 2;
const DESDE = '2027-01-02';            // empieza a contar con la evaluación de enero
// VISTA PREVIA (pedido del usuario, 30-dic-2026): estas tiendas ven la tarjeta en Mi Panel antes de
// DESDE para probarla (no cuenta). Para DESACTIVARLA dejar la lista vacía: [].
const VISTA_PREVIA = ['REALZZA'];      // REALZZA = Chiclayo
const MOTIVOS = [
  'No se ve la fecha u hora',
  'La fecha no es de hoy',
  'No es una publicación de Market Place',
  'Captura repetida o de otra persona',
  'No se lee / borrosa',
];
const ESTADOS = { PEND: 'PENDIENTE', OK: 'VALIDA', MAL: 'NO_VALIDA' };

const dia = (ts) => (ts ? String(ts).slice(0, 10) : null);
const tiendaDeSede = (s) => { const x = String(s || '').toUpperCase(); return x.includes('PIURA') ? 'REALZZA PIURA' : x.includes('LIMA') ? 'REALZZA LIMA' : 'REALZZA'; };
const esEnlace = (v) => /^https?:\/\/\S{4,500}$/i.test(String(v || '').trim());

/** ¿Puede subir otra hoy? Las NO válidas no ocupan cupo (puede reemplazarlas). */
function puedeSubir(delDia) {
  const activas = delDia.filter(r => r.estado !== ESTADOS.MAL).length;
  if (activas >= META_DIA) return { error: `Ya subiste tus ${META_DIA} publicaciones de hoy.` };
  return { ok: true };
}

/** Cuerpo de la jefatura → cambio a guardar. ok=true válida; ok=false con motivo de la lista u otro texto. */
function revision(r, body, ahoraTs, quien) {
  if (!r) return { error: 'Esa publicación no existe.' };
  if (body?.ok === true) return { set: { estado: ESTADOS.OK, motivo: null, revisado_por: quien, revisado_en: ahoraTs } };
  if (body?.ok === false) {
    const motivo = String(body.motivo || '').trim().slice(0, 200);
    if (!motivo) return { error: 'Indica por qué no es válida.' };
    return { set: { estado: ESTADOS.MAL, motivo, revisado_por: quien, revisado_en: ahoraTs } };
  }
  if (body?.deshacer === true) return { set: { estado: ESTADOS.PEND, motivo: null, revisado_por: null, revisado_en: null } };
  return { error: 'Solicitud no válida.' };
}

/** Fila para la web: tardía = revisada otro día que el de la publicación. */
function aFila(r, hoy) {
  const revisada = r.estado !== ESTADOS.PEND;
  return {
    id: Number(r.id), fecha: dia(r.fecha), asesor: r.asesor, tienda: r.tienda || 'REALZZA',
    foto: r.foto, enlace: r.enlace || '', subido_en: r.subido_en, archivo_en: r.archivo_en || null,
    estado: r.estado, motivo: r.motivo || '', revisado_por: r.revisado_por || '', revisado_en: r.revisado_en || null,
    tardia: revisada && !!r.revisado_en && dia(r.revisado_en) > dia(r.fecha),
    vencida: !revisada && dia(r.fecha) < hoy,   // pendiente de un día anterior: se atenderá tarde
  };
}

/** Conteo por asesor y día para la Gestión del mes: válidas (tope 2) y pendientes. */
function conteoPorDia(filas) {
  const m = new Map();
  for (const r of filas) {
    const k = `${dia(r.fecha)}|${r.asesor}`;
    if (!m.has(k)) m.set(k, { fecha: dia(r.fecha), asesor: r.asesor, publicaciones: 0, publicacionesPend: 0 });
    const g = m.get(k);
    if (r.estado === ESTADOS.OK) g.publicaciones++;
    else if (r.estado === ESTADOS.PEND) g.publicacionesPend++;
  }
  for (const g of m.values()) {
    g.publicaciones = Math.min(g.publicaciones, META_DIA);
    g.publicacionesPend = Math.min(g.publicacionesPend, META_DIA - g.publicaciones);
  }
  return [...m.values()];
}

/** Une el conteo de publicaciones con la gestión por día (gestionPorDia de _panel.js). */
function unirGestion(gestion, conteo) {
  const out = gestion.map(g => ({ ...g, publicaciones: 0, publicacionesPend: 0 }));
  const idx = new Map(out.map((g, i) => [`${g.fecha}|${g.asesor}`, i]));
  for (const c of conteo) {
    const i = idx.get(`${c.fecha}|${c.asesor}`);
    if (i !== undefined) Object.assign(out[i], { publicaciones: c.publicaciones, publicacionesPend: c.publicacionesPend });
    else out.push({ fecha: c.fecha, asesor: c.asesor, llamadas: 0, agenda: 0, market: 0, kommo: 0, ...c });
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.asesor.localeCompare(b.asesor));
}

/** Resumen del día por asesor del equipo (roster del CAP) para la jefatura. */
function resumenDia(roster, filasDia) {
  return roster.map(a => {
    const suyas = filasDia.filter(f => f.asesor === a.asesor);
    return {
      asesor: a.asesor, tienda: a.tienda, subidas: suyas.filter(f => f.estado !== ESTADOS.MAL).length,
      validas: Math.min(suyas.filter(f => f.estado === ESTADOS.OK).length, META_DIA),
      pendientes: suyas.filter(f => f.estado === ESTADOS.PEND).length,
      rechazadas: suyas.filter(f => f.estado === ESTADOS.MAL).length,
    };
  });
}

module.exports = { META_DIA, DESDE, VISTA_PREVIA, MOTIVOS, ESTADOS, tiendaDeSede, esEnlace, puedeSubir, revision, aFila, conteoPorDia, unirGestion, resumenDia };
