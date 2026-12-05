const prisma = require('../config/prisma');
const { inicioDelDiaLima, parseYMDLima, parseYMDFinDiaLima } = require('../utils/tiempo');
const {
  ESTADO_FACTURACION_SIN,
  ESTADO_FACTURACION_PENDIENTE,
  ESTADOS_FACTURACION_COMPLETA
} = require('../utils/estadoFactura');
const { ESTADO_LEAD_INGRESADO, ESTADO_LEAD_DESCARTADO } = require('../utils/estadoLead');
const {
  tiposRegistroPermitidos,
  ascensorAlcanceWhere,
  servicioAlcanceWhere,
  porServicioRelacionWhere,
} = require('../utils/alcanceUsuario');
const { whereElegibleContable, whereCobroElegible } = require('../utils/elegibilidadContable');

// Roles con visibilidad de datos económicos (SSoT: utils/visibilidadFinanzas.js).
const { ROLES_FINANZAS: ROLES_PRECIO, servicioSinPrecios } = require('../utils/visibilidadFinanzas');
const { whereAscensorVisible } = require('../utils/eliminacionAscensor');

// El usuario acotado solo a Proyectos no ve reportes de dominio Servicios
// (emergencias, correctivos, mantenimientos, atención rápida).
/**
 * Frecuencias vigentes de un plan de mantenimiento, para los reportes.
 *
 * Cada ascensor del plan lleva la suya (uno mensual, otro trimestral…), así que
 * el reporte muestra las distintas separadas por coma. Los planes creados antes
 * del modelo por-ascensor caen a la frecuencia del plan.
 *
 * Requiere el plan con su junction `ascensores` incluida.
 */
function _frecuenciasDelPlan(plan) {
  const propias = [...new Set(
    (plan?.ascensores || []).map(a => a.frecuencia).filter(Boolean)
  )];
  if (propias.length > 0) return propias.join(', ');
  return plan?.frecuencia || null;
}

const sinAmbitoServicio = (req) => {
  const t = tiposRegistroPermitidos(req.user);
  return !!t && !t.includes('servicio');
};

const operativos = async (req, res) => {
  try {
    const { desde, hasta, id_cliente, id_tecnico, estado_servicio, id_ascensor, id_tipo_servicio, tipo_registro } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.fecha_programada = {};
      if (desde) where.fecha_programada.gte = parseYMDLima(desde);
      if (hasta) where.fecha_programada.lte = parseYMDFinDiaLima(hasta);
    }
    if (id_cliente) where.id_cliente = Number(id_cliente);
    if (id_ascensor) where.ascensores = { some: { id_ascensor: Number(id_ascensor), estado: 1 } };
    if (id_tipo_servicio) where.id_tipo_servicio = Number(id_tipo_servicio);
    // Separa Proyectos de Servicios operativos (no se mezclan en el reporte) y
    // acota al ámbito del usuario (Servicios/Proyectos).
    const tiposAmbito = tiposRegistroPermitidos(req.user);
    if (tipo_registro) {
      where.tipo_registro = (tiposAmbito && !tiposAmbito.includes(tipo_registro)) ? '__sin_ambito__' : tipo_registro;
    } else if (tiposAmbito) {
      where.tipo_registro = { in: tiposAmbito.length ? tiposAmbito : ['__sin_ambito__'] };
    }
    if (estado_servicio) where.estado_servicio = estado_servicio;
    if (id_tecnico) where.asignaciones = { some: { id_tecnico: Number(id_tecnico), estado: 1 } };

    const servicios = await prisma.tbl_servicios_proyectos.findMany({
      where, orderBy: { id: 'desc' },
      include: {
        cliente: { select: { nombre: true } },
        ascensores: { where: { estado: 1 }, include: { ascensor: { select: { codigo: true } } } },
        tipo_servicio: true,
        asignaciones: { include: { tecnico: { select: { nombre: true } } }, where: { estado: 1 } },
        // Datos financieros del cobro (fuente única, la misma de Gestión de
        // cobros) para mostrar cuánto se lleva cobrado y cuánto falta pagar.
        cobro: { select: { total_abonado: true, saldo_pendiente: true, moneda: true } }
      }
    });

    // Roles sin acceso financiero no ven precio, monto por ascensor ni cobro.
    const sanit = ROLES_PRECIO.includes(req.user.rol_codigo)
      ? servicios
      : servicios.map(servicioSinPrecios);
    res.json({ data: sanit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte operativo' });
  }
};

const emergenciasAtendidas = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { desde, hasta, estado_emergencia, nivel_urgencia, id_cliente } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.fecha_reporte = {};
      if (desde) where.fecha_reporte.gte = parseYMDLima(desde);
      if (hasta) where.fecha_reporte.lte = parseYMDFinDiaLima(hasta);
    }
    if (estado_emergencia) where.estado_emergencia = estado_emergencia;
    if (nivel_urgencia) where.nivel_urgencia = nivel_urgencia;
    if (id_cliente) where.id_cliente = Number(id_cliente);

    const list = await prisma.tbl_emergencias.findMany({
      where, orderBy: { fecha_reporte: 'desc' },
      include: {
        cliente: { select: { nombre: true } },
        ascensor: { select: { codigo: true, ubicacion: true } },
        servicio: {
          select: {
            codigo: true, estado_servicio: true,
            asignaciones: { where: { estado: 1 }, include: { tecnico: { select: { nombre: true } } } }
          }
        }
      }
    });
    res.json({ data: list });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte emergencias' });
  }
};

