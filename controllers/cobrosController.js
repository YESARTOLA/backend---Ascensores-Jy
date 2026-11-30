const prisma = require('../config/prisma');
const { registrarAuditoria } = require('../utils/auditoria');
const { cambiarEstadoServicio, estadoServicioDesdeCobro, estaServicioFinalizado, resincronizarServicioConCobro } = require('../utils/estadoServicio');
const { diffDiasLima, parseYMDLima, parseYMDFinDiaLima, inicioDelDiaLima, ymdLima } = require('../utils/tiempo');
const { sincronizarRecordatorioCobro } = require('../utils/recordatoriosAuto');
const { paginarArray } = require('../utils/paginacion');
const { METODOS_PAGO, METODOS_PAGO_CODIGOS, METODOS_REQUIEREN_CUENTA, MONEDA_POR_DEFECTO, normalizarMoneda } = require('../utils/catalogosBancarios');
const { ESTADO_FACTURACION_SIN, esFacturaActiva } = require('../utils/estadoFactura');
const { bajaArchivoEnTx, purgarObjetosWasabi } = require('../utils/reversionEliminacion');
const { INCLUDE_DOCUMENTOS, bajaDocumentosDeFacturasEnTx } = require('../utils/documentosFactura');
const { vincularDocumentosPagoEnTx, sincronizarDocumentosPagoEnTx, bajaDocumentosDeAbonosEnTx } = require('../utils/documentosPago');
const { elegibilidadContable } = require('../utils/elegibilidadContable');
const { detalleMensualPorCuota } = require('../utils/planMantenimientoMensual');
const { sincronizarServiciosDeCobroPlan } = require('../utils/facturacionServiciosPlan');
const { porServicioOPlanAscensorEdificioWhere, conAlcance } = require('../utils/alcanceUsuario');
const { whereCobroConMonto, whereCuotaConMonto } = require('../utils/montoACobrar');
const { whereAprobadaEnRango } = require('../utils/estadoCotizacion');
const { fechaUltimoAbono, sincronizarFechasPagoCuotas } = require('../utils/fechaPagoCuotas');
const { aplicarCambioMontoAbono } = require('../utils/recalculoCobro');
const { INCLUDE_HISTORIAL_INICIO, fechasServicioContable } = require('../utils/fechaServicioContable');
const {
  INCLUDE_PAGOS_DETRACCION, resolverDetraccion, centavosPagados,
  resumenDetraccionPago, resumenDetraccionCobro
} = require('../utils/detraccion');

const ETIQUETA_POR_METODO = Object.fromEntries(METODOS_PAGO.map(m => [m.codigo, m.etiqueta]));

const diffDays = (d1, d2) => diffDiasLima(d1, d2);

// Los montos se almacenan en Decimal(12,2); convertir a centavos (enteros)
// evita residuos de IEEE 754 al sumar/restar cuotas y abonos, que provocaban
// que un cobro totalmente pagado quedara como "Parcialmente pagado" (saldo
// computado como 0.0000000001 en vez de 0 exacto).
const aCentavos = (n) => Math.round(Number(n || 0) * 100);
const aSoles = (c) => Number((c / 100).toFixed(2));

function calcularMetricas(cobro) {
  const ahora = new Date();
  let dias_proximo = null, dias_mora = 0, vencido = false;
  if (cobro.fecha_proximo_abono && Number(cobro.saldo_pendiente) > 0) {
    dias_proximo = diffDays(cobro.fecha_proximo_abono, ahora);
    if (dias_proximo < 0) {
      dias_mora = Math.abs(dias_proximo);
      vencido = true;
      dias_proximo = 0;
    }
  }
  return { ...cobro, dias_proximo, dias_mora, vencido, abonos_por_cuenta: agruparAbonosPorCuenta(cobro.pagos) };
}

/**
 * Agrupa los pagos por cuenta bancaria. Los pagos sin cuenta se agrupan
 * por método de pago (Efectivo, Otro, etc.). Suma en centavos para evitar
 * residuos de IEEE 754. Devuelve array ordenado por total descendente.
 */
function agruparAbonosPorCuenta(pagos) {
  if (!Array.isArray(pagos) || pagos.length === 0) return [];
  const grupos = new Map();
  for (const p of pagos) {
    let key, label;
    if (p.id_cuenta_bancaria && p.cuenta_bancaria) {
      key = `c:${p.id_cuenta_bancaria}`;
      label = p.cuenta_bancaria.nombre;
    } else {
      const metodo = p.metodo_pago || 'Otro';
      key = `m:${metodo}`;
      label = ETIQUETA_POR_METODO[metodo] || metodo;
    }
    const actual = grupos.get(key) || { key, label, id_cuenta_bancaria: p.id_cuenta_bancaria || null, metodo_pago: p.id_cuenta_bancaria ? null : p.metodo_pago, total_cents: 0 };
    actual.total_cents += aCentavos(p.monto);
    grupos.set(key, actual);
  }
  return Array.from(grupos.values())
    .map(g => ({ key: g.key, label: g.label, id_cuenta_bancaria: g.id_cuenta_bancaria, metodo_pago: g.metodo_pago, total: aSoles(g.total_cents) }))
    .sort((a, b) => b.total - a.total);
}

/**
 * Factura activa más reciente de un cobro: la que la tabla de cobros muestra en
 * "Fecha de emisión" y "Serie y N° factura". Ordenar por otra distinta de la que
 * se ve descolocaría la lista.
 */
function facturaVigente(cobro) {
  const facturas = (cobro?.facturas || []).filter(f => f.estado !== 0);
  if (facturas.length === 0) return null;
  return facturas.reduce(
    (max, f) => ((f.fecha_emision || '') > (max.fecha_emision || '') ? f : max),
    facturas[0]
  );
}

// RUC / DNI del cliente tal como lo pintan las tablas ("RUC 20…").
const documentoCliente = (cliente) => (
  cliente?.numero_documento ? `${cliente.tipo_documento || ''} ${cliente.numero_documento}`.trim() : null
);

// Celda «Servicio» de un cobro o cuota de plan (sin servicio propio).
const etiquetaPlan = (plan) => `Plan de mantenimiento${plan ? ` #${plan.id}` : ''}`;

/**
 * Columnas ordenables de Gestión de cobros (paginarArray, sobre las filas ya
 * calculadas): cada valor es el que muestra su celda en Cobros.jsx. Los vacíos
 * van al final en ambos sentidos (utils/ordenValores.js).
 */
const ORDENES_COBROS = {
  // «Fecha de servicio»: la programación, la fecha principal de la celda.
  fecha_servicio: c => c.fecha_programacion,
  // Emisión y número de la factura vigente, la que muestra la fila.
  fecha_emision: c => facturaVigente(c)?.fecha_emision,
  factura: c => facturaVigente(c)?.numero_factura,
  documento: c => documentoCliente(c.cliente),
  cliente: c => c.cliente?.nombre,
  // Mismo edificio que la celda: el primero de los ascensores del servicio o del plan.
  edificio: c => (c.servicio?.ascensores || c.mantenimiento_plan?.ascensores || [])
    .map(a => a.ascensor?.edificio?.nombre).find(Boolean),
  tipo_servicio: c => c.servicio?.tipo_servicio?.nombre || c.mantenimiento_plan?.tipo_servicio?.nombre,
  servicio: c => (c.servicio ? c.servicio.codigo : etiquetaPlan(c.mantenimiento_plan)),
  // Con archivo de OT pero sin número, la celda muestra «OT».
  ot: c => c.servicio?.numero_ot || (c.servicio?.archivo_ot ? 'OT' : null),
  precio: c => c.monto_total,
  abonos: c => c.total_abonado,
  saldo: c => c.saldo_pendiente,
  // «Cuenta del abono»: la primera de la lista (la de mayor importe).
  cuenta: c => c.abonos_por_cuenta?.[0]?.label,
  estado: c => c.estado_cobro,
  // «Cuotas (P/T)»: por las pagadas.
  cuotas: c => c.cuotas_pagadas,
  proximo: c => c.fecha_proximo_abono,
  // Sin mora la celda muestra «—»: cuenta como vacío.
  mora: c => (c.dias_mora > 0 ? c.dias_mora : null)
};

/**
 * Persiste el estado real del cobro (Vencido / En mora) cuando aplica.
 * Solo modifica si el estado base permite la transición (no toca Pagado/Cerrado/Incobrable).
 */
async function persistirEstadoMora(cobro) {
  if (!cobro || !cobro.fecha_proximo_abono) return cobro;
  if (['Pagado', 'Cerrado', 'Incobrable', 'Sin cobro'].includes(cobro.estado_cobro)) return cobro;
  if (Number(cobro.saldo_pendiente) <= 0) return cobro;
  const ahora = new Date();
  const dias = diffDays(cobro.fecha_proximo_abono, ahora);
  let nuevoEstado = cobro.estado_cobro;
  if (dias < 0 && Math.abs(dias) >= 30) nuevoEstado = 'En mora';
  else if (dias < 0) nuevoEstado = 'Vencido';
  if (nuevoEstado !== cobro.estado_cobro) {
    await prisma.tbl_cobros.update({ where: { id: cobro.id }, data: { estado_cobro: nuevoEstado } });
    cobro.estado_cobro = nuevoEstado;
  }
  return cobro;
}

/**
 * ¿A este cobro le falta cobrar? Es el criterio ÚNICO de "Por cobrar": lo usan
 * el contador de la tarjeta "Pendientes a cobrar" y el botón de filtro
 * homónimo, de modo que pulsarlo deja en la tabla exactamente los cobros que la
 * tarjeta cuenta.
 *
 * Un cobro está abierto mientras su saldo no sea cero — incluidos los
 * parcialmente pagados, que siguen debiendo. Se compara en centavos para no
 * arrastrar el error del float (mismo criterio que el resto del módulo).
 */
const estaPorCobrar = (c) => aCentavos(c.saldo_pendiente) !== 0;

