/**
 * Cuentas bancarias por empresa emisora.
 *
 * Cada cuenta pertenece a una o más empresas emisoras
 * (tbl_cuentas_bancarias_empresas, se elige en Configuración › Empresas y
 * cuentas). Una cotización solo ofrece e imprime las cuentas vinculadas a SU
 * empresa emisora: las de otras razones sociales no se jalan.
 *
 * `cuentas_pdf` de la versión es la selección dentro de esas cuentas:
 *   - array → solo esas (en el orden elegido), siempre que sigan activas y
 *     vinculadas a la empresa de la versión;
 *   - null  → sin selección explícita: todas las cuentas de la empresa.
 */

const prisma = require('../config/prisma');
const { obtenerPredeterminada } = require('./empresaEmisora');

/**
 * Empresa cuyas cuentas aplican: la de la versión (aunque se haya eliminado
 * después: se emitió con ella) o, sin empresa, la predeterminada. Mismo
 * criterio que `obtenerDatosEmpresa` para la cabecera del PDF.
 */
async function idEmpresaEfectiva(idEmpresa, tx = prisma) {
  if (idEmpresa) return Number(idEmpresa);
  const pred = await obtenerPredeterminada(tx);
  return pred ? pred.id : null;
}

/** Cuentas activas vinculadas a la empresa, en su orden de aparición. */
async function cuentasDeEmpresa(idEmpresa, tx = prisma) {
  const id = await idEmpresaEfectiva(idEmpresa, tx);
  if (!id) return [];
  return tx.tbl_cuentas_bancarias.findMany({
    where: { estado: 1, empresas: { some: { id_empresa_emisora: id } } },
    orderBy: [{ orden: 'asc' }, { id: 'asc' }]
  });
}

/**
 * Valida la selección de cuentas que llega al crear / editar / aprobar una
 * versión: deja solo ids de cuentas activas de la empresa, sin duplicados y en
 * el orden recibido. Si no es un array devuelve null (sin selección explícita).
 */
async function normalizarSeleccionCuentas(seleccion, idEmpresa, tx = prisma) {
  if (!Array.isArray(seleccion)) return null;
  const ids = [...new Set(seleccion.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return [];
  const validas = new Set((await cuentasDeEmpresa(idEmpresa, tx)).map(c => c.id));
  return ids.filter(id => validas.has(id));
}

/** Cuentas a imprimir en el PDF de una versión (ver cabecera). */
async function cuentasParaPdf(seleccion, idEmpresa) {
  const deEmpresa = await cuentasDeEmpresa(idEmpresa);
  if (!Array.isArray(seleccion)) return deEmpresa;
  const porId = new Map(deEmpresa.map(c => [c.id, c]));
  return seleccion.map(id => porId.get(Number(id))).filter(Boolean);
}

module.exports = { idEmpresaEfectiva, cuentasDeEmpresa, normalizarSeleccionCuentas, cuentasParaPdf };
