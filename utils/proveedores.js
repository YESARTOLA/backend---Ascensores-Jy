/**
 * Reglas del registro de PROVEEDORES (punto único; espejo en el frontend:
 * src/utils/proveedores.js).
 *
 *   - Razón social y/o nombre: al menos uno (empresa o persona).
 *   - RUC / DNI: opcional; si viene, 11 dígitos (RUC) u 8 (DNI). El tipo se
 *     deduce del largo y no se guarda aparte. No se repite entre proveedores
 *     activos.
 *   - Servicios: lista libre con un catálogo base (Venta, Reparación, Pintura,
 *     Soldador). Lo escrito que coincide con el catálogo (sin importar
 *     mayúsculas ni tildes) se guarda con la grafía del catálogo.
 *   - Teléfono: fijo, celular o extranjero (dígitos, «+», paréntesis, espacios
 *     y guiones; máx. 15 dígitos).
 *   - Distrito/provincia: código de ubigeo del catálogo oficial.
 */

const SERVICIOS_PROVEEDOR = ['Venta', 'Reparación', 'Pintura', 'Soldador'];

const MAX_SERVICIOS = 20;
const MAX_LARGO_SERVICIO = 60;
const MAX_DIGITOS_TELEFONO = 15;
const MAX_LARGO_TELEFONO = 30;

const LONGITUD_DOCUMENTO = { 8: 'DNI', 11: 'RUC' };

class ErrorProveedor extends Error {}

const texto = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const textoONull = (v, max) => {
  const t = texto(v);
  return t ? t.slice(0, max) : null;
};
// Texto multilínea (producto, dirección): conserva saltos, recorta extremos.
const parrafoONull = (v) => {
  const t = String(v ?? '').replace(/\r\n/g, '\n').trim();
  return t || null;
};

/** Clave de comparación: minúsculas y sin tildes. */
const claveServicio = (s) => texto(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** 'RUC' | 'DNI' | null según el largo del número. */
function tipoDocumentoProveedor(numero) {
  return LONGITUD_DOCUMENTO[String(numero || '').length] || null;
}

function normalizarDocumento(v) {
  const bruto = texto(v);
  if (!bruto) return null;
  const digitos = bruto.replace(/\D/g, '');
  if (digitos.length !== bruto.replace(/[\s.-]/g, '').length || !tipoDocumentoProveedor(digitos)) {
    throw new ErrorProveedor('El RUC debe tener 11 dígitos y el DNI 8.');
  }
  return digitos;
}

function normalizarServicios(v) {
  const lista = Array.isArray(v) ? v : (v == null || v === '' ? [] : [v]);
  const vistos = new Set();
  const salida = [];
  for (const bruto of lista) {
    const t = texto(bruto);
    if (!t) continue;
    if (t.length > MAX_LARGO_SERVICIO) {
      throw new ErrorProveedor(`Cada servicio admite hasta ${MAX_LARGO_SERVICIO} caracteres.`);
    }
    const clave = claveServicio(t);
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    salida.push(SERVICIOS_PROVEEDOR.find(s => claveServicio(s) === clave) || t);
  }
  if (salida.length > MAX_SERVICIOS) {
    throw new ErrorProveedor(`Un proveedor admite hasta ${MAX_SERVICIOS} servicios.`);
  }
  return salida;
}

function normalizarTelefono(v) {
  const t = texto(v);
  if (!t) return null;
  if (!/^\+?[\d()\s-]+$/.test(t)) {
    throw new ErrorProveedor('El teléfono solo admite dígitos, «+» al inicio, paréntesis, espacios y guiones.');
  }
  const digitos = t.replace(/\D/g, '').length;
  if (digitos === 0 || digitos > MAX_DIGITOS_TELEFONO || t.length > MAX_LARGO_TELEFONO) {
    throw new ErrorProveedor(`El teléfono admite hasta ${MAX_DIGITOS_TELEFONO} dígitos.`);
  }
  return t;
}

/**
 * Datos limpios del proveedor a partir del body. Lanza ErrorProveedor con un
 * mensaje para el usuario si algo no es válido. `codigo_ubigeo` se valida
 * contra el catálogo en el controller (necesita la base).
 */
function datosProveedor(d = {}) {
  const datos = {
    razon_social: textoONull(d.razon_social, 200),
    nombre: textoONull(d.nombre, 150),
    numero_documento: normalizarDocumento(d.numero_documento),
    servicios: normalizarServicios(d.servicios),
    producto: parrafoONull(d.producto),
    direccion: parrafoONull(d.direccion),
    codigo_ubigeo: texto(d.codigo_ubigeo) || null,
    telefono: normalizarTelefono(d.telefono)
  };
  if (!datos.razon_social && !datos.nombre) {
    throw new ErrorProveedor('Indica la razón social o el nombre del proveedor.');
  }
  return datos;
}

module.exports = {
  SERVICIOS_PROVEEDOR,
  ErrorProveedor,
  tipoDocumentoProveedor,
  normalizarServicios,
  datosProveedor
};
