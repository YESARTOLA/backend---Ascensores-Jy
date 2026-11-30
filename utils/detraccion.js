/**
 * Detracción (SPOT) de los abonos — regla ÚNICA.
 *
 * Al registrar un abono, Contabilidad indica el PORCENTAJE de detracción que el
 * cliente descuenta de ese abono. El abono se imputa al cobro por su monto
 * COMPLETO (cuotas, saldo y estado del cobro no cambian por la detracción): la
 * detracción es la parte de ese monto que el cliente no transfiere a la cuenta
 * de la empresa sino que deposita aparte, en la cuenta de detracciones del
 * Banco de la Nación, muchas veces días o semanas después del abono.
 *
 * Por eso se controla por separado:
 *   · tbl_pagos.porcentaje_detraccion / monto_detraccion → lo que va a ser de
 *     detracción, fijado al registrar (o corregir) el abono;
 *   · tbl_pagos_detracciones → los depósitos de esa detracción (uno o varios);
 *   · pagado / pendiente / estado → se DERIVAN de los depósitos activos (aquí),
 *     nunca se guardan, para que no puedan desincronizarse.
 *
 * Montos en centavos enteros (mismo criterio que el resto de cobros) para no
 * arrastrar el error del float.
 */

const aCentavos = (n) => Math.round(Number(n || 0) * 100);
const aSoles = (c) => Number((c / 100).toFixed(2));

const ESTADO_DETRACCION = {
  SIN: 'Sin detracción',
  PENDIENTE: 'Pendiente',
  PARCIAL: 'Parcial',
  PAGADA: 'Pagada'
};

/** Depósitos activos de un abono, con su cuenta y su constancia. */
const INCLUDE_PAGOS_DETRACCION = {
  where: { estado: 1 },
  include: { cuenta_bancaria: true, archivo: true },
  orderBy: [{ fecha_pago: 'asc' }, { id: 'asc' }]
};

function errorHttp(mensaje, codigoHttp = 400) {
  const err = new Error(mensaje);
  err.codigoHttp = codigoHttp;
  return err;
}

/**
 * Porcentaje de detracción recibido de la UI: null si viene vacío o en 0 (sin
 * detracción); si no, un número con 2 decimales entre 0 y 100 (exclusivo).
 * Lanza un error 400 si no es un número válido.
 */
function normalizarPorcentajeDetraccion(valor) {
  if (valor === null || valor === undefined || String(valor).trim() === '') return null;
  const n = Number(String(valor).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n >= 100) {
    throw errorHttp('El porcentaje de detracción debe ser un número mayor que 0 y menor que 100');
  }
  if (n === 0) return null;
  return Number(n.toFixed(2));
}

/**
 * Monto de detracción que corresponde a un abono: `monto × porcentaje / 100`.
 * En soles se redondea a soles enteros, porque SUNAT recibe los depósitos de
 * detracción sin decimales; en otra moneda se deja con 2 decimales. Si el
 * redondeo lo dejara en 0 (abono muy chico), se usa el importe exacto.
 * Espejo en el frontend: src/utils/detraccion.js (montoDetraccionSugerido).
 */
function montoDetraccionSugerido(monto, porcentaje, moneda = 'PEN') {
  const pct = Number(porcentaje);
  const base = Number(monto);
  if (!Number.isFinite(pct) || pct <= 0 || !Number.isFinite(base) || base <= 0) return 0;
  const exactoCents = Math.round(base * pct); // base × pct / 100, en centavos
  if (String(moneda || 'PEN').toUpperCase() === 'PEN') {
    const enteroCents = Math.round(exactoCents / 100) * 100;
    if (enteroCents > 0) return aSoles(enteroCents);
  }
  return aSoles(exactoCents);
}

/**
 * Detracción de un abono a partir de lo que manda la UI.
 *  - Sin porcentaje → sin detracción ({ null, 0 }).
 *  - Con porcentaje → el monto enviado (la UI lo precalcula y permite
 *    ajustarlo) o, si no viene, el sugerido. Debe ser > 0 y no superar el
 *    monto del abono.
 * Lanza errores 400 con mensaje para el usuario.
 *
 * @returns {{ porcentaje_detraccion: number|null, monto_detraccion: number }}
 */
