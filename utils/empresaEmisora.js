/**
 * Empresas emisoras: razones sociales (RUC, dirección, contacto) con las que se
 * puede emitir una cotización. Se gestionan en Configuración › Empresas emisoras
 * (controllers/empresasEmisorasController.js).
 *
 * Punto único para resolver "con qué datos de empresa se imprime":
 *   - el PDF de cotización usa la empresa elegida en la versión
 *     (tbl_cotizaciones_versiones.id_empresa_emisora);
 *   - el resto de documentos (informe de servicio, exportaciones) y las
 *     versiones sin empresa usan la PREDETERMINADA.
 * Las claves EMPRESA_* de tbl_configuracion quedan solo como respaldo si la
 * tabla no existiera o estuviera vacía (la migración siembra la primera
 * empresa con ellas).
 */

const prisma = require('../config/prisma');
const configuracion = require('./configuracion');
const { ESTADOS_VERSION } = require('./estadoCotizacion');

const CLAVES_CONFIG = [
  'EMPRESA_RAZON_SOCIAL', 'EMPRESA_RUC', 'EMPRESA_DIRECCION',
  'EMPRESA_TELEFONO', 'EMPRESA_CORREO'
];

/** Empresa predeterminada activa (o la primera activa si ninguna está marcada). */
async function obtenerPredeterminada(tx = prisma) {
  return tx.tbl_empresas_emisoras.findFirst({
    where: { estado: 1 },
    orderBy: [{ es_predeterminada: 'desc' }, { id: 'asc' }]
  });
}

/**
 * Datos de empresa para imprimir, con la forma de las claves EMPRESA_* que ya
 * consumen los generadores de PDF / Excel.
 *
 * @param {number|null} idEmpresa  Empresa elegida (p. ej. la de la versión). Se
 *   respeta aunque después se haya eliminado: el documento se emitió con ella.
 *   Sin id → la predeterminada.
 */
async function obtenerDatosEmpresa(idEmpresa = null) {
  let empresa = null;
  try {
    if (idEmpresa) {
      empresa = await prisma.tbl_empresas_emisoras.findUnique({ where: { id: Number(idEmpresa) } });
    }
    if (!empresa) empresa = await obtenerPredeterminada();
  } catch (_err) {
    // Tabla aún inexistente (antes de migrar): se sigue con la configuración.
  }
  if (!empresa) return configuracion.obtenerVarios(CLAVES_CONFIG);
  return {
    EMPRESA_RAZON_SOCIAL: empresa.razon_social,
    EMPRESA_RUC: empresa.ruc,
    EMPRESA_DIRECCION: empresa.direccion || '',
    EMPRESA_TELEFONO: empresa.telefono || '',
    EMPRESA_CORREO: empresa.correo || ''
  };
}

/**
 * Valida la empresa emisora que llega al crear / editar una versión de
 * cotización. Sin valor → la predeterminada, guardada EXPLÍCITA para que
 * cambiar la predeterminada después no altere cotizaciones ya emitidas.
 *
 * @returns {Promise<{ id: number|null } | { error: string }>}
 */
async function resolverIdEmpresaEmisora(valor) {
  if (valor === undefined || valor === null || valor === '') {
    const pred = await obtenerPredeterminada();
    return { id: pred ? pred.id : null };
  }
  const id = Number(valor);
  if (!Number.isInteger(id) || id <= 0) return { error: 'Empresa emisora inválida' };
  const empresa = await prisma.tbl_empresas_emisoras.findFirst({
    where: { id, estado: 1 }, select: { id: true }
  });
  if (!empresa) return { error: 'La empresa emisora no existe o fue eliminada' };
  return { id };
}

// --- Columna y filtro «Empresa emisora» de los listados ----------------------
// Cotizaciones y Contabilidad muestran con qué empresa se gestionó cada fila y
// permiten filtrar por ella, con la MISMA regla para las dos cosas. Se conserva
// aunque la empresa se haya eliminado después: la cotización se emitió con
// ella. Los servicios sin cotización (visitas de plan, servicios directos) no
// eligen empresa y quedan sin ella.