/**
 * Resumen de cobranza del conjunto de cobros YA FILTRADO (sin paginar): los dos
 * indicadores de la cabecera de Gestión de cobros.
 *
 * El criterio es el DINERO, no el estado del cobro:
 *   · cobrados   → todo lo abonado, incluidos los abonos parciales de cobros que
 *                  siguen abiertos. La cantidad, en cambio, son los cobros ya
 *                  saldados (saldo 0).
 *   · pendientes → el saldo que falta cobrar, y la cantidad de cobros abiertos.
 *
 * Así los dos importes suman exactamente la cartera facturada del filtro: el par
 * se lee como "cuánto entró / cuánto falta". Si el monto de cobrados contara
 * solo los cobros saldados, el dinero abonado a cuenta no aparecería en ningún
 * lado y los cards no cuadrarían con el total.
 *
 * Los montos se agrupan POR MONEDA: la cartera tiene cobros en PEN y en USD, y
 * un único total mezclándolos sería un número falso. Se suma en centavos para
 * no arrastrar el error del float (mismo criterio que el resto del módulo).
 */
function resumenCobranza(cobros) {
  const cobrados = { cantidad: 0, cents: new Map() };
  const pendientes = { cantidad: 0, cents: new Map() };
  const acumular = (grupo, moneda, cents) => {
    if (cents === 0) return;
    grupo.cents.set(moneda, (grupo.cents.get(moneda) || 0) + cents);
  };

  for (const c of cobros) {
    const moneda = c.moneda || MONEDA_POR_DEFECTO;
    const saldo = aCentavos(c.saldo_pendiente);
    const abonado = aCentavos(c.total_abonado);
    if (estaPorCobrar(c)) pendientes.cantidad++;
    else cobrados.cantidad++;
    acumular(cobrados, moneda, abonado);
    acumular(pendientes, moneda, saldo);
  }

  const aSalida = (g) => ({
    cantidad: g.cantidad,
    montos: [...g.cents.entries()]
      .map(([moneda, cents]) => ({ moneda, total: aSoles(cents) }))
      .sort((a, b) => b.total - a.total)
  });
  return { cobrados: aSalida(cobrados), pendientes: aSalida(pendientes) };
}

const listar = async (req, res) => {
  try {
    const {
      q, estado_cobro, vencidos, en_mora, pagados, pendientes,
      id_cliente, id_tipo_servicio, id_proyecto,
      tipo_categoria, situacion_cobro, por_cobrar, banco, id_cuenta_bancaria,
      moneda, monto_min, monto_max, numero_cuotas,
      aprobacion_desde, aprobacion_hasta
    } = req.query;

    // Solo cobros con importe: los de S/ 0.00 (gratuitos, planes sin ningún mes
    // aprobado) no son cartera. Ver utils/montoACobrar.js.
    const where = { estado: 1, ...whereCobroConMonto() };
    if (estado_cobro) where.estado_cobro = estado_cobro;
    if (id_cliente) where.id_cliente = Number(id_cliente);
    if (id_proyecto) where.id_servicio = Number(id_proyecto);
    // Filtro "N° de cobros": en cuántas cuotas se cobra (el total de la columna
    // "Cuotas (P/T)"). Coincidencia exacta; un valor no entero o < 1 se ignora.
    const nCuotas = Number(numero_cuotas);
    if (Number.isInteger(nCuotas) && nCuotas >= 1) where.numero_cuotas = nCuotas;
    // Filtro por moneda del cobro: es la divisa de sus tres importes (facturado,
    // abonado y saldo) y la que agrupa el resumen de cobranza, así que recortar
    // por ella deja tarjetas y tabla en una sola moneda. Un código fuera del
    // catálogo se ignora (normalizarMoneda devuelve null).
    const monedaFiltro = normalizarMoneda(moneda);
    if (monedaFiltro) where.moneda = monedaFiltro;

    const filtroServicio = {};
    if (id_tipo_servicio) filtroServicio.id_tipo_servicio = Number(id_tipo_servicio);
    // Rango por FECHA DE APROBACIÓN de la cotización que originó el cobro
    // (servicio → cotización → versión Aprobada), con el mismo criterio que el
    // listado de Cotizaciones. Los cobros sin cotización — planes de
    // mantenimiento, servicios directos, atenciones rápidas — no tienen esa
    // fecha y quedan fuera mientras el rango esté puesto.
    const aprobadaEnRango = whereAprobadaEnRango({ desde: aprobacion_desde, hasta: aprobacion_hasta });
    if (aprobadaEnRango) filtroServicio.cotizacion = { is: aprobadaEnRango };
    if (Object.keys(filtroServicio).length > 0) where.servicio = filtroServicio;
    // Alcance por tipo de edificio (Administrador): el cobro cuelga de un servicio
    // o de un plan de mantenimiento; se muestra si llega a un tipo permitido.
    conAlcance(where, porServicioOPlanAscensorEdificioWhere(req.user));

    const cobros = await prisma.tbl_cobros.findMany({
      where,
      orderBy: { id: 'desc' },
      include: {
        cliente: true,
        servicio: {
          include: {
            tipo_servicio: true,
            cotizacion: { select: { id: true, codigo: true } },
            ascensores: { where: { estado: 1 }, include: { ascensor: { include: { edificio: true } } } },
            asignaciones: { where: { estado: 1 }, include: { tecnico: true } },
            // La OT vive en el servicio (relación "ServicioOt"), no en su folder contable.
            archivo_ot: true,
            servicio_realizado: true,
            // Inicio real (primer paso a "En curso"): la fecha de EJECUCIÓN que
            // "Fecha de servicio" muestra bajo la de programación.
            historial_estados: INCLUDE_HISTORIAL_INICIO
          }
        },
        // Cobro de plan de mantenimiento (sin servicio): se muestra con el plan,
        // su tipo de servicio y los ascensores que cubre.
        mantenimiento_plan: {
          include: {
            tipo_servicio: true,
            ascensores: { where: { estado: 1 }, include: { ascensor: { include: { edificio: true } } } }
          }
        },
        pagos: { where: { estado: 1 }, include: { cuenta_bancaria: true }, orderBy: { id: 'desc' } },
        cuotas: { where: { estado: 1 } },
        facturas: true
      }
    });
    // Persistir mora antes de calcular
    for (const c of cobros) await persistirEstadoMora(c);
    // "Fecha de servicio": programación (principal) y ejecución (debajo, solo si
    // ya arrancó), con el mismo criterio que Contabilidad. Un cobro de plan no
    // tiene servicio propio (cubre varias visitas) y queda sin fechas.
    let data = cobros.map(c => ({
      ...calcularMetricas(c),
      ...(c.servicio ? fechasServicioContable(c.servicio) : { fecha_programacion: null, fecha_ejecucion: null })
    }));

    if (q) {
      const ql = q.toLowerCase();
      // Nombres de edificio/obra del cobro. Se llega al sitio por dos caminos
      // según el origen: los ascensores del servicio, o los del plan de
      // mantenimiento cuando el cobro es del plan (esos no tienen servicio).
      const edificiosDe = (c) => [...(c.servicio?.ascensores || []), ...(c.mantenimiento_plan?.ascensores || [])]
        .map(sa => sa.ascensor?.edificio?.nombre)
        .filter(Boolean);
      // Buscador amplio: cliente, nombre del edificio/obra, código/título del
      // servicio, documento (RUC/DNI) y número/serie de factura (numero_factura
      // tiene formato "F001-000123", por lo que un término de serie o de número
      // coincide).
      data = data.filter(c =>
        c.cliente?.nombre?.toLowerCase().includes(ql) ||
        edificiosDe(c).some(n => n.toLowerCase().includes(ql)) ||
        c.servicio?.codigo?.toLowerCase().includes(ql) ||
        c.servicio?.titulo?.toLowerCase().includes(ql) ||
        c.cliente?.numero_documento?.toLowerCase().includes(ql) ||
        (c.facturas || []).some(f => f.numero_factura?.toLowerCase().includes(ql))
      );
    }
    // Filtro por tipo de servicio: correctivo | preventivo (mantenimiento, incluye
    // cobros de plan) | proyecto.
    if (tipo_categoria) {
      data = data.filter(c => {
        const modulo = c.servicio?.tipo_servicio?.modulo_asociado;
        if (tipo_categoria === 'proyecto') return c.servicio?.tipo_registro === 'proyecto';
        if (tipo_categoria === 'correctivo') return modulo === 'correctivo';
        if (tipo_categoria === 'preventivo') return modulo === 'mantenimiento' || (!c.servicio && !!c.mantenimiento_plan);
        return true;
      });
    }
    // Filtro por cuenta bancaria: cobros con al menos un abono recibido en ESA
    // cuenta (número de cuenta concreto, no solo el banco). `banco` se mantiene
    // por compatibilidad con enlaces/consumidores previos.
    if (id_cuenta_bancaria) {
      const idCuenta = Number(id_cuenta_bancaria);
      data = data.filter(c => (c.pagos || []).some(p => p.id_cuenta_bancaria === idCuenta));
    } else if (banco) {
      data = data.filter(c => (c.pagos || []).some(p => p.cuenta_bancaria?.banco === banco));
    }
    // Filtro por monto facturado (monto_total del cobro). Rango inclusivo; cada
    // extremo es opcional. Se compara en centavos para evitar el error del float.
    if (monto_min !== undefined && monto_min !== '') {
      const min = aCentavos(monto_min);
      if (!Number.isNaN(min)) data = data.filter(c => aCentavos(c.monto_total) >= min);
    }
    if (monto_max !== undefined && monto_max !== '') {
      const max = aCentavos(monto_max);
      if (!Number.isNaN(max)) data = data.filter(c => aCentavos(c.monto_total) <= max);
    }
    // Filtro de situación de cobro (opciones consolidadas).
    if (situacion_cobro) {
      data = data.filter(c => {
        const saldo = aCentavos(c.saldo_pendiente);
        const abonado = aCentavos(c.total_abonado);
        if (situacion_cobro === 'cancelado') return saldo === 0;
        if (situacion_cobro === 'parcial') return abonado > 0 && saldo > 0;
        if (situacion_cobro === 'vencido') return c.vencido;
        if (situacion_cobro === 'pendiente') return saldo > 0 && abonado === 0;
        return true;
      });
    }
    // Botón "Por cobrar" del encabezado: mismo predicado que cuenta la tarjeta
    // "Pendientes a cobrar". Es más amplio que la opción "Pendiente" del select
    // de situación, que además exige que no haya ningún abono.
    if (por_cobrar === '1') data = data.filter(estaPorCobrar);
    // Filtros legacy (compatibilidad; la UI ahora usa `situacion_cobro`).
    if (vencidos === '1') data = data.filter(c => c.vencido);
    if (en_mora === '1') data = data.filter(c => c.dias_mora > 0);
    if (pagados === '1') data = data.filter(c => Number(c.saldo_pendiente) === 0);
    if (pendientes === '1') data = data.filter(c => Number(c.saldo_pendiente) > 0);

    // El resumen se calcula sobre `data` YA FILTRADA y ANTES de paginar: los
    // indicadores describen todo el recorte que el usuario eligió, no las 25
    // filas que alcanza a ver. El orden por columna (`sort`/`dir`) se aplica a
    // todo el recorte antes de cortar la página.
    res.json({ ...paginarArray(data, req.query, { ordenes: ORDENES_COBROS }), resumen_cobranza: resumenCobranza(data) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar cobros' });
  }
};

const obtener = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const cobro = await prisma.tbl_cobros.findUnique({
      where: { id },
      include: {
        cliente: true,
        servicio: { include: { tipo_servicio: true, ascensores: { where: { estado: 1 }, include: { ascensor: true } } } },
        mantenimiento_plan: {
          include: {
            tipo_servicio: true,
            ascensores: { where: { estado: 1 }, include: { ascensor: true } }
          }
        },
        pagos: {
          where: { estado: 1 },
          include: { archivo: true, cuenta_bancaria: true, documentos: INCLUDE_DOCUMENTOS, pagos_detraccion: INCLUDE_PAGOS_DETRACCION },
          orderBy: { id: 'desc' }
        },
        cuotas: { where: { estado: 1 }, orderBy: { numero_cuota: 'asc' }, include: { facturas: { where: { estado: 1 } } } },
        recordatorios: { orderBy: { id: 'desc' } },
        facturas: { include: { archivo: true, documentos: INCLUDE_DOCUMENTOS, cuota: true } }
      }
    });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });
    await persistirEstadoMora(cobro);
    // La "Fecha pago" de las cuotas y el "último abono" se derivan de los
    // abonos (regla única en utils/fechaPagoCuotas.js). Si lo guardado quedó
    // desfasado (histórico anterior a la regla) se corrige aquí mismo.
    await sincronizarFechasPagoCuotas(prisma, cobro, null);

    const aprobacionCotizacion = await obtenerAprobacionCotizacion(cobro.servicio?.id_cotizacion);
    // Cobro de PLAN de mantenimiento: cada cuota es UN MES y se paga una sola
    // vez, pero lleva el detalle de todos los mantenimientos de ese mes (qué
    // ascensor, cuántas veces y en qué fechas). El desglose se deriva del
    // cronograma del plan — no se duplica en la cuota — y va adjunto a cada una.
    const detallePorCuota = await detalleMensualPorCuota(prisma, cobro.id_mantenimiento_plan);
    const metricas = calcularMetricas(cobro);
    if (detallePorCuota.size > 0) {
      metricas.cuotas = (metricas.cuotas || []).map(c => ({
        ...c,
        detalle_mensual: detallePorCuota.get(c.id) || null
      }));
    }
    // Detracción de cada abono (lo que hay, lo depositado y lo que falta) y su
    // total del cobro: derivados de los depósitos (utils/detraccion.js).
    metricas.pagos = (metricas.pagos || []).map(p => ({ ...p, detraccion: resumenDetraccionPago(p) }));
    metricas.resumen_detraccion = resumenDetraccionCobro(cobro.pagos);
    res.json({ data: { ...metricas, aprobacion_cotizacion: aprobacionCotizacion } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener cobro' });
  }
};