const mantenimientosCumplidos = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { desde, hasta, id_cliente, id_ascensor } = req.query;
    const where = {
      estado: 1,
      origen: 'mantenimiento',
      OR: [
        { estado_servicio: { startsWith: 'Finalizado' } },
        { estado_servicio: { in: ['Cerrado', 'A gestión de cobro', 'En revisión administrativa', 'En cobro', 'Cobrado parcial', 'Cobrado total', 'Facturado'] } }
      ]
    };
    if (desde || hasta) {
      where.fecha_programada = {};
      if (desde) where.fecha_programada.gte = parseYMDLima(desde);
      if (hasta) where.fecha_programada.lte = parseYMDFinDiaLima(hasta);
    }
    if (id_cliente) where.id_cliente = Number(id_cliente);
    if (id_ascensor) where.ascensores = { some: { id_ascensor: Number(id_ascensor), estado: 1 } };

    const servicios = await prisma.tbl_servicios_proyectos.findMany({
      where, orderBy: { fecha_programada: 'desc' },
      include: {
        cliente: true,
        ascensores: { where: { estado: 1 }, include: { ascensor: true } },
        tipo_servicio: true,
        asignaciones: { where: { estado: 1 }, include: { tecnico: true } },
        mantenimiento_plan: true
      }
    });
    const sanit = ROLES_PRECIO.includes(req.user.rol_codigo)
      ? servicios
      : servicios.map(servicioSinPrecios);
    res.json({ data: sanit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte mantenimientos cumplidos' });
  }
};

const serviciosFinalizados = async (req, res) => {
  try {
    const { desde, hasta, id_cliente, id_tecnico, id_tipo_servicio } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.fecha_realizacion = {};
      if (desde) where.fecha_realizacion.gte = parseYMDLima(desde);
      if (hasta) where.fecha_realizacion.lte = parseYMDFinDiaLima(hasta);
    }
    if (id_cliente) where.id_cliente = Number(id_cliente);
    if (id_tecnico) where.OR = [{ id_tecnico_principal: Number(id_tecnico) }, { id_responsable_documentacion: Number(id_tecnico) }];
    // Ámbito del usuario: solo realizados de servicios/proyectos del ámbito.
    Object.assign(where, porServicioRelacionWhere(req.user));

    const realizados = await prisma.tbl_servicios_realizados.findMany({
      where, orderBy: { fecha_realizacion: 'desc' },
      include: {
        servicio: {
          include: {
            cliente: true,
            ascensores: { where: { estado: 1 }, include: { ascensor: true } },
            tipo_servicio: true,
            asignaciones: { where: { estado: 1 }, include: { tecnico: true } }
          }
        }
      }
    });
    const filtrados = id_tipo_servicio
      ? realizados.filter(r => r.servicio?.id_tipo_servicio === Number(id_tipo_servicio))
      : realizados;
    const sanit = filtrados.map(r => ({
      ...r,
      servicio: ROLES_PRECIO.includes(req.user.rol_codigo) ? r.servicio : servicioSinPrecios(r.servicio)
    }));
    res.json({ data: sanit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte servicios finalizados' });
  }
};

const pendientesDeCobro = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const { id_cliente } = req.query;
    const where = {
      estado: 1,
      saldo_pendiente: { gt: 0 },
      estado_cobro: { in: ['Pendiente de iniciar', 'En gestión'] },
      // Solo cuentas por cobrar de servicios habilitados para Contabilidad.
      AND: [porServicioRelacionWhere(req.user), whereCobroElegible()]
    };
    if (id_cliente) where.id_cliente = Number(id_cliente);
    const list = await prisma.tbl_cobros.findMany({
      where, orderBy: { id: 'desc' },
      include: { cliente: true, servicio: { include: { tipo_servicio: true, ascensores: { where: { estado: 1 }, include: { ascensor: true } } } } }
    });
    res.json({ data: list });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte pendientes de cobro' });
  }
};

const cobrosVencidos = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const { id_cliente } = req.query;
    const hoy = inicioDelDiaLima();
    const where = {
      estado: 1,
      saldo_pendiente: { gt: 0 },
      fecha_proximo_abono: { lt: hoy },
      AND: [porServicioRelacionWhere(req.user), whereCobroElegible()]
    };
    if (id_cliente) where.id_cliente = Number(id_cliente);
    const list = await prisma.tbl_cobros.findMany({
      where, orderBy: { fecha_proximo_abono: 'asc' },
      include: { cliente: true, servicio: { include: { ascensores: { where: { estado: 1 }, include: { ascensor: true } }, tipo_servicio: true } } }
    });
    const data = list.map(c => {
      const dias = Math.round((hoy - new Date(c.fecha_proximo_abono)) / (1000 * 60 * 60 * 24));
      return { ...c, dias_vencido: dias, en_mora: dias >= 30 };
    });
    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte cobros vencidos' });
  }
};