/** Lo que pinta la columna: razón social y, debajo, el RUC. */
const SELECT_EMPRESA_COLUMNA = { select: { id: true, razon_social: true, ruc: true } };

/**
 * Qué versión de la cotización decide su empresa en cada listado:
 *   FILA    → Cotizaciones: la última versión activa (la que pinta la fila).
 *   GESTION → Contabilidad: la última APROBADA —la que rige el servicio, su
 *             cobro y sus facturas, aunque después se abra una renegociación
 *             con otra empresa—; sin aprobada, la última activa.
 */
const CRITERIO_EMPRESA = Object.freeze({ FILA: 'fila', GESTION: 'gestion' });

const WHERE_VERSION_ACTIVA = { estado: 1 };
const ORDEN_VERSIONES = { numero_version: 'desc' };

/**
 * @param {Array} versiones  activas, por numero_version DESC (ORDEN_VERSIONES),
 *   con `id_cotizacion` y `estado_version`.
 * @returns {Map<number, object>} id_cotizacion → versión que decide la empresa
 */
function versionQueDecide(versiones, criterio) {
  const elegida = new Map();
  const conAprobada = new Set();
  for (const v of versiones) {
    const id = v.id_cotizacion;
    if (!elegida.has(id)) elegida.set(id, v);
    if (criterio === CRITERIO_EMPRESA.GESTION && v.estado_version === ESTADOS_VERSION.APROBADO && !conAprobada.has(id)) {
      elegida.set(id, v);
      conAprobada.add(id);
    }
  }
  return elegida;
}

/**
 * Empresa con la que se gestiona cada cotización, para Contabilidad
 * (CRITERIO_EMPRESA.GESTION).
 *
 * @param {Array<number|null>} idsCotizacion
 * @returns {Promise<Map<number, {id: number, razon_social: string, ruc: string}>>}
 *   sin entrada = sin empresa
 */
async function empresasDeCotizaciones(idsCotizacion, tx = prisma) {
  const ids = [...new Set((idsCotizacion || []).filter(Boolean))];
  const mapa = new Map();
  if (!ids.length) return mapa;
  const versiones = await tx.tbl_cotizaciones_versiones.findMany({
    where: { ...WHERE_VERSION_ACTIVA, id_cotizacion: { in: ids } },
    orderBy: ORDEN_VERSIONES,
    select: { id_cotizacion: true, estado_version: true, empresa_emisora: SELECT_EMPRESA_COLUMNA }
  });
  for (const [id, v] of versionQueDecide(versiones, CRITERIO_EMPRESA.GESTION)) {
    if (v.empresa_emisora) mapa.set(id, v.empresa_emisora);
  }
  return mapa;
}

/** Id de empresa del filtro (?id_empresa_emisora=): entero positivo o null. */
function leerIdEmpresaFiltro(valor) {
  const id = Number(valor);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Filtro «Empresa emisora»: ids de las cotizaciones cuya empresa, según
 * `criterio` (CRITERIO_EMPRESA), es `idEmpresa`. Así el filtro deja
 * exactamente las filas cuya columna muestra esa empresa.
 *
 * @returns {Promise<number[]>}
 */
async function idsCotizacionesDeEmpresa(idEmpresa, criterio, tx = prisma) {
  // Solo las cotizaciones con alguna versión de esa empresa pueden resultar.
  const versiones = await tx.tbl_cotizaciones_versiones.findMany({
    where: {
      ...WHERE_VERSION_ACTIVA,
      cotizacion: { versiones: { some: { ...WHERE_VERSION_ACTIVA, id_empresa_emisora: idEmpresa } } }
    },
    orderBy: ORDEN_VERSIONES,
    select: { id_cotizacion: true, estado_version: true, id_empresa_emisora: true }
  });
  return [...versionQueDecide(versiones, criterio)]
    .filter(([, v]) => v.id_empresa_emisora === idEmpresa)
    .map(([id]) => id);
}

module.exports = {
  obtenerPredeterminada, obtenerDatosEmpresa, resolverIdEmpresaEmisora,
  SELECT_EMPRESA_COLUMNA, CRITERIO_EMPRESA, empresasDeCotizaciones,
  leerIdEmpresaFiltro, idsCotizacionesDeEmpresa
};