/**
 * Devuelve los datos de aprobación de la cotización que originó el cobro:
 * observaciones generales y plan_cuotas (con observación por cuota) tal como
 * quedaron al aprobar (o re-aprobar) la versión. Sin cotización, retorna null.
 *
 * Se prefiere la versión Aprobada más reciente. Si no se encontró ninguna
 * Aprobada (caso histórico raro), se cae a la versión activa con mayor número.
 */
async function obtenerAprobacionCotizacion(idCotizacion) {
  if (!idCotizacion) return null;
  const cotizacion = await prisma.tbl_cotizaciones.findUnique({
    where: { id: Number(idCotizacion) },
    select: { codigo: true }
  });
  if (!cotizacion) return null;
  const version = await prisma.tbl_cotizaciones_versiones.findFirst({
    where: { id_cotizacion: Number(idCotizacion), estado: 1, estado_version: 'Aprobado' },
    orderBy: [{ fecha_aprobacion: 'desc' }, { numero_version: 'desc' }],
    select: {
      numero_version: true, observaciones: true, plan_cuotas: true,
      tiene_cuotas: true, fecha_aprobacion: true
    }
  });
  if (!version) return null;
  return {
    codigo_cotizacion: cotizacion.codigo,
    numero_version: version.numero_version,
    fecha_aprobacion: version.fecha_aprobacion,
    observaciones: version.observaciones || null,
    tiene_cuotas: Boolean(version.tiene_cuotas),
    plan_cuotas: Array.isArray(version.plan_cuotas) ? version.plan_cuotas : null
  };
}

/**
 * Actualiza el plan de cuotas de un cobro respetando:
 *
 *  - Inmutabilidad dinámica: las cuotas existentes con pagos parciales/totales
 *    o con factura asociada quedan blindadas. Su monto, fecha y posición no
 *    pueden cambiar y deben enviarse intactas desde el cliente (o no enviarse,
 *    en cuyo caso se conservan).
 *  - Regla de suma según saldo_variable del cobro:
 *      · false (default) → suma de cuotas = monto_total original. Permite
 *        redistribuir cuotas pendientes pero el total no se mueve.
 *      · true → la suma puede ser mayor o menor al monto_total cotizado. El
 *        monto_total del cobro se recalcula y se sincroniza con
 *        precio_interno del servicio para que reportes y dashboard reflejen
 *        lo realmente cobrable.
 *    En ambos casos la suma de cuotas pagadas/facturadas debe respetarse
 *    como piso mínimo (no puede reducirse el total por debajo de lo ya
 *    comprometido).
 */