const historialTecnicoAscensor = async (req, res) => {
  try {
    const { id_ascensor } = req.query;
    if (!id_ascensor) return res.status(400).json({ error: 'id_ascensor obligatorio' });

    const alcanceAsc = ascensorAlcanceWhere(req.user);
    const ascensor = await prisma.tbl_ascensores.findFirst({
      where: { id: Number(id_ascensor), ...alcanceAsc, ...whereAscensorVisible(req.user) },
      include: { edificio: { include: { cliente: true } } }
    });
    if (!ascensor) return res.status(404).json({ error: 'Ascensor no encontrado' });
    // `cliente` aplanado (vía edificio) para compatibilidad con el frontend.
    ascensor.cliente = ascensor.edificio?.cliente || null;

    const [servicios, emergencias, mantenimientos, eventos] = await Promise.all([
      prisma.tbl_servicios_proyectos.findMany({
        where: { ascensores: { some: { id_ascensor: Number(id_ascensor), estado: 1 } }, estado: 1, ...servicioAlcanceWhere(req.user) },
        orderBy: { fecha_programada: 'desc' },
        include: {
          tipo_servicio: true,
          ascensores: { where: { estado: 1 }, include: { ascensor: true } },
          asignaciones: { where: { estado: 1 }, include: { tecnico: true } },
          guias: { where: { estado: 1 } },
          evidencias: { where: { estado: 1 } }
        }
      }),
      prisma.tbl_emergencias.findMany({
        where: { id_ascensor: Number(id_ascensor), estado: 1 },
        orderBy: { fecha_reporte: 'desc' }
      }),
      prisma.tbl_mantenimientos_planes.findMany({
        where: { estado: 1, ascensores: { some: { id_ascensor: Number(id_ascensor), estado: 1 } } }
      }),
      prisma.tbl_ascensores_historial.findMany({
        where: { id_ascensor: Number(id_ascensor) },
        orderBy: { fecha_evento: 'desc' },
        take: 200
      })
    ]);

    const sanit = ROLES_PRECIO.includes(req.user.rol_codigo)
      ? servicios
      : servicios.map(servicioSinPrecios);
    // Emergencias y mantenimientos son dominio Servicios: ocultos a ámbito solo Proyectos.
    const soloProyectos = sinAmbitoServicio(req);
    res.json({
      data: {
        ascensor,
        servicios: sanit,
        emergencias: soloProyectos ? [] : emergencias,
        mantenimientos: soloProyectos ? [] : mantenimientos,
        eventos
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en historial técnico' });
  }
};

const cobros = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const list = await prisma.tbl_cobros.findMany({
      where: { estado: 1, ...porServicioRelacionWhere(req.user) }, orderBy: { id: 'desc' },
      include: { cliente: true, servicio: true }
    });
    res.json({ data: list });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte cobros' });
  }
};

const tecnicos = async (_req, res) => {
  try {
    const tecs = await prisma.tbl_tecnicos.findMany({
      // Activos y, para no borrar su historial del reporte, los ELIMINADOS que
      // tienen asignaciones (van rotulados con `eliminado`).
      where: { OR: [{ estado: 1 }, { fecha_eliminacion: { not: null }, asignaciones: { some: { estado: 1 } } }] },
      include: {
        asignaciones: {
          where: { estado: 1 },
          include: { servicio: { select: { id: true, codigo: true, estado_servicio: true } } }
        }
      }
    });
    const data = tecs.map(t => {
      const asignados = t.asignaciones.length;
      const finalizados = t.asignaciones.filter(a => a.servicio?.estado_servicio?.startsWith('Finalizado') || a.servicio?.estado_servicio === 'Cerrado').length;
      const enCurso = t.asignaciones.filter(a => a.servicio?.estado_servicio === 'En curso').length;
      return { id: t.id, nombre: t.nombre, estado_operativo: t.estado_operativo, eliminado: !!t.fecha_eliminacion, asignados, finalizados, enCurso };
    });
    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte técnicos' });
  }
};

const correctivos = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { desde, hasta, id_cliente, estado_correctivo, nivel_urgencia } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.fecha_reporte = {};
      if (desde) where.fecha_reporte.gte = parseYMDLima(desde);
      if (hasta) where.fecha_reporte.lte = parseYMDFinDiaLima(hasta);
    }
    if (id_cliente) where.id_cliente = Number(id_cliente);
    if (estado_correctivo) where.estado_correctivo = estado_correctivo;
    if (nivel_urgencia) where.nivel_urgencia = nivel_urgencia;
    const list = await prisma.tbl_correctivos.findMany({
      where, orderBy: { fecha_reporte: 'desc' },
      include: {
        cliente: { select: { nombre: true } },
        ascensor: { select: { codigo: true, ubicacion: true } },
        servicio: {
          select: {
            codigo: true, estado_servicio: true,
            asignaciones: { where: { estado: 1 }, include: { tecnico: { select: { nombre: true } } } }
          }
        }
      }
    });
    res.json({ data: list });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte correctivos' });
  }
};