function resolverDetraccion({ monto, porcentaje, montoDetraccion, moneda }) {
  const pct = normalizarPorcentajeDetraccion(porcentaje);
  if (pct === null) {
    if (montoDetraccion !== undefined && montoDetraccion !== null && String(montoDetraccion).trim() !== '' && Number(montoDetraccion) > 0) {
      throw errorHttp('Indica el porcentaje de detracción');
    }
    return { porcentaje_detraccion: null, monto_detraccion: 0 };
  }
  let cents;
  if (montoDetraccion === undefined || montoDetraccion === null || String(montoDetraccion).trim() === '') {
    cents = aCentavos(montoDetraccionSugerido(monto, pct, moneda));
  } else {
    const n = Number(String(montoDetraccion).replace(',', '.'));
    if (!Number.isFinite(n)) throw errorHttp('Monto de detracción inválido');
    cents = aCentavos(n);
  }
  if (cents <= 0) throw errorHttp('El monto de la detracción debe ser mayor que cero');
  if (cents > aCentavos(monto)) throw errorHttp('La detracción no puede ser mayor que el monto del abono');
  return { porcentaje_detraccion: pct, monto_detraccion: aSoles(cents) };
}

/** Suma (en centavos) de los depósitos ACTIVOS de una lista. */
const centavosPagados = (pagosDetraccion) => (pagosDetraccion || [])
  .filter(d => d.estado === undefined || d.estado === 1)
  .reduce((acc, d) => acc + aCentavos(d.monto), 0);

/**
 * Situación de la detracción de un abono, derivada de sus depósitos activos
 * (`pago.pagos_detraccion`, ver INCLUDE_PAGOS_DETRACCION).
 *
 * @returns {{ porcentaje, monto, pagado, pendiente, estado, fecha_ultimo_pago }}
 */
function resumenDetraccionPago(pago) {
  const totalCents = aCentavos(pago?.monto_detraccion);
  const depositos = (pago?.pagos_detraccion || []).filter(d => d.estado === undefined || d.estado === 1);
  const pagadoCents = centavosPagados(depositos);
  const pendienteCents = Math.max(0, totalCents - pagadoCents);
  let estado;
  if (totalCents <= 0) estado = ESTADO_DETRACCION.SIN;
  else if (pendienteCents === 0) estado = ESTADO_DETRACCION.PAGADA;
  else if (pagadoCents > 0) estado = ESTADO_DETRACCION.PARCIAL;
  else estado = ESTADO_DETRACCION.PENDIENTE;
  const fechaUltimo = depositos.reduce((max, d) => {
    const f = d.fecha_pago ? new Date(d.fecha_pago) : null;
    return f && (!max || f > max) ? f : max;
  }, null);
  return {
    porcentaje: pago?.porcentaje_detraccion != null ? Number(pago.porcentaje_detraccion) : null,
    monto: aSoles(totalCents),
    pagado: aSoles(pagadoCents),
    pendiente: aSoles(pendienteCents),
    estado,
    fecha_ultimo_pago: fechaUltimo
  };
}

/**
 * Totales de detracción de los abonos de un cobro (todos en la moneda del
 * cobro): lo que hay en detracción, lo depositado y lo que falta depositar.
 */
function resumenDetraccionCobro(pagos) {
  let totalCents = 0, pagadoCents = 0, pendienteCents = 0, abonos = 0, abonosPendientes = 0;
  for (const p of pagos || []) {
    const r = resumenDetraccionPago(p);
    if (r.estado === ESTADO_DETRACCION.SIN) continue;
    abonos++;
    totalCents += aCentavos(r.monto);
    pagadoCents += aCentavos(r.pagado);
    pendienteCents += aCentavos(r.pendiente);
    if (aCentavos(r.pendiente) > 0) abonosPendientes++;
  }
  return {
    total: aSoles(totalCents),
    pagado: aSoles(pagadoCents),
    pendiente: aSoles(pendienteCents),
    abonos,
    abonos_pendientes: abonosPendientes
  };
}

module.exports = {
  ESTADO_DETRACCION,
  INCLUDE_PAGOS_DETRACCION,
  normalizarPorcentajeDetraccion,
  montoDetraccionSugerido,
  resolverDetraccion,
  centavosPagados,
  resumenDetraccionPago,
  resumenDetraccionCobro
};