const actualizarPlanCuotas = async (req, res) => {
  try {
    const id = Number(req.params.id);
    // numero_cuotas se ignora — el total se deriva siempre de cuotas.length.
    const { fecha_proximo_abono, cuotas } = req.body;
    const cobro = await prisma.tbl_cobros.findUnique({
      where: { id },
      include: {
        cuotas: { where: { estado: 1 }, include: { facturas: { where: { estado: 1 } } } }
      }
    });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });
    // Un cobro cerrado es inmutable: no se puede reestructurar su plan de cuotas.
    // La UI oculta el botón "Plan de cuotas" en estado Cerrado; este guard cubre
    // el acceso directo a la API.
    if (cobro.estado_cobro === 'Cerrado') {
      return res.status(409).json({ error: 'El cobro está cerrado; no se puede modificar el plan de cuotas' });
    }
    // Cobro de PLAN de mantenimiento: sus cuotas son los MESES del plan y las
    // gobierna la aprobación mes a mes (una cuota por mes, por el monto mensual
    // pactado). Reestructurarlas aquí rompería la correspondencia cuota ↔ mes
    // de la que cuelgan el detalle de visitas y la facturación.
    if (cobro.id_mantenimiento_plan) {
      return res.status(409).json({
        error: 'Este cobro pertenece a un plan de mantenimiento: sus cuotas son los meses del plan. Apruebe o ajuste los meses desde el plan.'
      });
    }

    const pagadas = cobro.cuotas_pagadas;
    const cuotasArrIn = Array.isArray(cuotas) ? cuotas : [];

    // Cuotas blindadas: pagadas (parcial o total) o con factura asociada.
    const cuotaBlindada = (c) =>
      Number(c.monto_pagado) > 0 || (Array.isArray(c.facturas) && c.facturas.length > 0);
    const cuotasBlindadas = cobro.cuotas.filter(cuotaBlindada);
    const idsBlindadas = new Set(cuotasBlindadas.map(c => c.id));

    // Las cuotas blindadas deben venir en el payload con su id, mismo monto y
    // misma fecha. Si no vienen, las preservamos automáticamente al final para
    // que un cliente desactualizado no las pierda.
    const cuotasIn = cuotasArrIn.map(c => ({
      id: c.id ? Number(c.id) : null,
      numero_cuota: Number(c.numero_cuota),
      fecha_vencimiento: c.fecha_vencimiento,
      monto: Number(c.monto || 0)
    }));
    const idsEnPayload = new Set(cuotasIn.filter(c => c.id).map(c => c.id));
    for (const blind of cuotasBlindadas) {
      const enviada = cuotasIn.find(c => c.id === blind.id);
      if (!enviada) continue; // Se reincorpora abajo si no viene.
      if (Math.abs(enviada.monto - Number(blind.monto)) > 0.01) {
        return res.status(400).json({
          error: `Cuota ${blind.numero_cuota} está blindada (pagada/facturada) — no se puede cambiar su monto.`
        });
      }
      // Comparar como YYYY-MM-DD. Columnas @db.Date llegan de Prisma como Date
      // a UTC midnight; tomar la porción ISO UTC preserva el día sin desfase
      // por TZ (ymdLima retrocede un día en Lima -05:00).
      const fechaIn = String(enviada.fecha_vencimiento).slice(0, 10);
      const fechaBlind = new Date(blind.fecha_vencimiento).toISOString().slice(0, 10);
      if (fechaIn !== fechaBlind) {
        return res.status(400).json({
          error: `Cuota ${blind.numero_cuota} está blindada (pagada/facturada) — no se puede cambiar su fecha.`
        });
      }
    }
    const blindadasNoEnviadas = cuotasBlindadas.filter(b => !idsEnPayload.has(b.id));
    const cuotasFinales = [
      ...blindadasNoEnviadas.map(b => ({
        id: b.id,
        numero_cuota: b.numero_cuota,
        fecha_vencimiento: b.fecha_vencimiento,
        monto: Number(b.monto)
      })),
      ...cuotasIn
    ];
    // Renumerar al final por orden de vencimiento para evitar huecos.
    cuotasFinales.sort((a, b) => new Date(a.fecha_vencimiento) - new Date(b.fecha_vencimiento));
    cuotasFinales.forEach((c, i) => { c.numero_cuota = i + 1; });

    if (cuotasFinales.length === 0) {
      return res.status(400).json({ error: 'Debe definir al menos una cuota' });
    }
    const sumaCuotas = cuotasFinales.reduce((acc, c) => acc + c.monto, 0);
    const minimoComprometido = cuotasBlindadas.reduce((acc, c) => acc + Number(c.monto), 0);

    if (cobro.saldo_variable) {
      // En modo variable la suma puede subir o bajar, pero nunca por debajo
      // de lo ya comprometido (pagado/facturado).
      if (sumaCuotas < minimoComprometido - 0.01) {
        return res.status(400).json({
          error: `La suma de cuotas (S/ ${sumaCuotas.toFixed(2)}) no puede ser menor a lo ya comprometido (S/ ${minimoComprometido.toFixed(2)})`
        });
      }
    } else {
      const objetivo = Number(cobro.monto_total);
      if (Math.abs(sumaCuotas - objetivo) > 0.01) {
        return res.status(400).json({
          error: `La suma de las cuotas (S/ ${sumaCuotas.toFixed(2)}) debe ser exactamente S/ ${objetivo.toFixed(2)}`
        });
      }
    }

    const nuevoMontoTotal = cobro.saldo_variable
      ? Number(sumaCuotas.toFixed(2))
      : Number(cobro.monto_total);
    const totalAbonado = Number(cobro.total_abonado);
    const nuevoSaldo = Math.max(0, Number((nuevoMontoTotal - totalAbonado).toFixed(2)));
    const totalCuotasReal = cuotasFinales.length;
    const proximaPendiente = cuotasFinales.find(c => {
      const blind = cobro.cuotas.find(x => x.id === c.id);
      return !blind || Number(blind.monto_pagado) < Number(blind.monto);
    });
    // Asegurar Date — las cuotas nuevas traen fecha_vencimiento como string.
    let nuevaFechaProximo = null;
    if (fecha_proximo_abono) {
      nuevaFechaProximo = parseYMDLima(fecha_proximo_abono);
    } else if (proximaPendiente) {
      nuevaFechaProximo = typeof proximaPendiente.fecha_vencimiento === 'string'
        ? parseYMDLima(proximaPendiente.fecha_vencimiento)
        : proximaPendiente.fecha_vencimiento;
    }

    // Reemplazo atómico: borrar las no-blindadas y crear las nuevas. Las
    // blindadas se actualizan in-place para preservar su id y los vínculos
    // con facturas existentes.
    const noBlindadasNuevas = cuotasFinales.filter(c => !idsBlindadas.has(c.id));

    await prisma.$transaction([
      prisma.tbl_cobros_cuotas.deleteMany({
        where: { id_cobro: id, id: { notIn: Array.from(idsBlindadas) } }
      }),
      // Reasignar numero_cuota a blindadas según el nuevo orden global.
      ...cuotasFinales
        .filter(c => idsBlindadas.has(c.id))
        .map(c => prisma.tbl_cobros_cuotas.update({
          where: { id: c.id },
          data: { numero_cuota: c.numero_cuota, user_id_modification: req.user.id, date_time_modification: new Date() }
        })),
      ...noBlindadasNuevas.map(cu =>
        prisma.tbl_cobros_cuotas.create({
          data: {
            id_cobro: id,
            numero_cuota: cu.numero_cuota,
            fecha_vencimiento: typeof cu.fecha_vencimiento === 'string'
              ? parseYMDLima(cu.fecha_vencimiento)
              : cu.fecha_vencimiento,
            monto: cu.monto,
            user_id_registration: req.user.id
          }
        })
      ),
      prisma.tbl_cobros.update({
        where: { id },
        data: {
          monto_total: nuevoMontoTotal,
          saldo_pendiente: nuevoSaldo,
          numero_cuotas: totalCuotasReal,
          cuotas_faltantes: Math.max(0, totalCuotasReal - pagadas),
          fecha_proximo_abono: nuevaFechaProximo,
          estado_cobro: cobro.estado_cobro === 'Pendiente de iniciar' ? 'En gestión' : cobro.estado_cobro,
          user_id_modification: req.user.id, date_time_modification: new Date()
        }
      }),
      // Sincroniza precio_interno del servicio solo si el cobro es variable y
      // el monto cambió. Mantiene la regla "el cobro manda" para reportes y
      // dashboard.
      ...(cobro.saldo_variable && Math.abs(nuevoMontoTotal - Number(cobro.monto_total)) > 0.01
        ? [prisma.tbl_servicios_proyectos.update({
            where: { id: cobro.id_servicio },
            data: { precio_interno: nuevoMontoTotal, user_id_modification: req.user.id, date_time_modification: new Date() }
          })]
        : [])
    ]);
    sincronizarRecordatorioCobro(id).catch(err => console.error('Sync rec cobro:', err));
    // El saldo pudo cambiar sin pasar por un abono: realinear el estado del
    // servicio y el estado global de su cotización.
    resincronizarServicioConCobro(cobro.id_servicio, req.user.id, 'Plan de cuotas actualizado')
      .catch(err => console.error('Sync servicio/estado_global tras plan de cuotas:', err));

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar plan de cuotas: ' + err.message });
  }
};

const registrarPago = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const d = req.body;
    const cobro = await prisma.tbl_cobros.findUnique({
      where: { id }, include: {
        pagos: { where: { estado: 1 } },
        cuotas: { where: { estado: 1 } },
        servicio: { include: { servicio_realizado: true, tipo_servicio: true } }
      }
    });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });

    // Cobro de plan de mantenimiento: facturación única del plan, disponible desde
    // que se crea el plan → siempre elegible (no depende de un servicio).
    const esCobroDePlan = !!cobro.id_mantenimiento_plan;
    // Regla ÚNICA de elegibilidad (solo cobros por servicio): no se registran
    // abonos contra servicios aún no habilitados para Contabilidad.
    if (!esCobroDePlan) {
      const elegibilidad = elegibilidadContable({ servicio: cobro.servicio, servicioRealizado: cobro.servicio?.servicio_realizado });
      if (!elegibilidad.habilitado) {
        return res.status(400).json({ error: elegibilidad.motivo || 'El servicio no está habilitado para cobro' });
      }
    }

    // Un correctivo marcado "Con factura" (requiere_factura=1) no admite abonos
    // hasta que exista una factura del servicio (primero facturar, luego cobrar).
    // "Correctivo" se detecta por el módulo del tipo de servicio (cubre también
    // los correctivos originados en una cotización, cuyo origen es 'cotizacion').
    const esCorrectivoCobro = cobro.servicio?.tipo_servicio?.modulo_asociado === 'correctivo'
      || cobro.servicio?.origen === 'correctivo';
    if (esCorrectivoCobro && cobro.servicio?.requiere_factura === 1) {
      const facturaExistente = await prisma.tbl_facturas.findFirst({ where: { id_servicio: cobro.id_servicio, estado: 1 } });
      if (!facturaExistente) {
        return res.status(400).json({ error: 'Este correctivo requiere factura: agregue una factura al cobro antes de registrar abonos.' });
      }
    }

    const monto = Number(d.monto);
    if (!monto || monto <= 0) return res.status(400).json({ error: 'Monto debe ser mayor a cero' });

    const montoCents = aCentavos(monto);
    const saldoCents = aCentavos(cobro.saldo_pendiente);
    if (montoCents > saldoCents && req.user.rol_codigo !== 'super_admin') {
      return res.status(400).json({ error: 'El abono excede el saldo. Solo Super Admin puede sobrepasarlo' });
    }

    // Detracción: el porcentaje que el cliente descuenta de este abono y
    // deposita aparte. No cambia la imputación del abono (se aplica completo
    // al cobro); se controla con sus depósitos (utils/detraccion.js).
    const detraccion = resolverDetraccion({
      monto, porcentaje: d.porcentaje_detraccion, montoDetraccion: d.monto_detraccion, moneda: cobro.moneda
    });

    const metodoPago = String(d.metodo_pago || 'Efectivo');
    if (!METODOS_PAGO_CODIGOS.includes(metodoPago)) {
      return res.status(400).json({ error: `Método de pago inválido. Valores permitidos: ${METODOS_PAGO_CODIGOS.join(', ')}` });
    }

    let idCuentaBancaria = d.id_cuenta_bancaria ? Number(d.id_cuenta_bancaria) : null;
    if (METODOS_REQUIEREN_CUENTA.includes(metodoPago)) {
      if (!idCuentaBancaria) {
        return res.status(400).json({ error: `El método "${metodoPago}" requiere seleccionar una cuenta bancaria` });
      }
    }
    if (idCuentaBancaria) {
      const cuenta = await prisma.tbl_cuentas_bancarias.findFirst({
        where: { id: idCuentaBancaria, estado: 1 }
      });
      if (!cuenta) return res.status(400).json({ error: 'Cuenta bancaria no encontrada o inactiva' });
    }

    // Fecha REAL de cobro (la que registra Contabilidad, puede ser pasada): es
    // también la fecha de pago de las cuotas que este abono termine de cubrir.
    const fechaAbono = d.fecha_pago ? parseYMDLima(d.fecha_pago) : inicioDelDiaLima();
    const numAbono = cobro.pagos.length + 1;
    // El abono y sus documentos adicionales (constancia de detracción, de
    // pago…) se registran juntos: si un documento no es válido, no queda un
    // abono a medias.
    const documentos = await prisma.$transaction(async (tx) => {
      const pago = await tx.tbl_pagos.create({
        data: {
          id_cobro: id,
          numero_abono: numAbono,
          monto,
          fecha_pago: fechaAbono,
          metodo_pago: metodoPago,
          id_archivo_comprobante: d.id_archivo_comprobante || null,
          id_cuenta_bancaria: idCuentaBancaria,
          observaciones: d.observaciones || null,
          porcentaje_detraccion: detraccion.porcentaje_detraccion,
          monto_detraccion: detraccion.monto_detraccion,
          registrado_por: req.user.id,
          user_id_registration: req.user.id
        }
      });
      return vincularDocumentosPagoEnTx(tx, pago.id, d.documentos, req.user.id);
    });

    // Cálculos en centavos para evitar residuos de punto flotante.
    const montoTotalCents = aCentavos(cobro.monto_total);
    const totalAbonadoCents = aCentavos(cobro.total_abonado) + montoCents;
    const nuevoSaldoCents = Math.max(0, montoTotalCents - totalAbonadoCents);
    const totalAbonado = aSoles(totalAbonadoCents);
    const nuevoSaldo = aSoles(nuevoSaldoCents);

    // Aplicar a cuotas FIFO
    let restanteCents = montoCents;
    let cuotasPagadas = cobro.cuotas_pagadas;
    const cuotasOrdenadas = cobro.cuotas.sort((a, b) => a.numero_cuota - b.numero_cuota);
    for (const cu of cuotasOrdenadas) {
      if (restanteCents <= 0) break;
      const cuMontoCents = aCentavos(cu.monto);
      const cuPagadoCents = aCentavos(cu.monto_pagado);
      const faltaCuotaCents = cuMontoCents - cuPagadoCents;
      if (faltaCuotaCents <= 0) continue;
      const aplicarCents = Math.min(restanteCents, faltaCuotaCents);
      const nuevoMontoPagadoCents = cuPagadoCents + aplicarCents;
      const estadoCu = nuevoMontoPagadoCents >= cuMontoCents ? 'Pagada' : 'Parcial';
      const nuevoMontoPagado = aSoles(nuevoMontoPagadoCents);
      await prisma.tbl_cobros_cuotas.update({
        where: { id: cu.id },
        data: {
          monto_pagado: nuevoMontoPagado,
          estado_cuota: estadoCu,
          fecha_pago: estadoCu === 'Pagada' ? fechaAbono : cu.fecha_pago,
          user_id_modification: req.user.id, date_time_modification: new Date()
        }
      });
      cu.monto_pagado = nuevoMontoPagado;
      cu.estado_cuota = estadoCu;
      if (estadoCu === 'Pagada') {
        cu.fecha_pago = fechaAbono;
        cuotasPagadas++;
      }
      restanteCents -= aplicarCents;
    }

    // Avanzar fecha_proximo_abono al vencimiento de la siguiente cuota pendiente.
    // Si no quedan cuotas pendientes (todo cancelado) se limpia; si no hay plan
    // de cuotas detallado se conserva el valor actual.
    const proximaCuotaPendiente = cuotasOrdenadas.find(c => aCentavos(c.monto_pagado) < aCentavos(c.monto));
    let nuevaFechaProximo;
    if (nuevoSaldoCents === 0) nuevaFechaProximo = null;
    else if (proximaCuotaPendiente) nuevaFechaProximo = proximaCuotaPendiente.fecha_vencimiento;
    else nuevaFechaProximo = cobro.fecha_proximo_abono;

    let nuevoEstado = cobro.estado_cobro;
    if (nuevoSaldoCents === 0) nuevoEstado = 'Pagado';
    else if (totalAbonadoCents > 0) nuevoEstado = 'Parcialmente pagado';
    else nuevoEstado = 'En gestión';

    await prisma.tbl_cobros.update({
      where: { id },
      data: {
        total_abonado: totalAbonado,
        saldo_pendiente: nuevoSaldo,
        cuotas_pagadas: cuotasPagadas,
        cuotas_faltantes: Math.max(0, cobro.numero_cuotas - cuotasPagadas),
        // Regla única (utils/fechaPagoCuotas.js): la fecha de cobro más reciente
        // de los abonos; un abono con fecha anterior no retrocede el último abono.
        fecha_ultimo_abono: fechaUltimoAbono([...cobro.pagos, { fecha_pago: fechaAbono }]),
        fecha_proximo_abono: nuevaFechaProximo,
        estado_cobro: nuevoEstado,
        user_id_modification: req.user.id, date_time_modification: new Date()
      }
    });

    // La "Fecha pago" de una cuota es la del abono más reciente entre los que la
    // cubren: si este abono completó una cuota que otro abono con fecha posterior
    // había cubierto en parte, la cuota debe quedar con esa fecha posterior.
    await sincronizarFechasPagoCuotas(prisma, id, req.user.id);

    // Side-effects sobre el servicio: solo para cobros por servicio. Los cobros
    // de plan no tienen servicio asociado (facturación única del plan).
    await propagarCobroAlServicio(
      cobro,
      { estado_cobro: nuevoEstado, total_abonado: totalAbonado, saldo_pendiente: nuevoSaldo },
      req.user.id,
      `Abono registrado: ${monto}`
    );

    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_pagos', id_entidad: id,
      accion: 'CREATE',
      valor_nuevo: {
        monto, saldo: nuevoSaldo,
        ...(detraccion.monto_detraccion > 0 && detraccion),
        ...(documentos.length > 0 && {
          documentos: documentos.map(c => ({ id: c.id, id_archivo: c.id_archivo, tipo_documento: c.tipo_documento }))
        })
      },
      ip: req.ip
    });
    sincronizarRecordatorioCobro(id).catch(err => console.error('Sync rec cobro:', err));
    res.status(201).json({ ok: true, saldo: nuevoSaldo, estado: nuevoEstado });
  } catch (err) {
    if (err.codigoHttp) return res.status(err.codigoHttp).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Error al registrar abono: ' + err.message });
  }
};