const atencionesRapidas = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { desde, hasta, id_cliente, estado_atencion, nivel_urgencia, tipo_solicitud } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.date_time_registration = {};
      if (desde) where.date_time_registration.gte = parseYMDLima(desde);
      if (hasta) where.date_time_registration.lte = parseYMDFinDiaLima(hasta);
    }
    if (id_cliente) where.id_cliente = Number(id_cliente);
    if (estado_atencion) where.estado_atencion = estado_atencion;
    if (nivel_urgencia) where.nivel_urgencia = nivel_urgencia;
    if (tipo_solicitud) where.tipo_solicitud = tipo_solicitud;
    const list = await prisma.tbl_atenciones_rapidas.findMany({
      where, orderBy: { date_time_registration: 'desc' },
      include: {
        cliente: { select: { nombre: true } },
        ascensor: { select: { codigo: true } }
      }
    });
    res.json({ data: list });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte atenciones rápidas' });
  }
};

/**
 * Desglose de leads por una dimensión (canal, vendedora, estado…).
 *
 * Cada fila trae el volumen y su conversión, porque el dato accionable no es
 * "de dónde entran más leads" sino "de dónde entran los que se cierran": un
 * canal que aporta muchos y convierte poco pide una lectura distinta que uno
 * pequeño con alta conversión.
 *
 * @param {Array}    lista   leads del periodo
 * @param {Function} claveDe (lead) => etiqueta, o null para excluirlo del corte
 * @param {string}   sinDato etiqueta para los leads sin valor en esa dimensión
 */
