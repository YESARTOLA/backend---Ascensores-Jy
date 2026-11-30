const prisma = require('../config/prisma');
const { registrarAuditoria } = require('../utils/auditoria');
const { paginarArray } = require('../utils/paginacion');
const { parseYMDLima, parseYMDFinDiaLima } = require('../utils/tiempo');
const { MONEDA_POR_DEFECTO, normalizarMoneda } = require('../utils/catalogosBancarios');
const { esFacturaActiva } = require('../utils/estadoFactura');
const { porServicioOPlanAscensorEdificioWhere, conAlcance } = require('../utils/alcanceUsuario');
const { bajaArchivoEnTx, purgarObjetosWasabi } = require('../utils/reversionEliminacion');
const {
  ESTADO_DETRACCION, INCLUDE_PAGOS_DETRACCION, resumenDetraccionPago
} = require('../utils/detraccion');

/**
 * Control de DETRACCIONES de los abonos (Gestión de cobros → Detracciones y
 * detalle del cobro).
 *
 * La detracción se fija al registrar el abono (porcentaje y monto en
 * tbl_pagos); el cliente la deposita después, en uno o varios depósitos
 * (tbl_pagos_detracciones). Aquí se listan los abonos con detracción —con lo
 * depositado y lo que falta— y se registran, corrigen o quitan los depósitos.
 * La regla de pagado / pendiente / estado vive en utils/detraccion.js.
 */

const aCentavos = (n) => Math.round(Number(n || 0) * 100);
const aSoles = (c) => Number((c / 100).toFixed(2));

const documentoCliente = (cliente) => (
  cliente?.numero_documento ? `${cliente.tipo_documento || ''} ${cliente.numero_documento}`.trim() : null
);
const etiquetaPlan = (plan) => `Plan de mantenimiento${plan ? ` #${plan.id}` : ''}`;