/**
 * 'YYYY-MM-DD' de un valor de fecha recibido en el body, o null si no es un
 * día válido. La ida y vuelta por Date descarta también días inexistentes
 * (2026-02-31) sin lanzar (toISOString explota con un Date inválido).
 */
function fechaYMDValida(valor) {
  const s = String(valor || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

/**
 * Efectos de un movimiento de cobro sobre su servicio (solo cobros por
 * servicio; los de plan no tienen servicio asociado): copia del estado al
 * realizado y transición del estado del servicio. La transición solo aplica si
 * el servicio ya está en post-ejecución (admin/cobro): si el cobro nació al
 * aprobar la cotización (adelanto pagado antes de ejecutar), el servicio
 * permanece en su estado operativo y las cuotas siguen su ciclo en paralelo.
 * El estado global de la cotización depende del saldo, así que se recalcula.
 */
async function propagarCobroAlServicio(cobro, { estado_cobro, total_abonado, saldo_pendiente }, userId, motivo) {
  // Cobro de plan: sus mantenimientos toman el estado de la cuota de su mes
  // (utils/facturacionServiciosPlan.js).
  if (cobro.id_mantenimiento_plan) return sincronizarServiciosDeCobroPlan(prisma, cobro, userId);
  if (!cobro.id_servicio) return;
  await prisma.tbl_servicios_realizados.updateMany({
    where: { id_servicio: cobro.id_servicio },
    data: { estado_cobro, user_id_modification: userId, date_time_modification: new Date() }
  });
  const servicioActual = await prisma.tbl_servicios_proyectos.findUnique({
    where: { id: cobro.id_servicio },
    select: { estado_servicio: true, id_cotizacion: true }
  });
  if (estaServicioFinalizado(servicioActual?.estado_servicio)) {
    const facturas = await prisma.tbl_facturas.findFirst({ where: { id_servicio: cobro.id_servicio, estado: 1 } });
    const nuevoEstadoServ = estadoServicioDesdeCobro({ estado_cobro, total_abonado, saldo_pendiente, facturado: !!facturas });
    await cambiarEstadoServicio(cobro.id_servicio, nuevoEstadoServ, userId, motivo);
  }
  if (servicioActual?.id_cotizacion) {
    // Require perezoso: cotizacionesController también depende de este módulo.
    const { sincronizarEstadoGlobal } = require('./cotizacionesController');
    await sincronizarEstadoGlobal(servicioActual.id_cotizacion);
  }
}

/**
 * PUT /:id/pagos/:idPago — corrige un abono ya registrado (Super Admin y
 * Contabilidad): monto, fecha real de cobro, método, cuenta, comprobante y
 * observaciones. El body es el contenido completo del abono.
 *
 *  - Monto: las cuotas se ajustan por diferencia (utils/recalculoCobro.js) y
 *    se recalculan totales, saldo y estado del cobro, con los mismos efectos
 *    sobre el servicio que un abono nuevo. No se admite en cobros cerrados o
 *    incobrables ni, salvo Super Admin, por encima del precio total.
 *  - Fecha: la "Fecha pago" de las cuotas y el "último abono" se recalculan a
 *    partir de los abonos (regla única en utils/fechaPagoCuotas.js).
 *  - Comprobante: el archivo reemplazado o quitado se da de baja.
 *  - Documentos adicionales (constancia de detracción, de pago…): `documentos`
 *    es la lista completa que debe quedar (utils/documentosPago.js); los
 *    quitados se dan de baja con su archivo. Si el body no la trae, no se tocan.
 *  - Detracción (porcentaje y monto, utils/detraccion.js): si el body no la
 *    trae se conserva. No puede quedar por debajo de lo ya depositado de ella.
 *  - Todo queda en auditoría con los valores anteriores.
 *
 * Body: { monto, fecha_pago: 'YYYY-MM-DD', metodo_pago, id_cuenta_bancaria?,
 *         id_archivo_comprobante?, observaciones?,
 *         porcentaje_detraccion?, monto_detraccion?,
 *         documentos?: [{ id } | { id_archivo, tipo_documento, descripcion? }] }
 */
const editarPago = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const idPago = Number(req.params.idPago);
    const d = req.body || {};
    const cobro = await prisma.tbl_cobros.findUnique({
      where: { id },
      include: {
        pagos: { where: { estado: 1 }, orderBy: [{ numero_abono: 'asc' }, { id: 'asc' }] },
        cuotas: { where: { estado: 1 }, orderBy: { numero_cuota: 'asc' } }
      }
    });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });
    const pago = cobro.pagos.find(p => p.id === idPago);
    if (!pago) return res.status(404).json({ error: 'Abono no encontrado' });

    // Mismas reglas que registrarPago.
    const monto = Number(d.monto);
    if (!monto || monto <= 0) return res.status(400).json({ error: 'Monto debe ser mayor a cero' });
    const fechaYMD = fechaYMDValida(d.fecha_pago);
    if (!fechaYMD) return res.status(400).json({ error: 'Fecha de cobro inválida' });
    const metodoPago = String(d.metodo_pago || pago.metodo_pago);
    if (!METODOS_PAGO_CODIGOS.includes(metodoPago)) {
      return res.status(400).json({ error: `Método de pago inválido. Valores permitidos: ${METODOS_PAGO_CODIGOS.join(', ')}` });
    }
    const idCuentaBancaria = d.id_cuenta_bancaria ? Number(d.id_cuenta_bancaria) : null;
    if (METODOS_REQUIEREN_CUENTA.includes(metodoPago) && !idCuentaBancaria) {
      return res.status(400).json({ error: `El método "${metodoPago}" requiere seleccionar una cuenta bancaria` });
    }
    if (idCuentaBancaria) {
      const cuenta = await prisma.tbl_cuentas_bancarias.findFirst({ where: { id: idCuentaBancaria, estado: 1 } });
      if (!cuenta) return res.status(400).json({ error: 'Cuenta bancaria no encontrada o inactiva' });
    }
    const idArchivo = d.id_archivo_comprobante ? Number(d.id_archivo_comprobante) : null;
    if (idArchivo && idArchivo !== pago.id_archivo_comprobante) {
      const archivo = await prisma.tbl_archivos.findFirst({ where: { id: idArchivo, estado: 1 } });
      if (!archivo) return res.status(400).json({ error: 'Comprobante no encontrado' });
    }
    const observaciones = d.observaciones ? String(d.observaciones).trim() || null : null;

    // Detracción: si el body no la trae se conserva la registrada. En ningún
    // caso puede quedar por encima del monto del abono ni por debajo de lo que
    // ya se depositó de ella (habría que corregir o quitar antes esos depósitos).
    const detraccion = d.porcentaje_detraccion !== undefined
      ? resolverDetraccion({ monto, porcentaje: d.porcentaje_detraccion, montoDetraccion: d.monto_detraccion, moneda: cobro.moneda })
      : {
          porcentaje_detraccion: pago.porcentaje_detraccion != null ? Number(pago.porcentaje_detraccion) : null,
          monto_detraccion: Number(pago.monto_detraccion || 0)
        };
    if (aCentavos(detraccion.monto_detraccion) > aCentavos(monto)) {
      return res.status(400).json({ error: 'La detracción no puede ser mayor que el monto del abono' });
    }
    const depositadoCents = centavosPagados(await prisma.tbl_pagos_detracciones.findMany({
      where: { id_pago: idPago, estado: 1 }, select: { monto: true }
    }));
    if (aCentavos(detraccion.monto_detraccion) < depositadoCents) {
      return res.status(400).json({
        error: `De la detracción de este abono ya se registraron depósitos por ${aSoles(depositadoCents).toFixed(2)}: no puede quedar por debajo de eso. Corrige o quita primero esos depósitos.`
      });
    }

    const deltaCents = aCentavos(monto) - aCentavos(pago.monto);
    if (deltaCents !== 0) {
      if (['Cerrado', 'Incobrable'].includes(cobro.estado_cobro)) {
        return res.status(409).json({ error: `El cobro está ${cobro.estado_cobro.toLowerCase()}: no se puede cambiar el monto de un abono` });
      }
      const totalCents = cobro.pagos.reduce((acc, p) => acc + aCentavos(p.monto), 0) + deltaCents;
      if (totalCents > aCentavos(cobro.monto_total) && req.user.rol_codigo !== 'super_admin') {
        return res.status(400).json({ error: 'El abono excede el saldo. Solo Super Admin puede sobrepasarlo' });
      }
    }

    const fechaAnterior = pago.fecha_pago.toISOString().slice(0, 10);
    const fechaAbono = parseYMDLima(fechaYMD);
    const anterior = {
      monto: Number(pago.monto), fecha_pago: fechaAnterior, metodo_pago: pago.metodo_pago,
      id_cuenta_bancaria: pago.id_cuenta_bancaria, id_archivo_comprobante: pago.id_archivo_comprobante,
      observaciones: pago.observaciones,
      porcentaje_detraccion: pago.porcentaje_detraccion != null ? Number(pago.porcentaje_detraccion) : null,
      monto_detraccion: Number(pago.monto_detraccion || 0)
    };
    const nuevo = {
      monto, fecha_pago: fechaYMD, metodo_pago: metodoPago, id_cuenta_bancaria: idCuentaBancaria,
      id_archivo_comprobante: idArchivo, observaciones, ...detraccion
    };
    const archivoReemplazado = pago.id_archivo_comprobante && pago.id_archivo_comprobante !== idArchivo
      ? pago.id_archivo_comprobante
      : null;

    const r = await prisma.$transaction(async (tx) => {
      await tx.tbl_pagos.update({
        where: { id: idPago },
        data: {
          monto, fecha_pago: fechaAbono, metodo_pago: metodoPago, id_cuenta_bancaria: idCuentaBancaria,
          id_archivo_comprobante: idArchivo, observaciones,
          porcentaje_detraccion: detraccion.porcentaje_detraccion, monto_detraccion: detraccion.monto_detraccion,
          user_id_modification: req.user.id, date_time_modification: new Date()
        }
      });
      // El abono editado forma parte de cobro.pagos: el ajuste lee el monto nuevo.
      pago.monto = monto;
      pago.fecha_pago = fechaAbono;
      const out = { ajuste: null, cuotasFecha: [], ultimoAbono: null, wasabiKeys: [], documentos: null };
      // Documentos adicionales: un documento inválido revierte toda la corrección.
      if (Array.isArray(d.documentos)) {
        out.documentos = await sincronizarDocumentosPagoEnTx(tx, idPago, d.documentos, req.user.id);
        for (const doc of out.documentos.quitados) out.wasabiKeys.push(await bajaArchivoEnTx(tx, doc.id_archivo, req.user.id));
      }
      if (deltaCents !== 0) out.ajuste = await aplicarCambioMontoAbono(tx, cobro, deltaCents, fechaAbono, req.user.id);
      // Fechas de pago de las cuotas y último abono: derivadas de los abonos.
      const sync = await sincronizarFechasPagoCuotas(tx, id, req.user.id);
      out.cuotasFecha = sync.cuotas;
      out.ultimoAbono = sync.ultimoAbono;
      if (archivoReemplazado) out.wasabiKeys.push(await bajaArchivoEnTx(tx, archivoReemplazado, req.user.id));
      return out;
    });

    if (r.ajuste) {
      await propagarCobroAlServicio(cobro, r.ajuste, req.user.id, `Abono #${pago.numero_abono} corregido: S/ ${anterior.monto} → S/ ${monto}`);
    }
    await purgarObjetosWasabi(r.wasabiKeys);
    const resumenDoc = c => ({ id: c.id, id_archivo: c.id_archivo, tipo_documento: c.tipo_documento });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_pagos', id_entidad: idPago,
      accion: 'UPDATE',
      valor_anterior: {
        ...anterior,
        ...(r.documentos?.quitados.length > 0 && { documentos_quitados: r.documentos.quitados.map(resumenDoc) })
      },
      valor_nuevo: {
        ...nuevo, cuotas: r.ajuste?.cuotas || [], cuotas_fecha: r.cuotasFecha, ultimo_abono: r.ultimoAbono,
        ...(r.documentos?.creados.length > 0 && { documentos_agregados: r.documentos.creados.map(resumenDoc) })
      },
      ip: req.ip
    });
    sincronizarRecordatorioCobro(id).catch(err => console.error('Sync rec cobro:', err));
    res.json({
      ok: true,
      saldo: r.ajuste ? r.ajuste.saldo_pendiente : Number(cobro.saldo_pendiente),
      estado: r.ajuste ? r.ajuste.estado_cobro : cobro.estado_cobro
    });
  } catch (err) {
    if (err.codigoHttp) return res.status(err.codigoHttp).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Error al editar el abono: ' + err.message });
  }
};