function desgloseLeads(lista, claveDe, sinDato = 'Sin dato') {
  const grupos = new Map();
  for (const l of lista) {
    const label = claveDe(l) || sinDato;
    if (!grupos.has(label)) grupos.set(label, { label, total: 0, convertidos: 0, descartados: 0 });
    const g = grupos.get(label);
    g.total++;
    if (l.estado_lead === ESTADO_LEAD_INGRESADO) g.convertidos++;
    if (l.estado_lead === ESTADO_LEAD_DESCARTADO) g.descartados++;
  }
  return [...grupos.values()]
    .map(g => ({ ...g, tasa_conversion: porcentaje(g.convertidos, g.total) }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
}

/** Porcentaje con un decimal; 0 si no hay base (evita el NaN en la UI). */
function porcentaje(parte, total) {
  if (!total) return 0;
  return Math.round((parte / total) * 1000) / 10;
}

/**
 * Reporte de leads: embudo comercial del periodo.
 *
 * Filtra por TEMPORALIDAD sobre la fecha de registro del lead (cuándo entró),
 * que es lo que define "los leads de este mes". La conversión se mide sobre ese
 * mismo conjunto: de los leads que entraron en el periodo, cuántos terminaron
 * ingresados. Un lead que entró antes y se convirtió dentro del rango no cuenta
 * aquí — el corte es por ingreso, no por cierre.
 */
const leads = async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.date_time_registration = {};
      if (desde) where.date_time_registration.gte = parseYMDLima(desde);
      if (hasta) where.date_time_registration.lte = parseYMDFinDiaLima(hasta);
    }

    const list = await prisma.tbl_leads.findMany({
      where,
      orderBy: { id: 'desc' },
      include: {
        tipo_servicio: true,
        cliente: true,
        vendedor: { select: { id: true, nombres: true } },
        ubigeo: { select: { departamento: true, provincia: true, distrito: true } },
        tipo_ascensor: { select: { id: true, nombre: true } }
      }
    });

    const total = list.length;
    const convertidos = list.filter(l => l.estado_lead === ESTADO_LEAD_INGRESADO).length;
    const descartados = list.filter(l => l.estado_lead === ESTADO_LEAD_DESCARTADO).length;

    res.json({
      data: {
        total,
        convertidos,
        descartados,
        // Ni cerrados ni descartados: siguen vivos en el embudo.
        en_seguimiento: total - convertidos - descartados,
        tasa_conversion: porcentaje(convertidos, total),
        tasa_descarte: porcentaje(descartados, total),
        por_canal: desgloseLeads(list, l => l.canal, 'Sin canal'),
        por_vendedor: desgloseLeads(list, l => l.vendedor?.nombres, 'Sin asignar'),
        por_estado: desgloseLeads(list, l => l.estado_lead, 'Sin estado'),
        // La provincia se acompaña del departamento: hay provincias homónimas en
        // departamentos distintos y agruparlas juntas falsearía el corte.
        por_provincia: desgloseLeads(
          list,
          l => (l.ubigeo?.provincia ? `${l.ubigeo.provincia} (${l.ubigeo.departamento})` : null),
          'Sin ubicación'
        ),
        por_tipo_ascensor: desgloseLeads(list, l => l.tipo_ascensor?.nombre, 'Sin tipo'),
        // Motivos de descarte, para leer el "por qué" detrás del % descartado.
        motivos_descarte: desgloseLeads(
          list.filter(l => l.estado_lead === ESTADO_LEAD_DESCARTADO),
          l => (l.motivo_descarte || '').trim() || null,
          'Sin motivo registrado'
        ),
        leads: list
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte leads' });
  }
};

const ascensores = async (req, res) => {
  try {
    const list = await prisma.tbl_ascensores.findMany({
      where: { estado: 1, ...ascensorAlcanceWhere(req.user) },
      // El cliente del ascensor se resuelve vía su edificio (tbl_ascensores ya no
      // tiene relación directa a cliente desde la introducción de Edificios).
      include: { edificio: { include: { cliente: true } }, _count: { select: { servicios_ascensores: true, emergencias: true } } }
    });
    // Se expone `cliente` aplanado para mantener compatibilidad con los consumidores.
    const data = list.map(a => ({ ...a, cliente: a.edificio?.cliente || null }));
    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte ascensores' });
  }
};

const mantenimientosVencidos = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { desde, hasta } = req.query;
    const hoy = inicioDelDiaLima();
    // Vencido = fecha programada anterior a hoy. El rango (desde/hasta) acota
    // además por fecha programada; ambos límites se eligen en un mismo calendario.
    const fechaWhere = { lt: hoy };
    if (desde) fechaWhere.gte = parseYMDLima(desde);
    if (hasta) {
      // Si el "hasta" es futuro, basta con lt:hoy (los vencidos nunca son futuros).
      const finHasta = parseYMDFinDiaLima(hasta);
      if (finHasta < hoy) fechaWhere.lte = finHasta;
    }
    const list = await prisma.tbl_servicios_proyectos.findMany({
      where: {
        estado: 1,
        origen: 'mantenimiento',
        estado_servicio: { in: ['Pendiente', 'Asignado'] },
        fecha_programada: fechaWhere
      },
      orderBy: { fecha_programada: 'asc' },
      include: { cliente: true, ascensores: { where: { estado: 1 }, include: { ascensor: true } }, tipo_servicio: true }
    });
    // El servicio viaja entero: se anulan el precio y el monto por ascensor para
    // los roles sin acceso financiero (mismo criterio que el resto de reportes).
    const sanit = ROLES_PRECIO.includes(req.user.rol_codigo) ? list : list.map(servicioSinPrecios);
    res.json({ data: sanit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte mantenimientos vencidos' });
  }
};

const moraPorCliente = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const hoy = inicioDelDiaLima();
    const cobros = await prisma.tbl_cobros.findMany({
      where: {
        estado: 1,
        saldo_pendiente: { gt: 0 },
        fecha_proximo_abono: { lt: hoy },
        AND: [porServicioRelacionWhere(req.user), whereCobroElegible()]
      },
      include: { cliente: true, servicio: true }
    });
    const agrupado = {};
    cobros.forEach(c => {
      const k = c.id_cliente;
      agrupado[k] ||= { cliente: c.cliente, total_saldo: 0, casos: 0, servicios: [] };
      agrupado[k].total_saldo += Number(c.saldo_pendiente);
      agrupado[k].casos += 1;
      agrupado[k].servicios.push({ codigo: c.servicio?.codigo, saldo: c.saldo_pendiente, vencimiento: c.fecha_proximo_abono });
    });
    res.json({ data: Object.values(agrupado).sort((a, b) => b.total_saldo - a.total_saldo) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte mora' });
  }
};

// Estado de los edificios por cliente. Clasifica cada cliente activo en cuatro
// grupos mutuamente excluyentes (la suma cuadra con el total de clientes):
//   activos      → tiene edificios y todos están activos
//   inactivos    → tiene edificios y todos están inactivos (dejó de recibir servicios)
//   mixto        → tiene edificios activos e inactivos
//   sin_edificios→ no tiene edificios registrados
// Exclusivo del Super Admin: es el único que ve el estado de edificios inactivos.
const GRUPO_EDIFICIOS = { ACTIVOS: 'activos', INACTIVOS: 'inactivos', MIXTO: 'mixto', SIN_EDIFICIOS: 'sin_edificios' };
const ORDEN_GRUPO_EDIFICIOS = [GRUPO_EDIFICIOS.INACTIVOS, GRUPO_EDIFICIOS.MIXTO, GRUPO_EDIFICIOS.ACTIVOS, GRUPO_EDIFICIOS.SIN_EDIFICIOS];

const clasificarEdificiosCliente = (edificios) => {
  const total = edificios.length;
  if (total === 0) return GRUPO_EDIFICIOS.SIN_EDIFICIOS;
  const activos = edificios.filter(e => e.estado === 1).length;
  const inactivos = total - activos;
  if (inactivos === 0) return GRUPO_EDIFICIOS.ACTIVOS;
  if (activos === 0) return GRUPO_EDIFICIOS.INACTIVOS;
  return GRUPO_EDIFICIOS.MIXTO;
};

const clientesEstadoEdificios = async (req, res) => {
  try {
    if (req.user.rol_codigo !== 'super_admin') return res.status(403).json({ error: 'No autorizado' });
    const clientes = await prisma.tbl_clientes.findMany({
      where: { estado: 1 },
      select: { id: true, nombre: true, edificios: { select: { estado: true } } },
      orderBy: { nombre: 'asc' }
    });
    const data = clientes.map(c => {
      const total = c.edificios.length;
      const activos = c.edificios.filter(e => e.estado === 1).length;
      return {
        cliente: { id: c.id, nombre: c.nombre },
        activos,
        inactivos: total - activos,
        total,
        grupo: clasificarEdificiosCliente(c.edificios)
      };
    });
    data.sort((a, b) => {
      const da = ORDEN_GRUPO_EDIFICIOS.indexOf(a.grupo) - ORDEN_GRUPO_EDIFICIOS.indexOf(b.grupo);
      return da !== 0 ? da : a.cliente.nombre.localeCompare(b.cliente.nombre, 'es');
    });
    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte estado de edificios por cliente' });
  }
};

const facturados = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const facturados = req.query.facturados !== '0';
    const realizados = await prisma.tbl_servicios_realizados.findMany({
      where: {
        estado: 1,
        estado_facturacion: facturados
          ? { in: ESTADOS_FACTURACION_COMPLETA }
          : { in: [ESTADO_FACTURACION_SIN, ESTADO_FACTURACION_PENDIENTE] },
        // Solo servicios habilitados para Contabilidad (misma regla única).
        AND: [porServicioRelacionWhere(req.user), whereElegibleContable()]
      },
      include: {
        servicio: {
          include: { cliente: true, ascensores: { where: { estado: 1 }, include: { ascensor: true } }, tipo_servicio: true, facturas: true, cobro: true }
        }
      },
      orderBy: { fecha_realizacion: 'desc' }
    });
    res.json({ data: realizados });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte facturación' });
  }
};

