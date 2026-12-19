/**
 * Documentación por cuota de las cotizaciones de Proyectos.
 *
 * Cada cuota del plan de pagos guarda su documentación en cuatro tipos:
 * factura, constancia de pago, detracción y documentos adicionales, con uno o
 * varios archivos por tipo (p. ej. varias facturas de una misma cuota). Pensado
 * para las cotizaciones de proyectos anteriores, que se aprueban en el sistema
 * con los pagos ya hechos.
 *
 * Esa documentación vive SOLO en Cotizaciones (tbl_cotizaciones_cuotas_documentos):
 * al aprobar no se copia al proyecto y no aparece en Cobros ni Contabilidad.
 *
 * Espejo en el frontend: src/utils/documentosCuotaCotizacion.js.
 */

const TIPOS_DOCUMENTO_CUOTA = [
  { codigo: 'factura', etiqueta: 'Factura' },
  { codigo: 'constancia_pago', etiqueta: 'Constancia de pago' },
  { codigo: 'detraccion', etiqueta: 'Detracción' },
  { codigo: 'adicional', etiqueta: 'Documento adicional' }
];

const CODIGOS_DOCUMENTO_CUOTA = TIPOS_DOCUMENTO_CUOTA.map(t => t.codigo);

function esTipoDocumentoCuota(codigo) {
  return CODIGOS_DOCUMENTO_CUOTA.includes(codigo);
}

function etiquetaDocumentoCuota(codigo) {
  return TIPOS_DOCUMENTO_CUOTA.find(t => t.codigo === codigo)?.etiqueta || codigo;
}

// Solo las cotizaciones de Proyectos (categoría funcional del tipo padre)
// llevan documentación por cuota.
function admiteDocumentosCuota(cot) {
  return cot?.tipo_servicio?.categoria_funcional === 'PROYECTOS';
}

// Números de cuota de una versión: los de su plan de pagos o, si se cobra en
// un solo pago, la cuota 1 (la misma regla con que crearCobroInicial arma el
// cobro al aprobar).
function numerosCuotaDeVersion(version) {
  const plan = Array.isArray(version?.plan_cuotas) ? version.plan_cuotas : [];
  if (plan.length === 0) return [1];
  return plan.map(c => Number(c.numero_cuota)).filter(n => Number.isInteger(n) && n > 0);
}

// Cuotas a las que se puede adjuntar: las de cualquier versión vigente de la
// cotización. Los documentos se ligan al número de cuota y no a la versión,
// así que una cuota que solo existe en otra versión sigue siendo válida.
function numerosCuotaDeCotizacion(versiones) {
  const numeros = new Set();
  for (const v of versiones || []) {
    for (const n of numerosCuotaDeVersion(v)) numeros.add(n);
  }
  return numeros;
}

module.exports = {
  TIPOS_DOCUMENTO_CUOTA,
  CODIGOS_DOCUMENTO_CUOTA,
  esTipoDocumentoCuota,
  etiquetaDocumentoCuota,
  admiteDocumentosCuota,
  numerosCuotaDeVersion,
  numerosCuotaDeCotizacion
};