const enviarRecordatorio = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const cobro = await prisma.tbl_cobros.findUnique({
      where: { id },
      include: { cliente: true, servicio: true }
    });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });
    if (Number(cobro.saldo_pendiente) <= 0) {
      return res.status(400).json({ error: 'Sin saldo pendiente' });
    }
    if (!cobro.cliente.whatsapp && !cobro.cliente.telefono) {
      return res.status(400).json({ error: 'Cliente sin número WhatsApp' });
    }
    const telefono = (cobro.cliente.whatsapp || cobro.cliente.telefono).replace(/\D/g, '');
    const fecha = cobro.fecha_proximo_abono ? new Date(cobro.fecha_proximo_abono).toLocaleDateString('es-PE', { timeZone: 'America/Lima' }) : 'próxima';
    const mensaje =
`Hola, somos Ascensores Jy. Le recordamos que tiene un saldo pendiente de S/ ${Number(cobro.saldo_pendiente).toFixed(2)} correspondiente al servicio/proyecto ${cobro.servicio.codigo}. La fecha de abono era ${fecha}. Por favor indíquenos cuándo podrá realizar el pago. Gracias.`;

    await prisma.tbl_cobros_recordatorios.create({
      data: {
        id_cobro: id, canal: 'whatsapp', mensaje,
        enviado_por: req.user.id,
        user_id_registration: req.user.id
      }
    });

    const url = `https://wa.me/51${telefono}?text=${encodeURIComponent(mensaje)}`;
    res.json({ data: { url, mensaje, telefono } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al generar recordatorio' });
  }
};

const cerrarCobro = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const cobro = await prisma.tbl_cobros.findUnique({ where: { id } });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });
    if (Number(cobro.saldo_pendiente) > 0) {
      return res.status(400).json({ error: 'No se puede cerrar con saldo pendiente' });
    }
    await prisma.tbl_cobros.update({
      where: { id }, data: { estado_cobro: 'Cerrado', user_id_modification: req.user.id, date_time_modification: new Date() }
    });
    // Cobro de plan: no hay servicio que transicionar; sus mantenimientos toman
    // el estado del cobro cerrado.
    if (cobro.id_mantenimiento_plan || !cobro.id_servicio) {
      await sincronizarServiciosDeCobroPlan(prisma, cobro, req.user.id);
      sincronizarRecordatorioCobro(id).catch(err => console.error('Sync rec cobro:', err));
      return res.json({ ok: true });
    }
    const facturas = await prisma.tbl_facturas.findFirst({ where: { id_servicio: cobro.id_servicio, estado: 1 } });
    // Solo transiciona el estado del servicio si ya está en post-ejecución.
    // Si el cobro se cierra antes de ejecutar (caso atípico, pero posible si
    // monto_total = 0), el servicio mantiene su flujo operativo.
    const servicioActual = await prisma.tbl_servicios_proyectos.findUnique({
      where: { id: cobro.id_servicio },
      select: { estado_servicio: true }
    });
    if (estaServicioFinalizado(servicioActual?.estado_servicio)) {
      await cambiarEstadoServicio(cobro.id_servicio, facturas ? 'Cerrado' : 'Cobrado total', req.user.id, 'Cobro cerrado');
    } else {
      // El servicio aún no está en post-ejecución, pero el cobro pasó a
      // Cerrado: recalcular estado_global de la cotización (si la hay) por si
      // ahora corresponde marcarla como Terminada.
      const srv = await prisma.tbl_servicios_proyectos.findUnique({
        where: { id: cobro.id_servicio }, select: { id_cotizacion: true }
      });
      if (srv?.id_cotizacion) {
        const { sincronizarEstadoGlobal } = require('./cotizacionesController');
        sincronizarEstadoGlobal(srv.id_cotizacion).catch(err =>
          console.error('Sync estado_global tras cerrar cobro:', err));
      }
    }
    sincronizarRecordatorioCobro(id).catch(err => console.error('Sync rec cobro:', err));
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cerrar cobro' });
  }
};