const abonosRegistrados = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const { desde, hasta } = req.query;
    const where = { estado: 1 };
    if (desde || hasta) {
      where.fecha_pago = {};
      if (desde) where.fecha_pago.gte = parseYMDLima(desde);
      if (hasta) where.fecha_pago.lte = parseYMDFinDiaLima(hasta);
    }
    // Ámbito del usuario: pago → cobro → servicio/proyecto.
    const tAbonos = tiposRegistroPermitidos(req.user);
    if (tAbonos) where.cobro = { is: { servicio: { is: { tipo_registro: { in: tAbonos.length ? tAbonos : ['__sin_ambito__'] } } } } };
    const pagos = await prisma.tbl_pagos.findMany({
      where, orderBy: { fecha_pago: 'desc' },
      include: { cobro: { include: { cliente: true, servicio: true } } }
    });
    res.json({ data: pagos });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte abonos' });
  }
};

/**
 * Reporte: ingresos por banco. Agrupa los pagos (tbl_pagos) por cuenta
 * bancaria de destino, devolviendo totales y el detalle de cada abono.
 * Los pagos sin cuenta bancaria (Efectivo, Otro) se agrupan por método
 * y moneda bajo "Sin cuenta", para no perder visibilidad de los ingresos.
 *
 * Filtros: desde, hasta (sobre fecha_pago); id_cuenta_bancaria, banco,
 * moneda (filtran a nivel relación cuenta_bancaria).
 */