/** Mismo validador de día que cobrosController (fecha real, sin desfase). */
function fechaYMDValida(valor) {
  const s = String(valor || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

function errorHttp(mensaje, codigoHttp = 400) {
  const err = new Error(mensaje);
  err.codigoHttp = codigoHttp;
  return err;
}

// Datos visibles del sitio y del servicio/plan del cobro (para identificar el abono).
const SELECT_ASCENSORES = {
  where: { estado: 1 },
  select: { ascensor: { select: { edificio: { select: { nombre: true } } } } }
};
const SELECT_COBRO = {
  id: true, moneda: true, estado_cobro: true,
  cliente: { select: { id: true, nombre: true, tipo_documento: true, numero_documento: true } },
  servicio: {
    select: {
      id: true, codigo: true, titulo: true,
      tipo_servicio: { select: { nombre: true } },
      ascensores: SELECT_ASCENSORES
    }
  },
  mantenimiento_plan: {
    select: { id: true, tipo_servicio: { select: { nombre: true } }, ascensores: SELECT_ASCENSORES }
  },
  facturas: { where: { estado: 1 }, select: { numero_factura: true, estado_factura: true, fecha_emision: true } }
};

/** Fila del control de detracciones: un abono con detracción. */
function aFila(p) {
  const r = resumenDetraccionPago(p);
  const cobro = p.cobro || {};
  const servicio = cobro.servicio || null;
  const plan = cobro.mantenimiento_plan || null;
  const edificio = [...(servicio?.ascensores || []), ...(plan?.ascensores || [])]
    .map(a => a.ascensor?.edificio?.nombre).find(Boolean) || null;
  const facturas = (cobro.facturas || [])
    .filter(esFacturaActiva)
    // La más reciente primero (la que muestra la celda y usa el orden).
    .sort((a, b) => new Date(b.fecha_emision || 0) - new Date(a.fecha_emision || 0))
    .map(f => f.numero_factura)
    .filter(Boolean);
  return {
    id: p.id,
    id_pago: p.id,
    id_cobro: p.id_cobro,
    numero_abono: p.numero_abono,
    fecha_abono: p.fecha_pago,
    monto_abono: Number(p.monto),
    metodo_pago: p.metodo_pago,
    cuenta_abono: p.cuenta_bancaria ? { nombre: p.cuenta_bancaria.nombre, banco: p.cuenta_bancaria.banco } : null,
    porcentaje: r.porcentaje,
    monto_detraccion: r.monto,
    pagado: r.pagado,
    pendiente: r.pendiente,
    estado_detraccion: r.estado,
    fecha_ultimo_pago: r.fecha_ultimo_pago,
    // Lo que el cliente transfiere a la cuenta de la empresa por este abono.
    neto_abono: aSoles(aCentavos(p.monto) - aCentavos(r.monto)),
    moneda: cobro.moneda || MONEDA_POR_DEFECTO,
    estado_cobro: cobro.estado_cobro || null,
    cliente: cobro.cliente || null,
    servicio: servicio ? { id: servicio.id, codigo: servicio.codigo, titulo: servicio.titulo } : null,
    mantenimiento_plan: plan ? { id: plan.id } : null,
    tipo_servicio: servicio?.tipo_servicio?.nombre || plan?.tipo_servicio?.nombre || null,
    edificio,
    facturas,
    pagos_detraccion: (p.pagos_detraccion || []).map(d => ({
      id: d.id,
      monto: Number(d.monto),
      fecha_pago: d.fecha_pago,
      numero_constancia: d.numero_constancia,
      observaciones: d.observaciones,
      id_cuenta_bancaria: d.id_cuenta_bancaria,
      cuenta_bancaria: d.cuenta_bancaria
        ? { id: d.cuenta_bancaria.id, nombre: d.cuenta_bancaria.nombre, banco: d.cuenta_bancaria.banco, numero_cuenta: d.cuenta_bancaria.numero_cuenta }
        : null,
      id_archivo_constancia: d.id_archivo_constancia,
      archivo: d.archivo || null
    }))
  };
}

/** Columnas ordenables: cada valor es el que muestra su celda (Detracciones.jsx). */
const ORDENES_DETRACCIONES = {
  cliente: f => f.cliente?.nombre,
  documento: f => documentoCliente(f.cliente),
  edificio: f => f.edificio,
  servicio: f => (f.servicio ? f.servicio.codigo : etiquetaPlan(f.mantenimiento_plan)),
  factura: f => f.facturas[0],
  fecha_abono: f => f.fecha_abono,
  abono: f => f.monto_abono,
  porcentaje: f => f.porcentaje,
  detraccion: f => f.monto_detraccion,
  // Sin depósitos / sin saldo la celda muestra «—»: cuentan como vacío.
  pagado: f => (f.pagado > 0 ? f.pagado : null),
  pendiente: f => (f.pendiente > 0 ? f.pendiente : null),
  estado: f => f.estado_detraccion,
  ultimo_pago: f => f.fecha_ultimo_pago
};

// Filtro de estado: «por_pagar» = todo lo que aún debe algo (pendiente o parcial).
const FILTROS_ESTADO = {
  por_pagar: f => aCentavos(f.pendiente) > 0,
  pendiente: f => f.estado_detraccion === ESTADO_DETRACCION.PENDIENTE,
  parcial: f => f.estado_detraccion === ESTADO_DETRACCION.PARCIAL,
  pagada: f => f.estado_detraccion === ESTADO_DETRACCION.PAGADA
};

/**
 * Totales del recorte filtrado (sin paginar), POR MONEDA —la cartera mezcla
 * PEN y USD—, con la forma de CardMetrica: lo que hay en detracción, lo ya
 * depositado y lo que falta depositar.
 */
function resumenDetracciones(filas) {
  const grupo = () => ({ cantidad: 0, cents: new Map() });
  const total = grupo(), pagado = grupo(), pendiente = grupo();
  const sumar = (g, moneda, cents) => {
    if (cents === 0) return;
    g.cents.set(moneda, (g.cents.get(moneda) || 0) + cents);
  };
  for (const f of filas) {
    total.cantidad++;
    sumar(total, f.moneda, aCentavos(f.monto_detraccion));
    sumar(pagado, f.moneda, aCentavos(f.pagado));
    sumar(pendiente, f.moneda, aCentavos(f.pendiente));
    if (f.estado_detraccion === ESTADO_DETRACCION.PAGADA) pagado.cantidad++;
    if (aCentavos(f.pendiente) > 0) pendiente.cantidad++;
  }
  const salida = (g) => ({
    cantidad: g.cantidad,
    montos: [...g.cents.entries()]
      .map(([moneda, cents]) => ({ moneda, total: aSoles(cents) }))
      .sort((a, b) => b.total - a.total)
  });
  return { total: salida(total), pagado: salida(pagado), pendiente: salida(pendiente) };
}

/**
 * GET /cobros/detracciones — abonos con detracción, con lo depositado y lo que
 * falta. Filtros: q (cliente, RUC/DNI, edificio, servicio, factura, N° de
 * constancia), id_cliente, moneda, estado (por_pagar | pendiente | parcial |
 * pagada), fecha_desde / fecha_hasta (fecha del abono), sort/dir, page/pageSize.
 * Devuelve además `resumen` (totales del recorte) y `por_pagar` (cuántos
 * abonos deben algo con el resto de filtros, para el botón «Por pagar»).
 */
const listar = async (req, res) => {
  try {
    const { q, id_cliente, moneda, estado, fecha_desde, fecha_hasta } = req.query;

    const cobroWhere = { estado: 1 };
    if (id_cliente) cobroWhere.id_cliente = Number(id_cliente);
    const monedaFiltro = normalizarMoneda(moneda);
    if (monedaFiltro) cobroWhere.moneda = monedaFiltro;
    // Alcance por tipo de edificio (Administrador), igual que Gestión de cobros.
    conAlcance(cobroWhere, porServicioOPlanAscensorEdificioWhere(req.user));

    const where = { estado: 1, monto_detraccion: { gt: 0 }, cobro: { is: cobroWhere } };
    const desde = fechaYMDValida(fecha_desde);
    const hasta = fechaYMDValida(fecha_hasta);
    if (desde || hasta) {
      where.fecha_pago = {};
      if (desde) where.fecha_pago.gte = parseYMDLima(desde);
      if (hasta) where.fecha_pago.lte = parseYMDFinDiaLima(hasta);
    }

    const pagos = await prisma.tbl_pagos.findMany({
      where,
      orderBy: [{ fecha_pago: 'desc' }, { id: 'desc' }],
      include: {
        cuenta_bancaria: true,
        pagos_detraccion: INCLUDE_PAGOS_DETRACCION,
        cobro: { select: SELECT_COBRO }
      }
    });
    let filas = pagos.map(aFila);

    if (q) {
      const ql = String(q).toLowerCase();
      const incluye = (v) => v != null && String(v).toLowerCase().includes(ql);
      filas = filas.filter(f =>
        incluye(f.cliente?.nombre) ||
        incluye(f.cliente?.numero_documento) ||
        incluye(f.edificio) ||
        incluye(f.servicio?.codigo) ||
        incluye(f.servicio?.titulo) ||
        f.facturas.some(incluye) ||
        f.pagos_detraccion.some(d => incluye(d.numero_constancia))
      );
    }

    // «Por pagar» se cuenta ANTES de su propio filtro: el botón dice cuántos
    // quedarían con el resto de filtros activos.
    const porPagar = filas.filter(FILTROS_ESTADO.por_pagar).length;
    if (FILTROS_ESTADO[estado]) filas = filas.filter(FILTROS_ESTADO[estado]);

    res.json({
      ...paginarArray(filas, req.query, { ordenes: ORDENES_DETRACCIONES }),
      resumen: resumenDetracciones(filas),
      por_pagar: porPagar
    });
  } catch (err) {
    console.error('[detracciones.listar]', err);
    res.status(500).json({ error: 'Error al listar las detracciones' });
  }
};

/** Abono activo de un cobro activo, con sus depósitos de detracción activos. */
async function cargarAbono(idCobro, idPago) {
  return prisma.tbl_pagos.findFirst({
    where: { id: idPago, id_cobro: idCobro, estado: 1, cobro: { is: { estado: 1 } } },
    include: { pagos_detraccion: { where: { estado: 1 } }, cobro: { select: { id: true, moneda: true } } }
  });
}

/**
 * Valida los datos de un depósito de detracción. `maxCents` = lo que aún se
 * puede depositar (lo pendiente; al corregir, más lo que ese depósito ya
 * tenía). `idArchivoActual` evita revalidar la constancia que ya tenía.
 */
async function validarDeposito(d, { maxCents, idArchivoActual = null }) {
  const monto = Number(String(d.monto ?? '').replace(',', '.'));
  if (!Number.isFinite(monto) || aCentavos(monto) <= 0) throw errorHttp('El monto depositado debe ser mayor que cero');
  if (aCentavos(monto) > maxCents) {
    throw errorHttp(`El depósito no puede superar lo que falta pagar de la detracción (${aSoles(maxCents).toFixed(2)})`);
  }
  const fechaYMD = fechaYMDValida(d.fecha_pago);
  if (!fechaYMD) throw errorHttp('Indica una fecha de depósito válida');

  const numeroConstancia = d.numero_constancia ? String(d.numero_constancia).trim().slice(0, 60) || null : null;
  const observaciones = d.observaciones ? String(d.observaciones).trim() || null : null;

  const idCuenta = d.id_cuenta_bancaria ? Number(d.id_cuenta_bancaria) : null;
  if (idCuenta) {
    const cuenta = await prisma.tbl_cuentas_bancarias.findFirst({ where: { id: idCuenta, estado: 1 } });
    if (!cuenta) throw errorHttp('Cuenta bancaria no encontrada o inactiva');
  }
  const idArchivo = d.id_archivo_constancia ? Number(d.id_archivo_constancia) : null;
  if (idArchivo && idArchivo !== idArchivoActual) {
    const archivo = await prisma.tbl_archivos.findFirst({ where: { id: idArchivo, estado: 1 } });
    if (!archivo) throw errorHttp('Constancia no encontrada');
  }
  return {
    monto: aSoles(aCentavos(monto)),
    fechaYMD,
    numero_constancia: numeroConstancia,
    id_cuenta_bancaria: idCuenta,
    id_archivo_constancia: idArchivo,
    observaciones
  };
}

const responderError = (res, err, mensaje) => {
  if (err.codigoHttp) return res.status(err.codigoHttp).json({ error: err.message });
  console.error(`[detracciones] ${mensaje}`, err);
  return res.status(500).json({ error: `${mensaje}: ${err.message}` });
};

/**
 * POST /cobros/:id/pagos/:idPago/detraccion — registra un depósito de la
 * detracción de un abono (completo o parcial, hasta lo que falta).
 * Body: { monto, fecha_pago: 'YYYY-MM-DD', numero_constancia?,
 *         id_cuenta_bancaria?, id_archivo_constancia?, observaciones? }
 */
const registrarDeposito = async (req, res) => {
  try {
    const idCobro = Number(req.params.id);
    const idPago = Number(req.params.idPago);
    const pago = await cargarAbono(idCobro, idPago);
    if (!pago) return res.status(404).json({ error: 'Abono no encontrado' });
    if (aCentavos(pago.monto_detraccion) <= 0) {
      return res.status(400).json({ error: 'Este abono no tiene detracción registrada' });
    }
    const pendienteCents = aCentavos(resumenDetraccionPago(pago).pendiente);
    if (pendienteCents <= 0) return res.status(400).json({ error: 'La detracción de este abono ya está pagada' });

    const datos = await validarDeposito(req.body || {}, { maxCents: pendienteCents });
    const creado = await prisma.tbl_pagos_detracciones.create({
      data: {
        id_pago: idPago,
        monto: datos.monto,
        fecha_pago: parseYMDLima(datos.fechaYMD),
        numero_constancia: datos.numero_constancia,
        id_cuenta_bancaria: datos.id_cuenta_bancaria,
        id_archivo_constancia: datos.id_archivo_constancia,
        observaciones: datos.observaciones,
        registrado_por: req.user.id,
        user_id_registration: req.user.id
      }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_pagos_detracciones', id_entidad: creado.id,
      accion: 'CREATE',
      valor_nuevo: {
        id_cobro: idCobro, id_pago: idPago, numero_abono: pago.numero_abono,
        monto: datos.monto, fecha_pago: datos.fechaYMD, numero_constancia: datos.numero_constancia,
        id_cuenta_bancaria: datos.id_cuenta_bancaria, id_archivo_constancia: datos.id_archivo_constancia,
        pendiente: aSoles(pendienteCents - aCentavos(datos.monto))
      },
      ip: req.ip
    });
    res.status(201).json({ ok: true, data: creado });
  } catch (err) {
    responderError(res, err, 'Error al registrar el pago de la detracción');
  }
};

/**
 * PUT /cobros/:id/pagos/:idPago/detraccion/:idDeposito — corrige un depósito
 * (Super Admin y Contabilidad). Mismo body que el registro; la constancia
 * reemplazada o quitada se da de baja.
 */
const editarDeposito = async (req, res) => {
  try {
    const idCobro = Number(req.params.id);
    const idPago = Number(req.params.idPago);
    const idDeposito = Number(req.params.idDeposito);
    const pago = await cargarAbono(idCobro, idPago);
    if (!pago) return res.status(404).json({ error: 'Abono no encontrado' });
    const deposito = pago.pagos_detraccion.find(x => x.id === idDeposito);
    if (!deposito) return res.status(404).json({ error: 'Pago de detracción no encontrado' });

    // Lo que puede valer este depósito: lo que falta más lo que ya tenía.
    const maxCents = aCentavos(resumenDetraccionPago(pago).pendiente) + aCentavos(deposito.monto);
    const datos = await validarDeposito(req.body || {}, { maxCents, idArchivoActual: deposito.id_archivo_constancia });
    const archivoReemplazado = deposito.id_archivo_constancia && deposito.id_archivo_constancia !== datos.id_archivo_constancia
      ? deposito.id_archivo_constancia
      : null;

    const wasabiKeys = await prisma.$transaction(async (tx) => {
      await tx.tbl_pagos_detracciones.update({
        where: { id: idDeposito },
        data: {
          monto: datos.monto,
          fecha_pago: parseYMDLima(datos.fechaYMD),
          numero_constancia: datos.numero_constancia,
          id_cuenta_bancaria: datos.id_cuenta_bancaria,
          id_archivo_constancia: datos.id_archivo_constancia,
          observaciones: datos.observaciones,
          user_id_modification: req.user.id, date_time_modification: new Date()
        }
      });
      return archivoReemplazado ? [await bajaArchivoEnTx(tx, archivoReemplazado, req.user.id)] : [];
    });
    await purgarObjetosWasabi(wasabiKeys);
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_pagos_detracciones', id_entidad: idDeposito,
      accion: 'UPDATE',
      valor_anterior: {
        monto: Number(deposito.monto), fecha_pago: deposito.fecha_pago.toISOString().slice(0, 10),
        numero_constancia: deposito.numero_constancia, id_cuenta_bancaria: deposito.id_cuenta_bancaria,
        id_archivo_constancia: deposito.id_archivo_constancia, observaciones: deposito.observaciones
      },
      valor_nuevo: {
        id_cobro: idCobro, id_pago: idPago,
        monto: datos.monto, fecha_pago: datos.fechaYMD, numero_constancia: datos.numero_constancia,
        id_cuenta_bancaria: datos.id_cuenta_bancaria, id_archivo_constancia: datos.id_archivo_constancia,
        observaciones: datos.observaciones
      },
      ip: req.ip
    });
    res.json({ ok: true });
  } catch (err) {
    responderError(res, err, 'Error al corregir el pago de la detracción');
  }
};