const marcarIncobrable = async (req, res) => {
  try {
    if (req.user.rol_codigo !== 'super_admin') return res.status(403).json({ error: 'Solo Super Admin puede marcar incobrable' });
    const id = Number(req.params.id);
    const cobro = await prisma.tbl_cobros.findUnique({ where: { id } });
    if (!cobro) return res.status(404).json({ error: 'Cobro no encontrado' });
    const { motivo } = req.body;
    await prisma.tbl_cobros.update({
      where: { id },
      data: {
        estado_cobro: 'Incobrable',
        observaciones: (cobro.observaciones ? cobro.observaciones + '\n' : '') + `[Incobrable] ${motivo || ''}`,
        user_id_modification: req.user.id, date_time_modification: new Date()
      }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_cobros', id_entidad: id,
      accion: 'STATUS_CHANGE', valor_nuevo: { estado: 'Incobrable', motivo }, ip: req.ip
    });
    await sincronizarServiciosDeCobroPlan(prisma, cobro, req.user.id);
    sincronizarRecordatorioCobro(id).catch(err => console.error('Sync rec cobro:', err));
    // Un saldo dado por perdido ya no queda "por cobrar": la cotización termina.
    resincronizarServicioConCobro(cobro.id_servicio, req.user.id, 'Cobro marcado incobrable')
      .catch(err => console.error('Sync servicio/estado_global tras incobrable:', err));
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al marcar incobrable' });
  }
};

/**
 * Devuelve todas las cuotas (activas) cuya fecha_vencimiento cae en [desde, hasta],
 * con info del cobro/cliente/servicio para pintar en el calendario.
 */
const cuotasCalendario = async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    // Las cuotas de importe 0 no tienen nada que cobrar: no ocupan el calendario.
    const where = { estado: 1, ...whereCuotaConMonto() };
    if (desde || hasta) {
      where.fecha_vencimiento = {};
      if (desde) where.fecha_vencimiento.gte = new Date(desde);
      if (hasta) where.fecha_vencimiento.lte = new Date(hasta);
    }
    const cuotas = await prisma.tbl_cobros_cuotas.findMany({
      where,
      orderBy: { fecha_vencimiento: 'asc' },
      include: {
        cobro: {
          include: {
            cliente: true,
            servicio: { select: { id: true, codigo: true, titulo: true } }
          }
        }
      }
    });
    res.json({ data: cuotas });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar cuotas para calendario' });
  }
};

/**
 * ¿Cuota VENCIDA? Impaga y con la fecha de vencimiento cumplida, con la misma
 * regla de atraso que el cobro (diffDays < 0, ver calcularMetricas). Regla
 * ÚNICA de la bandeja de cuotas por facturar: decide a la vez la etiqueta
 * «Vencida» de la fila, el filtro `vencidas=1` y su contador del resumen.
 */
function cuotaVencida(cuota, ahora = new Date()) {
  if (!cuota || cuota.estado_cuota === 'Pagada') return false;
  if (aCentavos(cuota.monto_pagado) >= aCentavos(cuota.monto)) return false;
  return diffDays(cuota.fecha_vencimiento, ahora) < 0;
}

/**
 * Etiqueta de la columna «Estado» de la bandeja de cuotas por facturar. Espejo
 * EXACTO de estadoCuota() en CuotasNoFacturadas.jsx (la que pinta la celda):
 * sirve para ordenar por lo que se ve. Si cambia una, cambiar la otra.
 */
function etiquetaEstadoCuotaPorFacturar(f, hoyKey) {
  if (f.estado_cuota === 'Pagada' || Number(f.monto_pagado) >= Number(f.monto)) return 'Pagada';
  if (f.vencida) return 'Vencida';
  const diasDif = Math.floor((new Date(f.fecha_vencimiento) - new Date(hoyKey)) / 86400000);
  if (diasDif <= 7) return 'Próxima';
  if (Number(f.monto_pagado) > 0) return 'Parcial';
  return 'Pendiente';
}

/**
 * Columnas ordenables de la bandeja de cuotas por facturar (paginarArray, sobre
 * las filas ya armadas): cada valor es el que muestra su celda.
 */
function ordenesCuotasPorFacturar(ahora) {
  const hoyKey = ymdLima(ahora);
  return {
    cliente: f => f.cliente?.nombre,
    documento: f => documentoCliente(f.cliente),
    edificio: f => f.edificio,
    proyecto: f => f.servicio?.titulo || (f.mantenimiento_plan ? 'Plan de mantenimiento' : null),
    servicio: f => (f.servicio ? f.servicio.codigo : etiquetaPlan(f.mantenimiento_plan)),
    tipo_servicio: f => f.tipo_servicio,
    // «Cuota»: el número de la etiqueta («Mes 3 · …» en un plan, «2/4» en el resto).
    cuota: f => f.detalle_mensual?.numero_mes ?? f.numero_cuota,
    vencimiento: f => f.fecha_vencimiento,
    registro: f => f.fecha_registro,
    monto: f => f.monto,
    // Sin pagos la celda muestra «—»: cuenta como vacío.
    pagado: f => (Number(f.monto_pagado) > 0 ? f.monto_pagado : null),
    estado: f => etiquetaEstadoCuotaPorFacturar(f, hoyKey)
  };
}

/**
 * Cuotas PENDIENTES DE FACTURAR (Gestión de cobros → pestaña "Por facturar").
 *
 * Una cuota está pendiente de facturar cuando su cobro NO tiene una factura
 * general activa (id_cuota = null; una factura general cubre todo el
 * servicio/plan y, por tanto, todas sus cuotas) Y la cuota misma NO tiene una
 * factura por-cuota activa. "Activa" = estado 1 y no Anulada (esFacturaActiva),
 * criterio compartido con el cálculo del estado_facturacion agregado.
 *
 * Cada fila trae la fecha de vencimiento (la fecha registrada de la cuota), el
 * cliente, el proyecto/servicio o plan y el tipo, para saber qué falta facturar
 * y en qué fecha. Filtros: q (cliente/servicio/documento), id_cliente,
 * id_proyecto, tipo_categoria, moneda, rango de fecha_vencimiento, vencidas
 * ('1' = solo las vencidas, ver cuotaVencida) y orden por columna (sort/dir,
 * ver ordenesCuotasPorFacturar).
 */