const ingresosPorBanco = async (req, res) => {
  try {
    if (!ROLES_PRECIO.includes(req.user.rol_codigo)) return res.status(403).json({ error: 'No autorizado' });
    const { desde, hasta, id_cuenta_bancaria, banco, moneda } = req.query;

    const where = { estado: 1 };
    if (desde || hasta) {
      where.fecha_pago = {};
      if (desde) where.fecha_pago.gte = parseYMDLima(desde);
      if (hasta) where.fecha_pago.lte = parseYMDFinDiaLima(hasta);
    }
    if (id_cuenta_bancaria) {
      where.id_cuenta_bancaria = Number(id_cuenta_bancaria);
    } else if (banco || moneda) {
      const cuentaWhere = {};
      if (banco) cuentaWhere.banco = banco;
      if (moneda) cuentaWhere.moneda = moneda;
      where.cuenta_bancaria = { is: cuentaWhere };
    }
    // Ámbito del usuario: pago → cobro → servicio/proyecto.
    const tIngresos = tiposRegistroPermitidos(req.user);
    if (tIngresos) where.cobro = { is: { servicio: { is: { tipo_registro: { in: tIngresos.length ? tIngresos : ['__sin_ambito__'] } } } } };

    const pagos = await prisma.tbl_pagos.findMany({
      where,
      orderBy: { fecha_pago: 'desc' },
      include: {
        cuenta_bancaria: true,
        cobro: { include: { cliente: { select: { id: true, nombre: true } }, servicio: { select: { id: true, codigo: true } } } }
      }
    });

    const grupos = new Map();
    const totalesPorMoneda = {};

    for (const p of pagos) {
      const monto = Number(p.monto) || 0;
      let key;
      let meta;
      if (p.cuenta_bancaria) {
        const c = p.cuenta_bancaria;
        key = `cuenta:${c.id}`;
        meta = {
          id_cuenta: c.id,
          etiqueta: `${c.banco} · ${c.nombre}`,
          banco: c.banco,
          tipo_cuenta: c.tipo_cuenta,
          moneda: c.moneda,
          numero_cuenta: c.numero_cuenta,
          cci: c.cci,
          titular: c.titular
        };
      } else {
        const metodo = p.metodo_pago || 'Sin método';
        key = `sin-cuenta:${metodo}`;
        meta = {
          id_cuenta: null,
          etiqueta: `Sin cuenta — ${metodo}`,
          banco: null,
          tipo_cuenta: null,
          moneda: null,
          numero_cuenta: null,
          cci: null,
          titular: null,
          metodo_pago: metodo
        };
      }

      const grupo = grupos.get(key) || { ...meta, cantidad_pagos: 0, total: 0, pagos: [] };
      grupo.cantidad_pagos += 1;
      grupo.total += monto;
      grupo.pagos.push({
        id: p.id,
        fecha_pago: p.fecha_pago,
        metodo_pago: p.metodo_pago,
        monto,
        numero_abono: p.numero_abono,
        observaciones: p.observaciones,
        id_archivo_comprobante: p.id_archivo_comprobante,
        cliente: p.cobro?.cliente || null,
        servicio: p.cobro?.servicio || null
      });
      grupos.set(key, grupo);

      const m = meta.moneda || 'SIN_MONEDA';
      totalesPorMoneda[m] = (totalesPorMoneda[m] || 0) + monto;
    }

    const data = Array.from(grupos.values()).sort((a, b) => {
      if (a.id_cuenta == null && b.id_cuenta != null) return 1;
      if (a.id_cuenta != null && b.id_cuenta == null) return -1;
      return b.total - a.total;
    });

    res.json({ data: { grupos: data, totales_por_moneda: totalesPorMoneda } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error reporte ingresos por banco' });
  }
};

// Estados de ejecución que produce el dataset de mantenimientos. Se nombran
// para no repetir literales en el conteo. 'Proyectado' es la ocurrencia teórica
// del cronograma de un plan continuo que aún no se ha materializado en servicio.
const EJEC_REALIZADO = 'Realizado';
const EJEC_EN_CURSO = 'En curso';
const EJEC_CANCELADO = 'Cancelado';

/**
 * Reporte: mantenimientos por cliente (maestro-detalle).
 * Para cada cliente con planes activos devuelve el desglose POR PLAN de sus
 * mantenimientos programados, contando por estado de ejecución. Cuando se
 * recibe un rango (desde/hasta) los conteos reflejan solo las ocurrencias cuya
 * fecha programada cae dentro del rango.
 *
 * Reutiliza el dataset del módulo de mantenimientos (instancias materializadas
 * + proyecciones del cronograma) para no duplicar esa lógica.
 *
 * Query: id_cliente?, desde?, hasta?
 */
const mantenimientosPorCliente = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { id_cliente, desde, hasta } = req.query;
    const { construirDatasetReporteMantenimientos } = require('./mantenimientosController');
    const idsCliente = id_cliente ? [Number(id_cliente)] : null;

    const dataset = await construirDatasetReporteMantenimientos({
      idsCliente, idsAscensor: null, estadoEjecucion: null, desde, hasta
    });

    const data = dataset
      .map(grupo => {
        const progsPorPlan = new Map();
        for (const pr of grupo.programaciones) {
          const arr = progsPorPlan.get(pr.id_plan) || [];
          arr.push(pr);
          progsPorPlan.set(pr.id_plan, arr);
        }

        const planes = grupo.planes.map(plan => {
          const progs = progsPorPlan.get(plan.id) || [];
          const programados = progs.length;
          const realizados = progs.filter(p => p.estado_ejecucion === EJEC_REALIZADO).length;
          const en_curso = progs.filter(p => p.estado_ejecucion === EJEC_EN_CURSO).length;
          const cancelados = progs.filter(p => p.estado_ejecucion === EJEC_CANCELADO).length;
          // "Faltan" = programados aún por realizar (pendientes + proyectados),
          // descontando los ya realizados, en curso o cancelados.
          const faltan = programados - realizados - en_curso - cancelados;
          const ascsPlan = (plan.ascensores || []).map(a => a.ascensor).filter(Boolean);
          return {
            id_plan: plan.id,
            ascensor_codigo: ascsPlan.map(a => a.codigo).filter(Boolean).join(', ') || null,
            ascensor_ubicacion: ascsPlan.map(a => a.ubicacion).filter(Boolean).join(', ') || null,
            tipo_servicio: plan.tipo_servicio?.nombre || null,
            tipo_plan: plan.tipo_plan,
            // Frecuencias vigentes del plan: la de cada ascensor (pueden diferir).
            frecuencia: _frecuenciasDelPlan(plan),
            duracion_meses: plan.duracion_meses ?? null,
            monto_mensual: Number(plan.monto_mensual || 0),
            programados,
            realizados,
            faltan,
            en_curso,
            cancelados,
            gratuitos_cupo: Number(plan.cantidad_mantenimientos_gratuitos || 0),
            gratuitos_ejecutados: Number(plan.mantenimientos_gratuitos_ejecutados || 0)
          };
        });

        const resumen = planes.reduce((acc, p) => ({
          programados: acc.programados + p.programados,
          realizados: acc.realizados + p.realizados,
          faltan: acc.faltan + p.faltan,
          en_curso: acc.en_curso + p.en_curso,
          cancelados: acc.cancelados + p.cancelados
        }), { programados: 0, realizados: 0, faltan: 0, en_curso: 0, cancelados: 0 });

        return {
          id_cliente: grupo.cliente?.id ?? null,
          cliente_nombre: grupo.cliente?.nombre || '—',
          planes_total: planes.length,
          ...resumen,
          planes
        };
      })
      // Solo clientes con planes activos (un cliente sin planes no aporta filas).
      .filter(c => c.planes_total > 0)
      .sort((a, b) => a.cliente_nombre.localeCompare(b.cliente_nombre));

    res.json({ data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte mantenimientos por cliente' });
  }
};

/**
 * Reporte: mantenimientos programados (eventos) que aún no tienen servicio creado.
 * Devuelve un evento por línea con datos del cliente, ascensor, precio del plan
 * y la fecha programada. Útil para identificar mantenimientos por materializar.
 */
const mantenimientosProgramadosSinServicio = async (req, res) => {
  try {
    if (sinAmbitoServicio(req)) return res.json({ data: [] });
    const { desde, hasta } = req.query;
    const where = {
      estado: 1,
      id_mantenimiento_plan: { not: null },
      id_servicio: null
    };
    if (desde || hasta) {
      where.fecha_inicio = {};
      if (desde) where.fecha_inicio.gte = parseYMDLima(desde);
      if (hasta) where.fecha_inicio.lte = parseYMDFinDiaLima(hasta);
    }
    const eventos = await prisma.tbl_calendario_eventos.findMany({
      where,
      orderBy: { fecha_inicio: 'asc' },
      include: {
        mantenimiento_plan: {
          include: {
            cliente: { select: { id: true, nombre: true } },
            ascensores: { where: { estado: 1 }, include: { ascensor: { select: { id: true, codigo: true, ubicacion: true } } } },
            tipo_servicio: { select: { id: true, nombre: true } }
          }
        }
      }
    });

    // Ascensor real de cada evento: en el modelo mensual una visita del
    // cronograma cubre UN ascensor, y el evento es el de esa visita.
    const visitas = await prisma.tbl_mantenimientos_programacion.findMany({
      where: { id_evento: { in: eventos.map(e => e.id) }, estado: 1 },
      select: { id_evento: true, id_ascensor: true, numero_mes: true }
    });
    const visitaPorEvento = new Map(visitas.map(v => [v.id_evento, v]));

    const hoy = inicioDelDiaLima();
    const data = eventos.map(e => {
      const plan = e.mantenimiento_plan;
      const fecha = e.fecha_inicio;
      const vencido = fecha && new Date(fecha) < hoy;
      // El plan se cobra por un monto MENSUAL global: una fecha suelta no
      // tiene precio propio. Se informa el mensual como referencia.
      const precioPlan = plan ? Number(plan.monto_mensual || 0) : null;
      const monedaPlan = plan?.moneda || plan?.ascensores?.[0]?.moneda || 'PEN';
      const visita = visitaPorEvento.get(e.id) || null;
      const ascsPlan = (plan?.ascensores || []).map(a => a.ascensor).filter(Boolean);
      // Con visita del cronograma, el ascensor concreto; si no (evento legado),
      // se listan los del plan como antes.
      const ascs = visita
        ? ascsPlan.filter(a => a.id === visita.id_ascensor)
        : ascsPlan;
      const ascensor = ascs.length
        ? { codigo: ascs.map(a => a.codigo).filter(Boolean).join(', '), ubicacion: ascs.map(a => a.ubicacion).filter(Boolean).join(', ') || null }
        : null;
      return {
        id_evento: e.id,
        fecha_programada: fecha,
        vencido,
        id_plan: plan?.id || null,
        cliente: plan?.cliente ? { id: plan.cliente.id, nombre: plan.cliente.nombre } : null,
        ascensor,
        tipo_servicio: plan?.tipo_servicio || null,
        // `precio` = monto mensual del plan (importe de referencia del mes).
        precio: precioPlan,
        moneda: monedaPlan,
        numero_mes: visita?.numero_mes ?? null,
        titulo: e.titulo,
        tipo_plan: plan?.tipo_plan || null,
        frecuencia: plan ? _frecuenciasDelPlan(plan) : null
      };
    });

    // Sanitizar precios para roles sin acceso financiero.
    const sanit = ROLES_PRECIO.includes(req.user.rol_codigo)
      ? data
      : data.map(d => ({ ...d, precio: null }));
    res.json({ data: sanit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error en reporte mantenimientos programados sin servicio' });
  }
};

module.exports = {
  operativos, cobros, tecnicos, leads, ascensores,
  mantenimientosVencidos, moraPorCliente, facturados, abonosRegistrados,
  emergenciasAtendidas, mantenimientosCumplidos, serviciosFinalizados,
  pendientesDeCobro, cobrosVencidos, historialTecnicoAscensor,
  mantenimientosPorCliente, mantenimientosProgramadosSinServicio,
  ingresosPorBanco, correctivos, atencionesRapidas,
  clientesEstadoEdificios
};
