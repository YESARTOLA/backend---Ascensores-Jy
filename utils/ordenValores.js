/**
 * Comparación de valores para ordenar filas en memoria.
 *
 * Es la misma regla que usa el frontend (src/utils/ordenTabla.js) para las
 * tablas que se ordenan en el navegador: si un listado se ordena unas veces en
 * el servidor y otras en el cliente, el resultado tiene que ser el mismo.
 *
 *  - Vacíos (null, undefined, '', NaN) van SIEMPRE al final, suba o baje el
 *    orden: «sin fecha» o «sin técnico» no son ni lo más ni lo menos.
 *  - Números y textos numéricos (los Decimal de Prisma llegan como texto o como
 *    Decimal) se comparan como números.
 *  - Fechas (Date o ISO) se comparan por instante.
 *  - El resto, como texto en español: sin distinguir mayúsculas ni tildes y con
 *    los números internos en orden natural (OT-2 antes que OT-10).
 */

const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });
const RE_NUMERO = /^-?\d+(\.\d+)?$/;
const RE_FECHA_ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function normalizar(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isNaN(v) ? null : v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) { const t = v.getTime(); return Number.isNaN(t) ? null : t; }
  // Prisma.Decimal y similares
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  const s = String(v).trim();
  if (s === '') return null;
  if (RE_NUMERO.test(s)) return parseFloat(s);
  if (RE_FECHA_ISO.test(s)) { const t = Date.parse(s); if (!Number.isNaN(t)) return t; }
  return s;
}

/**
 * Compara a con b en la dirección dada. Los vacíos quedan al final en ambas.
 */
function compararValores(a, b, dir = 'asc') {
  const va = normalizar(a);
  const vb = normalizar(b);
  if (va === null && vb === null) return 0;
  if (va === null) return 1;
  if (vb === null) return -1;
  let r;
  if (typeof va === 'number' && typeof vb === 'number') r = va - vb;
  else r = collator.compare(String(va), String(vb));
  return dir === 'desc' ? -r : r;
}

/**
 * Devuelve una copia ordenada (estable) de `filas` según `valor(fila)`.
 */
function ordenarFilas(filas, valor, dir = 'asc') {
  return filas
    .map((fila, i) => ({ fila, i, v: valor(fila) }))
    .sort((x, y) => compararValores(x.v, y.v, dir) || x.i - y.i)
    .map(x => x.fila);
}

module.exports = { compararValores, ordenarFilas, normalizar };