const cuotasNoFacturadas = async (req, res) => {
  try {
    const {
      q, id_cliente, id_proyecto, tipo_categoria, moneda,
      fecha_desde, fecha_hasta, vencidas
    } = req.query;
    const ahora = new Date();

    const cobroWhere = { estado: 1 };
    if (id_cliente) cobroWhere.id_cliente = Number(id_cliente);
    if (id_proyecto) cobroWhere.id_servicio = Number(id_proyecto);
    // Filtro por moneda: la cuota no tiene divisa propia, la hereda del cobro
    // (misma regla que usa la tabla para rotular su importe). Recortar por ella
    // deja además los totales del pie en una sola moneda.
    const monedaCuotas = normalizarMoneda(moneda);
    if (monedaCuotas) cobroWhere.moneda = monedaCuotas;
    // Alcance por tipo de edificio (Administrador): la cuota cuelga de un cobro,
    // que a su vez cuelga de un servicio o de un plan de mantenimiento.
    const alcance = porServicioOPlanAscensorEdificioWhere(req.user);
    if (Object.keys(alcance).length > 0) Object.assign(cobroWhere, alcance);

    // Una cuota de importe 0 no se factura: son los MESES GRATUITOS de un plan
    // de mantenimiento (se prestan pero no se cobran) y quedan saldados al
    // aprobarse. Listarlos aquí obligaría a emitir comprobantes por S/ 0.
    const where = { estado: 1, ...whereCuotaConMonto(), cobro: { is: cobroWhere } };
    if (fecha_desde || fecha_hasta) {
      where.fecha_vencimiento = {};
      if (fecha_desde) where.fecha_vencimiento.gte = parseYMDLima(fecha_desde);
      if (fecha_hasta) where.fecha_vencimiento.lte = parseYMDFinDiaLima(fecha_hasta);
    }

    const cuotas = await prisma.tbl_cobros_cuotas.findMany({
      where,
      orderBy: { fecha_vencimiento: 'asc' },
      include: {
        facturas: true,
        cobro: {
          include: {
            cliente: true,
            facturas: true,
            servicio: {
              include: {
                tipo_servicio: true,
                ascensores: { where: { estado: 1 }, include: { ascensor: { include: { edificio: true } } } }
              }
            },
            mantenimiento_plan: {
              include: {
                tipo_servicio: true,
                ascensores: { where: { estado: 1 }, include: { ascensor: { include: { edificio: true } } } }
              }
            }
          }
        }
      }
    });

    // Desglose mensual de las cuotas de plan: una pasada por plan implicado.
    const idsPlan = [...new Set(cuotas.map(cu => cu.cobro?.id_mantenimiento_plan).filter(Boolean))];
    const detallePorCuota = new Map();
    for (const idPlan of idsPlan) {
      const mapa = await detalleMensualPorCuota(prisma, idPlan);
      for (const [idCuota, det] of mapa) detallePorCuota.set(idCuota, det);
    }

    // Solo las cuotas que aún no están cubiertas por ninguna factura activa.
    let filas = cuotas
      .filter(cu => {
        const facturasCobro = cu.cobro?.facturas || [];
        const tieneGeneral = facturasCobro.some(f => (f.id_cuota === null || f.id_cuota === undefined) && esFacturaActiva(f));
        if (tieneGeneral) return false;
        return !(cu.facturas || []).some(esFacturaActiva);
      })
      .map(cu => {
        const cobro = cu.cobro;
        const servicio = cobro?.servicio;
        const plan = cobro?.mantenimiento_plan;
        const asc = servicio?.ascensores || plan?.ascensores || [];
        const edificio = asc.map(a => a.ascensor?.edificio?.nombre).find(Boolean) || null;
        // ¿el cobro ya tiene otras cuotas facturadas? → facturación por cuota en curso.
        const facturacionParcial = (cobro?.facturas || []).some(f => f.id_cuota != null && esFacturaActiva(f));
        return {
          id: cu.id,
          numero_cuota: cu.numero_cuota,
          fecha_vencimiento: cu.fecha_vencimiento,
          fecha_registro: cu.date_time_registration,
          monto: cu.monto,
          monto_pagado: cu.monto_pagado,
          estado_cuota: cu.estado_cuota,
          vencida: cuotaVencida(cu, ahora),
          cobro: cobro ? {
            id: cobro.id,
            numero_cuotas: cobro.numero_cuotas,
            moneda: cobro.moneda,
            saldo_pendiente: cobro.saldo_pendiente,
            estado_cobro: cobro.estado_cobro
          } : null,
          cliente: cobro?.cliente ? {
            id: cobro.cliente.id,
            nombre: cobro.cliente.nombre,
            tipo_documento: cobro.cliente.tipo_documento,
            numero_documento: cobro.cliente.numero_documento
          } : null,
          servicio: servicio ? {
            id: servicio.id,
            codigo: servicio.codigo,
            titulo: servicio.titulo,
            tipo_registro: servicio.tipo_registro,
            modulo: servicio.tipo_servicio?.modulo_asociado || null
          } : null,
          mantenimiento_plan: plan ? { id: plan.id } : null,
          // Mes del plan que factura esta cuota y los mantenimientos que cubre.
          detalle_mensual: detallePorCuota.get(cu.id) || null,
          numero_mes: cu.numero_mes ?? null,
          tipo_servicio: servicio?.tipo_servicio?.nombre || plan?.tipo_servicio?.nombre || null,
          edificio,
          facturacion_parcial: facturacionParcial
        };
      });

    if (q) {
      const ql = q.toLowerCase();
      filas = filas.filter(f =>
        f.cliente?.nombre?.toLowerCase().includes(ql) ||
        f.servicio?.codigo?.toLowerCase().includes(ql) ||
        f.servicio?.titulo?.toLowerCase().includes(ql) ||
        f.cliente?.numero_documento?.toLowerCase().includes(ql)
      );
    }
    if (tipo_categoria) {
      filas = filas.filter(f => {
        if (tipo_categoria === 'proyecto') return f.servicio?.tipo_registro === 'proyecto';
        if (tipo_categoria === 'correctivo') return f.servicio?.modulo === 'correctivo';
        if (tipo_categoria === 'preventivo') return f.servicio?.modulo === 'mantenimiento' || (!f.servicio && !!f.mantenimiento_plan);
        return true;
      });
    }

    // Vencidas: se cuentan ANTES de aplicar su propio filtro, para que el botón
    // diga cuántas quedarían con el resto de filtros activos.
    const cuotasVencidas = filas.filter(f => f.vencida).length;
    if (vencidas === '1') filas = filas.filter(f => f.vencida);

    const resultado = paginarArray(filas, req.query, { ordenes: ordenesCuotasPorFacturar(ahora) });
    resultado.resumen = {
      total_cuotas: filas.length,
      cuotas_vencidas: cuotasVencidas,
      total_monto: aSoles(filas.reduce((acc, f) => acc + aCentavos(f.monto), 0)),
      total_por_cobrar: aSoles(filas.reduce((acc, f) => acc + Math.max(0, aCentavos(f.monto) - aCentavos(f.monto_pagado)), 0))
    };
    res.json(resultado);
  } catch (err) {
    console.error('[cobros.cuotasNoFacturadas]', err);
    res.status(500).json({ error: 'Error al listar cuotas por facturar' });
  }
};

/**
 * Devuelve la lista de proyectos (= servicios con cobro activo) para
 * alimentar el combobox de filtros. Solo IDs + datos visibles, sin metricas.
 * Mismo recorte por importe que el listado: elegir un proyecto que la tabla no
 * muestra solo la dejaría vacía.
 */
const listarProyectos = async (_req, res) => {
  try {
    const cobros = await prisma.tbl_cobros.findMany({
      where: { estado: 1, ...whereCobroConMonto() },
      orderBy: { id: 'desc' },
      select: {
        servicio: {
          select: {
            id: true,
            codigo: true,
            titulo: true,
            cliente: { select: { id: true, nombre: true } },
            ascensores: { where: { estado: 1 }, select: { id: true } }
          }
        }
      }
    });
    const data = cobros
      .map(c => c.servicio)
      .filter(s => s && s.id)
      .map(s => ({
        id: s.id,
        codigo: s.codigo,
        titulo: s.titulo,
        cliente_nombre: s.cliente?.nombre || null,
        cantidad_ascensores: s.ascensores.length
      }));
    res.json({ data });
  } catch (err) {
    console.error('[cobros.listarProyectos]', err);
    res.status(500).json({ error: 'Error al listar proyectos con cobro' });
  }
};

/**
 * Soft-delete de un cobro completo (estado = 0). Solo Super Admin. Da de baja
 * en cascada cuotas, pagos, recordatorios de cobro, recordatorios de
 * seguimiento y facturas del servicio, purga de Wasabi los comprobantes de pago
 * y los PDFs de factura, y deja el servicio realizado en "Sin cobro" / "Sin
 * factura". Se permite eliminar AUNQUE existan abonos registrados (override SA
 * para corregir errores); queda auditado y es recuperable.
 */
const eliminar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const cobro = await prisma.tbl_cobros.findUnique({
      where: { id },
      include: { pagos: { where: { estado: 1 } } }
    });
    if (!cobro || cobro.estado === 0) return res.status(404).json({ error: 'Cobro no encontrado' });

    const idServicio = cobro.id_servicio;
    const esCobroDePlan = !!cobro.id_mantenimiento_plan;
    // Facturas a dar de baja: por servicio (cobros por servicio) o por plan (cobro
    // único del plan). En el caso de plan se filtran por id_mantenimiento_plan.
    const facturas = esCobroDePlan
      ? await prisma.tbl_facturas.findMany({ where: { id_mantenimiento_plan: cobro.id_mantenimiento_plan, estado: 1 } })
      : await prisma.tbl_facturas.findMany({ where: { id_servicio: idServicio, estado: 1 } });

    // Recolectar archivos a purgar: comprobantes de pago + PDFs de factura.
    const archivoIds = new Set();
    for (const p of cobro.pagos) if (p.id_archivo_comprobante) archivoIds.add(p.id_archivo_comprobante);
    for (const f of facturas) if (f.id_archivo) archivoIds.add(f.id_archivo);

    const wasabiKeys = [];
    await prisma.$transaction(async (tx) => {
      const stamp = { user_id_modification: req.user.id, date_time_modification: new Date() };
      await tx.tbl_cobros_cuotas.updateMany({ where: { id_cobro: id, estado: 1 }, data: { estado: 0, ...stamp } });
      await tx.tbl_pagos.updateMany({ where: { id_cobro: id, estado: 1 }, data: { estado: 0, ...stamp } });
      await tx.tbl_cobros_recordatorios.updateMany({ where: { id_cobro: id, estado: 1 }, data: { estado: 0, ...stamp } });
      await tx.tbl_recordatorios.updateMany({ where: { id_cobro: id, estado: 1 }, data: { estado: 0, ...stamp } });
      // Documentos adicionales de las facturas y de los abonos: se purgan junto
      // con su PDF / comprobante.
      const idsArchivoDocumentos = [
        ...await bajaDocumentosDeFacturasEnTx(tx, facturas.map(f => f.id), req.user.id),
        ...await bajaDocumentosDeAbonosEnTx(tx, [id], req.user.id)
      ];
      for (const idArchivo of idsArchivoDocumentos) archivoIds.add(idArchivo);
      if (esCobroDePlan) {
        await tx.tbl_facturas.updateMany({ where: { id_mantenimiento_plan: cobro.id_mantenimiento_plan, estado: 1 }, data: { estado: 0, ...stamp } });
      } else {
        await tx.tbl_facturas.updateMany({ where: { id_servicio: idServicio, estado: 1 }, data: { estado: 0, ...stamp } });
      }

      for (const idArchivo of archivoIds) {
        const key = await bajaArchivoEnTx(tx, idArchivo, req.user.id);
        if (key) wasabiKeys.push(key);
      }

      await tx.tbl_cobros.update({ where: { id }, data: { estado: 0, ...stamp } });
      // El folder contable del servicio queda sin cobro ni facturación.
      if (!esCobroDePlan && idServicio) {
        await tx.tbl_servicios_realizados.updateMany({
          where: { id_servicio: idServicio },
          data: { estado_cobro: 'Sin cobro', estado_facturacion: ESTADO_FACTURACION_SIN, ...stamp }
        });
      }
      // Cobro de plan: sus mantenimientos (sin cobro propio) colgaban de este
      // cobro y de las facturas del plan que acaban de darse de baja
      // (utils/facturacionServiciosPlan.js).
      if (esCobroDePlan) {
        await tx.tbl_servicios_realizados.updateMany({
          where: {
            servicio: {
              is: {
                id_mantenimiento_plan: cobro.id_mantenimiento_plan,
                OR: [{ cobro: { is: null } }, { cobro: { is: { estado: { not: 1 } } } }]
              }
            }
          },
          data: { estado_cobro: 'Sin cobro', estado_facturacion: ESTADO_FACTURACION_SIN, ...stamp }
        });
      }

      await registrarAuditoria({
        id_usuario: req.user.id, entidad: 'tbl_cobros', id_entidad: id,
        accion: 'DELETE', valor_anterior: cobro, ip: req.ip
      });
    });

    await purgarObjetosWasabi(wasabiKeys);
    res.json({ ok: true });
  } catch (err) {
    console.error('[cobros.eliminar]', err);
    res.status(500).json({ error: 'Error al eliminar cobro: ' + err.message });
  }
};

module.exports = { listar, obtener, actualizarPlanCuotas, registrarPago, editarPago, enviarRecordatorio, cerrarCobro, marcarIncobrable, cuotasCalendario, cuotasNoFacturadas, listarProyectos, eliminar };