/**
 * DELETE /cobros/:id/pagos/:idPago/detraccion/:idDeposito — quita un depósito
 * registrado por error (Super Admin y Contabilidad). Baja lógica, auditada; su
 * constancia se da de baja. Lo que cubría vuelve a quedar pendiente.
 */
const eliminarDeposito = async (req, res) => {
  try {
    const idCobro = Number(req.params.id);
    const idPago = Number(req.params.idPago);
    const idDeposito = Number(req.params.idDeposito);
    const pago = await cargarAbono(idCobro, idPago);
    if (!pago) return res.status(404).json({ error: 'Abono no encontrado' });
    const deposito = pago.pagos_detraccion.find(x => x.id === idDeposito);
    if (!deposito) return res.status(404).json({ error: 'Pago de detracción no encontrado' });

    const wasabiKeys = await prisma.$transaction(async (tx) => {
      await tx.tbl_pagos_detracciones.update({
        where: { id: idDeposito },
        data: { estado: 0, user_id_modification: req.user.id, date_time_modification: new Date() }
      });
      return deposito.id_archivo_constancia ? [await bajaArchivoEnTx(tx, deposito.id_archivo_constancia, req.user.id)] : [];
    });
    await purgarObjetosWasabi(wasabiKeys);
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_pagos_detracciones', id_entidad: idDeposito,
      accion: 'DELETE',
      valor_anterior: {
        id_cobro: idCobro, id_pago: idPago, numero_abono: pago.numero_abono,
        monto: Number(deposito.monto), fecha_pago: deposito.fecha_pago.toISOString().slice(0, 10),
        numero_constancia: deposito.numero_constancia, id_cuenta_bancaria: deposito.id_cuenta_bancaria,
        id_archivo_constancia: deposito.id_archivo_constancia
      },
      ip: req.ip
    });
    res.json({ ok: true });
  } catch (err) {
    responderError(res, err, 'Error al quitar el pago de la detracción');
  }
};

module.exports = { listar, registrarDeposito, editarDeposito, eliminarDeposito };
