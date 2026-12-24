// ─────────────────────────────────────────────────────────────────────────────
// API UNIFICADA — un solo servicio Node que monta los 3 antiguos microservicios
// (sheets-api, ventas-service, gestion-service) bajo prefijos de ruta:
//    /sheets/*   → todo lo de sheets-api  (auth, usuarios, CAP, data, gestión call/realzza,
//                  gestión sedes-deriv, maps, permisos)
//    /ventas/*   → todo lo de ventas-service (ventas, margen, atribución, metas, productos)
//    /gestion/*  → todo lo de gestion-service (gestión sedes, call-sedes, entregas, kommo,
//                  cobranza, control-supervisor, inventario)
//
// Cada sub-app es un módulo aparte (scope propio: helpers, pool, esquemas), así que NO
// hay colisión de nombres. Al montar por prefijo, cada request pega a UN solo sub-app,
// evitando que cors/json/compression corran varias veces o choque /health.
//
// Comparten la misma BD (DATABASE_URL). Se despliega como 1 servicio → 1 sola factura.
// ─────────────────────────────────────────────────────────────────────────────
require('dotenv').config();
const express = require('express');
const app = express();

const PORT = process.env.PORT || 3000;

// gestion-service llama internamente a las rutas de sheets (/data/sedes, /data/ferre).
// En el servicio unificado esas rutas viven bajo /sheets → apuntar la llamada al self.
// Se setea ANTES de requerir gestion (lee SHEETS_API_URL al cargar el módulo).
if (!process.env.SHEETS_API_URL) {
  process.env.SHEETS_API_URL = `http://localhost:${PORT}/sheets`;
}

app.get('/', (_req, res) => res.json({
  ok: true,
  service: 'api-unificada',
  mounts: ['/sheets', '/ventas', '/gestion'],
  ts: new Date().toISOString(),
}));

// /health/deep: memoria real del proceso, uptime y ping a la BD para el Monitor PWA.
// Protegido con el header x-monitor-token (variable MONITOR_TOKEN). Sin ella responde 404.
app.use('/health', require('./health-deep'));

app.use('/sheets',  require('./services/sheets'));
app.use('/ventas',  require('./services/ventas'));
app.use('/gestion', require('./services/gestion'));
app.use('/aula',    require('./services/aula'));
app.use('/generacion', require('./services/generacion'));   // Generación de Base (solo admin)

app.listen(PORT, () => {
  console.log(`✅ API unificada escuchando en http://localhost:${PORT}  (/sheets · /ventas · /gestion)`);
  iniciarPrecalentado();
});

// ─── Precalentado de caché ───────────────────────────────────────────────────
// Tras cada despliegue la caché en memoria está vacía y el PRIMER usuario esperaba la
// consulta en frío (Ventas Realzza, margen, Ventas Sedes). Se piden solas al arrancar y,
// en horario de trabajo (Lima 8:00–21:00), cada 4 min (la caché de ventas dura 5 min).
// Solo lecturas, con token de servicio. Solo corre en Render (variable RENDER, la pone
// Render) o con PRECALENTAR=on; PRECALENTAR=off lo apaga. El Docker local no lo hace.
function iniciarPrecalentado() {
  const flag = String(process.env.PRECALENTAR || '').toLowerCase();
  if (flag === 'off' || (!process.env.RENDER && flag !== 'on')) return;
  const { firmarTokenServicio } = require('./services/_security');
  const rutas = (anio) => [
    `/ventas/ventas-realzza/modulo?anio=${anio}`,
    `/ventas/margen-ventas?anio=${anio}&realzza=1`,
    `/ventas/ventas?anio=${anio}&campos=lite`,
    `/ventas/margen-ventas?anio=${anio}&lite=1`,
    `/ventas/productos?q=a`,
  ];
  const horaLima = () => (new Date().getUTCHours() + 24 - 5) % 24;
  let corriendo = false;
  const calentar = async (forzar) => {
    if (corriendo || (!forzar && (horaLima() < 8 || horaLima() >= 21))) return;
    corriendo = true;
    const t0 = Date.now();
    try {
      const headers = { Authorization: 'Bearer ' + firmarTokenServicio() };
      for (const r of rutas(new Date().getFullYear())) {   // en serie: no satura la BD
        try { const res = await fetch(`http://localhost:${PORT}${r}`, { headers }); await res.arrayBuffer(); }
        catch (e) { console.warn('⚠️ precalentado', r, e.message); }
      }
      if (forzar) console.log(`🔥 caché precalentada en ${Date.now() - t0} ms`);
    } finally { corriendo = false; }
  };
  setTimeout(() => calentar(true), 15000);
  setInterval(() => calentar(false), 4 * 60 * 1000).unref();
}
