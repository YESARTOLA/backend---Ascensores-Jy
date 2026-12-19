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

// --- Columna «Empresa emisora» de los listados -------------------------------
// Cotizaciones y Contabilidad muestran con qué empresa se gestionó cada fila.
// Se conserva aunque la empresa se haya eliminado después: la cotización se
// emitió con ella. Los servicios sin cotización (visitas de plan, servicios
// directos) no eligen empresa y quedan sin ella.

/** Lo que pinta la columna: razón social y, debajo, el RUC. */
const SELECT_EMPRESA_COLUMNA = { select: { id: true, razon_social: true, ruc: true } };

/**
 * Empresa con la que se gestiona cada cotización, para Contabilidad: la de su
 * última versión APROBADA —la que rige el servicio, su cobro y sus facturas,
 * aunque después se abra una renegociación con otra empresa—; si aún no tiene
 * versión aprobada, la de su última versión activa (la que muestra la fila de
 * Cotizaciones).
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
    where: { id_cotizacion: { in: ids }, estado: 1 },
    orderBy: { numero_version: 'desc' },
    select: { id_cotizacion: true, estado_version: true, empresa_emisora: SELECT_EMPRESA_COLUMNA }
  });
  const ultimaActiva = new Map();
  for (const v of versiones) {
    if (!ultimaActiva.has(v.id_cotizacion)) ultimaActiva.set(v.id_cotizacion, v);
    if (v.estado_version === ESTADOS_VERSION.APROBADO && !mapa.has(v.id_cotizacion)) {
      mapa.set(v.id_cotizacion, v.empresa_emisora);
    }
  }
  for (const [id, v] of ultimaActiva) if (!mapa.has(id)) mapa.set(id, v.empresa_emisora);
  for (const [id, empresa] of mapa) if (!empresa) mapa.delete(id);
  return mapa;
}

module.exports = {
  obtenerPredeterminada, obtenerDatosEmpresa, resolverIdEmpresaEmisora,
  SELECT_EMPRESA_COLUMNA, empresasDeCotizaciones
};
