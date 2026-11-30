/**
 * Módulo «Historial» · pestaña «Por ascensor»: cuántos mantenimientos,
 * correctivos, emergencias, atenciones rápidas, proyectos, observaciones y
 * alertas tiene cada ascensor, y el detalle de cada registro (fechas, quién lo
 * registró, técnicos, estado). Qué entra y quién ve qué vive en
 * utils/historialAscensores.js.
 *
 *   GET /historial-ascensores            → detalle (un registro por fila)
 *   GET /historial-ascensores/resumen    → una fila por ascensor con sus conteos
 *   GET /historial-ascensores/ascensores → ascensores elegibles en el filtro
 *
 * Filtros comunes: id_ascensor, tipo, desde, hasta (YYYY-MM-DD), q.
 * Las dos listas devuelven además `totales` (conteo por tipo con los mismos
 * filtros) y `tipos` (los que el rol puede ver) para pintar tarjetas y columnas
 * sin otra llamada.
 */
const { paginarArray } = require('../utils/paginacion');
const {
  TIPOS_HISTORIAL,
  ETIQUETA_SINGULAR,
  tiposVisibles,
  cargarAscensoresVisibles,
  cargarHistorialAscensores,
  filtrarRegistros,
  contarPorTipo,
  resumirPorAscensor
} = require('../utils/historialAscensores');
const { idTecnicoFiltro } = require('../utils/visibilidadCalendario');

const tiempo = (f) => (f ? new Date(f).getTime() : null);

// Columnas ordenables del detalle (claves = `campo` de las cabeceras en
// components/historial/HistorialPorAscensor.jsx). Sin ?sort=, lo último que se
// registró arriba (ver porRegistroDesc).
const ORDENES_DETALLE = {
  fecha: r => tiempo(r.fecha),
  ascensor: r => r.ascensor?.codigo,
  edificio: r => r.ascensor?.edificio?.nombre,
  tipo: r => (r.alerta ? 'Observación · alerta' : ETIQUETA_SINGULAR[r.tipo]),
  registro: r => r.titulo,
  servicio: r => r.servicio?.codigo,
  registrado_por: r => r.registrado_por?.nombres,
  // «Registrado por» ordena por CUÁNDO se registró (el orden por defecto).
  registrado: r => tiempo(r.fecha_registro),
  tecnicos: r => r.tecnicos,
  estado: r => r.estado
};

// Columnas ordenables del resumen: ascensor, edificio, cliente, un conteo por
// tipo, el total y el último registro.
const ORDENES_RESUMEN = {
  ascensor: f => f.ascensor?.codigo,
  edificio: f => f.ascensor?.edificio?.nombre,
  cliente: f => f.ascensor?.cliente?.nombre,
  total: f => f.conteos.total,
  ultimo: f => tiempo(f.ultimo_registro?.fecha),
  ...Object.fromEntries(TIPOS_HISTORIAL.map(t => [t.codigo, f => f.conteos[t.codigo]]))
};

// Orden por defecto del detalle: por la fecha en que se registró, no por la
// programada. Las visitas de un plan se crean con meses de antelación y, por su
// fecha, taparían lo que de verdad acaba de pasar en el ascensor.
const porRegistroDesc = (a, b) =>
  (tiempo(b.fecha_registro) ?? 0) - (tiempo(a.fecha_registro) ?? 0) || a.clave.localeCompare(b.clave);

/**
 * Carga con todos los filtros salvo el tipo: los conteos (tarjetas y columnas
 * del resumen) muestran siempre todos los tipos, y el tipo elegido solo acota
 * las filas. Así filtrar por «Correctivos» no deja el resto de conteos en cero.
 */
async function cargarSinTipo(req) {
  const { tipo, ...resto } = req.query;
  const r = await cargarHistorialAscensores(req.user, resto);
  return { ...r, tipo: tipo || '' };
}

const listar = async (req, res) => {
  try {
    const { registros: todos, tipos, tipo } = await cargarSinTipo(req);
    const registros = filtrarRegistros(todos, { tipo }).sort(porRegistroDesc);
    const resp = paginarArray(registros, req.query, { ordenes: ORDENES_DETALLE });
    res.json({ ...resp, totales: contarPorTipo(todos), tipos });
  } catch (err) {
    console.error('[historialAscensores.listar]', err);
    res.status(500).json({ error: 'Error al listar el historial por ascensor' });
  }
};

const resumen = async (req, res) => {
  try {
    const { ascensores, registros, tipos, tipo } = await cargarSinTipo(req);
    let filas = resumirPorAscensor(ascensores, registros, { incluirSinRegistros: Boolean(req.query.id_ascensor) });
    // Con un tipo elegido, solo los ascensores que tienen registros de ese tipo
    // (con todos sus conteos); el ascensor elegido en el filtro se ve siempre.
    if (tipo && !req.query.id_ascensor) filas = filas.filter(f => (f.conteos[tipo] || 0) > 0);
    // Por defecto: los de actividad más reciente arriba.
    filas.sort((a, b) => (tiempo(b.ultimo_registro?.fecha) ?? 0) - (tiempo(a.ultimo_registro?.fecha) ?? 0)
      || String(a.ascensor.codigo).localeCompare(String(b.ascensor.codigo), 'es', { numeric: true }));
    const resp = paginarArray(filas, req.query, { ordenes: ORDENES_RESUMEN });
    res.json({ ...resp, totales: contarPorTipo(registros), tipos, ascensores_con_registros: filas.filter(f => f.conteos.total > 0).length });
  } catch (err) {
    console.error('[historialAscensores.resumen]', err);
    res.status(500).json({ error: 'Error al resumir el historial por ascensor' });
  }
};

/**
 * Opciones del filtro «Ascensor» (también lo usa la pestaña de recordatorios).
 * El técnico no tiene el módulo de Ascensores: se le ofrecen solo los ascensores
 * de los servicios que tiene asignados. El resto de roles, todos los que puede ver.
 */
const ascensores = async (req, res) => {
  try {
    let lista;
    if (idTecnicoFiltro(req.user)) {
      const { registros } = await cargarHistorialAscensores(req.user, {});
      const porId = new Map(registros.map(r => [r.ascensor.id, r.ascensor]));
      lista = [...porId.values()];
    } else {
      lista = [...(await cargarAscensoresVisibles(req.user)).values()];
    }
    lista.sort((a, b) => String(a.codigo).localeCompare(String(b.codigo), 'es', { numeric: true }));
    res.json({ data: lista, tipos: tiposVisibles(req.user) });
  } catch (err) {
    console.error('[historialAscensores.ascensores]', err);
    res.status(500).json({ error: 'Error al listar ascensores del historial' });
  }
};

module.exports = { listar, resumen, ascensores };
