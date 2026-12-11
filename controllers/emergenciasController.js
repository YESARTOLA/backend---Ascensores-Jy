const prisma = require('../config/prisma');
const { ESTADO_EVENTO_CANCELADO } = require('../utils/estadoEvento');
const { puedeVerFinanzasReq, servicioSinPrecios } = require('../utils/visibilidadFinanzas');
const { generarCodigoServicio } = require('../utils/codigoServicio');
const { datosSitioParaServicio } = require('../utils/datosSitioAscensor');
const { registrarAuditoria } = require('../utils/auditoria');
const {
  hmLima, ymdLima, inicioDelDiaLima, parseYMDLima, finDelDiaLima, ymdDeFecha, parseDateTimeLocalLima
} = require('../utils/tiempo');
const { sincronizarRecordatorioEmergencia, sincronizarRecordatorioServicio } = require('../utils/recordatoriosAuto');
const { paginar, nulosAlFinal } = require('../utils/paginacion');
const { derivarEjecucion, fechaInicioReal, INCLUDE_HISTORIAL_INICIO } = require('../utils/ejecucionFechas');
const { validarConsistenciaAsignaciones } = require('../utils/asignacionesValidaciones');
const { ESTADO_SERVICIO_CANCELADO } = require('../utils/estadoServicio');
const { ESTADO_EMERGENCIA_INICIAL, ESTADOS_EMERGENCIA } = require('../utils/estadoAtencion');
const { historialDeEmergencia } = require('../utils/historialCambios');
const { whereFiltrosAtencion, tecnicosAsignadosEn } = require('../utils/filtrosAtencion');
const { whereServicioAsignadoSiTecnico } = require('../utils/visibilidadCalendario');
const { subtipoPorDefectoDeModulo, clasificarTipoServicio } = require('../utils/clasificacionServicio');
const { visibilidadPorAscensorWhere, aplicarVisibilidadWhere } = require('../utils/visibilidadEdificio');
const { porAscensorEdificioWhere, conAlcance } = require('../utils/alcanceUsuario');
const { bajaServicioCascadaEnTx, purgarObjetosWasabi, liberarTecnicos } = require('../utils/reversionEliminacion');
const adjuntos = require('../utils/adjuntosEmergencia');
const { INCLUDE_ADJUNTOS, COUNT_ADJUNTOS, vincularAdjuntosEnTx, bajaAdjuntosEnTx } = adjuntos;
const {
  sincronizarDiasYEventos,
  reprogramarConservandoForma,
  ConfirmacionRequeridaError
} = require('../utils/diasServicio');
const { normalizarProgramacion } = require('../utils/programacionDias');
const {
  PRIORIDAD_SERVICIO, urgenciaParaAlta, urgenciaParaEdicion, rangoUrgencia, cambiarUrgenciaHandler
} = require('../utils/urgenciaAtencion');

// La emergencia se registra siempre sin costo (ver `crear`), así que en el alta
// no interviene ningún rol de precio. Esta lista solo rige la EDICIÓN: si una
// emergencia concreta terminó teniendo importe, únicamente estos roles pueden
// cambiarlo desde aquí.
const ROLES_PRECIO_EM = ['super_admin', 'admin', 'contabilidad'];

/**
 * Cláusula de visibilidad de emergencias para un usuario. Única fuente de verdad
 * compartida por el listado y por los endpoints de adjuntos, para que un técnico
 * no pueda alcanzar por una vía lo que el listado le oculta por la otra.
 */
function whereEmergenciasVisibles(user) {
  const where = { estado: 1 };
  const filtroServicio = whereServicioAsignadoSiTecnico(user);
  if (filtroServicio) where.servicio = filtroServicio;
  // Oculta a roles distintos de super_admin las emergencias de edificios inactivos.
  aplicarVisibilidadWhere(where, visibilidadPorAscensorWhere(user));
  // Alcance por tipo de edificio (Administrador acotado a Edificios u Obras).
  conAlcance(where, porAscensorEdificioWhere(user));
  return where;
}

/**
 * «Foto» legible de una emergencia para la auditoría: los datos que se editan
 * en su formulario, con los nombres ya resueltos (cliente, ascensor, archivos)
 * y las fechas como YYYY-MM-DD. Se guarda antes y después de cada edición; el
 * botón «Historial» compara una con otra (utils/historialCambios.js).
 */
async function fotoEmergencia(id, db = prisma) {
  const em = await db.tbl_emergencias.findUnique({
    where: { id },
    select: {
      id: true, id_servicio: true, id_cliente: true, id_ascensor: true,
      motivo: true, nivel_urgencia: true, observaciones: true, fecha_reporte: true,
      cliente: { select: { nombre: true } },
      ascensor: { select: { codigo: true, edificio: { select: { nombre: true } } } },
      archivos: {
        where: { estado: 1 }, orderBy: [{ orden: 'asc' }, { id: 'asc' }],
        select: { archivo: { select: { nombre_original: true } } }
      },
      servicio: {
        select: {
          fecha_programada: true, hora_programada: true, fecha_estimada_entrega: true,
          dias: { where: { estado: 1 }, orderBy: { fecha: 'asc' }, select: { fecha: true } }
        }
      }
    }
  });
  if (!em) return null;
  const s = em.servicio;
  const dias = s?.dias?.length
    ? s.dias.map(d => ymdDeFecha(d.fecha))
    : (s?.fecha_programada ? [ymdDeFecha(s.fecha_programada)] : []);
  return {
    id: em.id,
    id_cliente: em.id_cliente,
    cliente: em.cliente?.nombre || null,
    id_ascensor: em.id_ascensor,
    ascensor: [em.ascensor?.codigo, em.ascensor?.edificio?.nombre].filter(Boolean).join(' · ') || null,
    motivo: em.motivo,
    nivel_urgencia: em.nivel_urgencia,
    // «YYYY-MM-DD HH:mm» en hora de Lima (formato 'fechaHora' del historial).
    fecha_reporte: em.fecha_reporte ? `${ymdLima(em.fecha_reporte)} ${hmLima(em.fecha_reporte)}` : null,
    dias_programados: dias,
    hora_programada: s?.hora_programada || null,
    fecha_estimada_entrega: s?.fecha_estimada_entrega ? ymdDeFecha(s.fecha_estimada_entrega) : null,
    observaciones: em.observaciones || null,
    adjuntos: em.archivos.map(a => a.archivo?.nombre_original).filter(Boolean)
  };
}

// Margen para el reloj del navegador: el formulario precarga «ahora» con la
// hora del equipo del usuario, que puede ir unos minutos adelantado.
const MARGEN_FUTURO_REPORTE_MS = 5 * 60000;

/**
 * «Fecha y hora reportada»: cuándo avisó el cliente de la emergencia (input
 * datetime-local, hora de Lima). Se registra a menudo después del aviso, por
 * eso es editable y distinta de la fecha de registro (date_time_registration).
 * Sin valor (undefined, null o '') → { valor: null }: el alta usa «ahora» y la
 * edición conserva la que había.
 */
function leerFechaReporte(v) {
  if (v === undefined || v === null || String(v).trim() === '') return { valor: null };
  const f = parseDateTimeLocalLima(v);
  if (!f || isNaN(f.getTime())) return { error: 'La fecha y hora reportada no es válida.' };
  if (f.getTime() > Date.now() + MARGEN_FUTURO_REPORTE_MS) {
    return { error: 'La fecha y hora reportada no puede ser posterior al momento actual.' };
  }
  return { valor: f };
}

/** Cancelada = el trabajo no se hizo: es lo único que ya no se edita. */
function esEmergenciaCancelada(em) {
  return em?.estado_emergencia === 'Cancelada' || em?.servicio?.estado_servicio === ESTADO_SERVICIO_CANCELADO;
}

// Devuelve una emergencia por id con la misma forma que una fila del listado
// (incluye servicio + ejecución). Lo consume el frontend para abrir el modal de
// edición desde la página del servicio (ServicioDetalle → /emergencias?edit=ID).
const obtener = async (req, res) => {
  try {
    const id = Number(req.params.id);
    // Misma visibilidad que el listado: el técnico solo abre las suyas.
    const em = await prisma.tbl_emergencias.findFirst({
      where: { ...whereEmergenciasVisibles(req.user), id },
      include: {
        cliente: true,
        ascensor: { include: { edificio: true } },
        archivos: INCLUDE_ADJUNTOS,
        servicio: {
          include: {
            asignaciones: { include: { tecnico: true }, where: { estado: 1 } },
            // Grilla de días programados: el formulario de edición precarga con
            // ella la programación (rangos y/o fechas sueltas).
            dias: { where: { estado: 1 }, orderBy: { fecha: 'asc' } },
            historial_estados: { where: { estado: 1 }, orderBy: { fecha_cambio: 'asc' } },
            servicio_realizado: { select: { fecha_realizacion: true } }
          }
        }
      }
    });
    if (!em) return res.status(404).json({ error: 'Emergencia no encontrada' });
    // El servicio vinculado trae `precio_interno`: se anula para quien no puede
    // ver datos económicos (el formulario ya le oculta el campo de precio).
    const servicioEm = puedeVerFinanzasReq(req) ? em.servicio : servicioSinPrecios(em.servicio);
    res.json({ data: { ...em, servicio: servicioEm, ejecucion: derivarEjecucion(em.servicio) } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener emergencia' });
  }
};

// ---- Orden por columna del listado ----
// (Los mismos criterios están en correctivosController.js: la tabla es igual.)

// Estado por el orden del catálogo (En atención → Atendida → Cancelada), no
// alfabético. Es el valor guardado que pinta la celda, que el servicio mantiene
// al día (utils/estadoAtencion.js).
const ordenPorCatalogo = (campo, catalogo) => ({
  select: { [campo]: true },
  valor: r => {
    if (!r[campo]) return null;
    const i = catalogo.indexOf(r[campo]);
    return i >= 0 ? i : catalogo.length;
  }
});

// Claves = `campo` de cada <ThOrden> en pages/Emergencias.jsx.
// Las tres fechas de la tabla: registro (alta en el sistema), reportada (cuándo
// avisó el cliente; se elige en el formulario) y ejecución (inicio real del
// servicio vinculado, el mismo dato del filtro «Inicio de ejecución»).
const ORDENES_EMERGENCIAS = {
  registro: dir => [{ date_time_registration: nulosAlFinal(dir) }, { fecha_reporte: dir }],
  reportada: dir => ({ fecha_reporte: dir }),
  edificio: dir => [{ ascensor: { edificio: { nombre: dir } } }, { ascensor: { codigo: dir } }],
  motivo: dir => ({ motivo: dir }),
  ejecucion: {
    select: { servicio: { select: { historial_estados: INCLUDE_HISTORIAL_INICIO } } },
    valor: e => {
      const inicio = fechaInicioReal(e.servicio);
      return inicio ? new Date(inicio).getTime() : null;
    }
  },
  estado: ordenPorCatalogo('estado_emergencia', ESTADOS_EMERGENCIA),
  // En seguimiento → Cotizado → Aceptado; los valores anteriores, detrás.
  urgencia: { select: { nivel_urgencia: true }, valor: e => rangoUrgencia('emergencia', e.nivel_urgencia) },
  servicio: dir => ({ servicio: { codigo: dir } }),
  // Técnicos asignados, unidos como en la celda.
  tecnico: {
    select: {
      servicio: {
        select: {
          asignaciones: {
            where: { estado: 1 }, orderBy: { id: 'asc' },
            select: { tecnico: { select: { nombre: true } } }
          }
        }
      }
    },
    valor: e => (e.servicio?.asignaciones || []).map(a => a.tecnico?.nombre).filter(Boolean).join(', ')
  },
  // Adjuntos activos (el chip): un _count filtrado no se puede ordenar en Prisma.
  adjuntos: { select: { _count: COUNT_ADJUNTOS }, valor: e => e._count?.archivos ?? 0 }
};

const listar = async (req, res) => {
  try {
    const { estado_emergencia, nivel_urgencia, q } = req.query;
    const where = whereEmergenciasVisibles(req.user);
    if (estado_emergencia) where.estado_emergencia = estado_emergencia;
    if (nivel_urgencia) where.nivel_urgencia = nivel_urgencia;
    // Técnico asignado, inicio de ejecución (rango) y N.º de orden de trabajo,
    // sobre el servicio vinculado.
    conAlcance(where, whereFiltrosAtencion(req.query));
    // Buscador libre: edificio/obra, cliente, ascensor, distrito, motivo y código del servicio.
    if (q) where.OR = [
      { motivo: { contains: q, mode: 'insensitive' } },
      { cliente: { nombre: { contains: q, mode: 'insensitive' } } },
      { ascensor: { codigo: { contains: q, mode: 'insensitive' } } },
      { ascensor: { edificio: { nombre: { contains: q, mode: 'insensitive' } } } },
      { ascensor: { edificio: { distrito: { contains: q, mode: 'insensitive' } } } },
      { servicio: { codigo: { contains: q, mode: 'insensitive' } } }
    ];
    const result = await paginar(
      prisma.tbl_emergencias,
      {
        where, orderBy: { id: 'desc' },
        include: {
          cliente: true,
          ascensor: { include: { edificio: true } },
          // Solo el CONTADOR de adjuntos: la tabla pinta un chip con el número y
          // el detalle se pide al abrir el modal. Traer las filas aquí cargaría
          // los adjuntos de la página entera para nada.
          _count: COUNT_ADJUNTOS,
          servicio: {
            include: {
              asignaciones: { include: { tecnico: true }, where: { estado: 1 } },
              dias: { where: { estado: 1 }, orderBy: { fecha: 'asc' } },
              historial_estados: { where: { estado: 1 }, orderBy: { fecha_cambio: 'asc' } },
              servicio_realizado: { select: { fecha_realizacion: true } }
            }
          }
        }
      },
      req.query,
      { ordenes: ORDENES_EMERGENCIAS }
    );
    const verFinanzas = puedeVerFinanzasReq(req);
    const data = result.data.map(em => ({
      ...em,
      servicio: verFinanzas ? em.servicio : servicioSinPrecios(em.servicio),
      ejecucion: derivarEjecucion(em.servicio)
    }));
    res.json({ ...result, data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar emergencias' });
  }
};

// Opciones del filtro «Técnico»: quienes figuran asignados en las emergencias
// que este usuario ve (utils/filtrosAtencion.js → tecnicosAsignadosEn).
const listarTecnicos = async (req, res) => {
  try {
    const data = await tecnicosAsignadosEn(prisma, 'emergencia', whereEmergenciasVisibles(req.user));
    res.json({ data });
  } catch (err) {
    console.error('[emergencias.listarTecnicos]', err);
    res.status(500).json({ error: 'Error al listar técnicos de emergencias' });
  }
};

const crear = async (req, res) => {
  try {
    const d = req.body;
    if (!d.id_cliente || !d.id_ascensor || !d.motivo) {
      return res.status(400).json({ error: 'Cliente, ascensor y motivo son obligatorios' });
    }
    // Un ascensor con la instalación cancelada no admite servicios.
    const ascSel = await prisma.tbl_ascensores.findUnique({ where: { id: Number(d.id_ascensor) }, select: { estado_operativo: true } });
    if (ascSel?.estado_operativo === 'Instalación cancelada') {
      return res.status(400).json({ error: 'Este ascensor tiene la instalación cancelada y no admite servicios.' });
    }
    // LA EMERGENCIA NACE SIN COSTO. Es una decisión de negocio, no un permiso:
    // atender una emergencia no se cobra, así que el alta no pide precio a
    // ningún rol (el formulario tampoco lo muestra) y el servicio se crea en 0
    // con la marca `sin_cobro`. Si un caso concreto sí debe cobrarse, se ajusta
    // después desde el servicio vinculado, que es donde vive el dato económico.
    const sinCobro = true;
    const precioFinal = 0;
    // Sin cobro no hay nada que facturar: la bandera acompaña al precio en 0.
    // Si el caso terminara cobrándose, tanto el importe como la factura se
    // habilitan desde el servicio vinculado, no desde el alta de la emergencia.
    const requiereFactura = 0;

    const tecnicos = Array.isArray(d.tecnicos) ? d.tecnicos : [];

    const consistencia = validarConsistenciaAsignaciones(tecnicos);
    if (!consistencia.ok) return res.status(400).json({ error: consistencia.error });

    const reporte = leerFechaReporte(d.fecha_reporte);
    if (reporte.error) return res.status(400).json({ error: reporte.error });

    // Fechas de agenda: el usuario elige la fecha programada (por defecto hoy) y,
    // opcionalmente, una fecha estimada de término. Los DÍAS DE TRABAJO pueden
    // ser un rango, fechas sueltas o una combinación (`dias`; ver
    // utils/programacionDias): el técnico solo verá esos días en su calendario.
    let fechasProgramacion;
    try { fechasProgramacion = normalizarProgramacion(d.dias ?? null); }
    catch (e) { return res.status(400).json({ error: e.message }); }

    const fechaProgramada = fechasProgramacion
      ? parseYMDLima(fechasProgramacion[0])
      : (d.fecha_programada ? parseYMDLima(d.fecha_programada) : inicioDelDiaLima());
    const horaProgramada = d.hora_programada || hmLima();
    const fechaEstimadaEntrega = d.fecha_estimada_entrega ? parseYMDLima(d.fecha_estimada_entrega) : null;
    if (fechaEstimadaEntrega && fechaEstimadaEntrega < fechaProgramada) {
      return res.status(400).json({ error: 'La fecha estimada de término no puede ser anterior a la fecha programada.' });
    }

    const codigo = await generarCodigoServicio();
    // Subtipo vinculado al módulo Emergencias (SSoT). Sin él no se puede clasificar.
    const tipoEmergencia = await subtipoPorDefectoDeModulo(prisma, 'emergencia');
    if (!tipoEmergencia) {
      return res.status(400).json({ error: 'No hay un subtipo de servicio vinculado al módulo Emergencias. Créelo en Tipos de servicio.' });
    }
    const { tipo_registro: tipoRegistroEm } = clasificarTipoServicio(tipoEmergencia);
    // Contacto en sitio y cuarto de máquinas heredados de la ficha del ascensor.
    const datosSitio = await datosSitioParaServicio(prisma, [d.id_ascensor], d);

    const servicio = await prisma.tbl_servicios_proyectos.create({
      data: {
        codigo,
        tipo_registro: tipoRegistroEm,
        id_tipo_servicio: tipoEmergencia.id,
        id_cliente: Number(d.id_cliente),
        origen: 'emergencia',
        titulo: `Emergencia – ${d.motivo.substring(0, 80)}`,
        descripcion: d.motivo,
        fecha_programada: fechaProgramada,
        hora_programada: horaProgramada,
        duracion_dias: fechasProgramacion ? fechasProgramacion.length : 1,
        fecha_estimada_entrega: fechaEstimadaEntrega,
        // La urgencia es solo informativa (utils/urgenciaAtencion.js): ya no
        // fija la prioridad del servicio.
        prioridad: PRIORIDAD_SERVICIO.emergencia,
        // Asignado exige técnico Y fecha: aquí la fecha siempre se registra al
        // crear, así que basta con que venga algún técnico.
        estado_servicio: tecnicos.length > 0 ? 'Asignado' : 'Pendiente',
        precio_interno: precioFinal,
        moneda: d.moneda || 'PEN',
        sin_cobro: sinCobro ? 1 : 0,
        requiere_factura: requiereFactura,
        observaciones: d.observaciones || null,
        ...datosSitio,
        user_id_registration: req.user.id,
        ascensores: {
          create: [{
            id_ascensor: Number(d.id_ascensor),
            monto: precioFinal || 0,
            moneda: d.moneda || 'PEN',
            user_id_registration: req.user.id
          }]
        }
      }
    });

    const emergencia = await prisma.tbl_emergencias.create({
      data: {
        id_servicio: servicio.id,
        id_cliente: Number(d.id_cliente),
        id_ascensor: Number(d.id_ascensor),
        motivo: d.motivo,
        nivel_urgencia: urgenciaParaAlta('emergencia', d.nivel_urgencia),
        // Sin fecha reportada, la de la base: el momento del registro.
        ...(reporte.valor ? { fecha_reporte: reporte.valor } : {}),
        // Luego lo mantiene al día el servicio (utils/estadoAtencion.js).
        estado_emergencia: ESTADO_EMERGENCIA_INICIAL,
        observaciones: d.observaciones || null,
        user_id_registration: req.user.id
      }
    });

    // Adjuntos de contexto: el modal los sube a POST /archivos antes de guardar
    // (la emergencia aún no existía) y manda aquí los ids resultantes.
    await vincularAdjuntosEnTx(prisma, emergencia.id, d.archivos, req.user.id);

    // Grilla de días + un evento de calendario por día programado. Con un solo
    // día se conserva el comportamiento previo (evento único que puede
    // extenderse hasta la fecha estimada de término).
    await sincronizarDiasYEventos(prisma, servicio.id, {
      userId: req.user.id,
      fechas: fechasProgramacion,
      tituloBase: `EMERGENCIA ${servicio.codigo}`,
      tipoEvento: 'emergencia',
      idEmergencia: emergencia.id,
      fechaFinEvento: fechaEstimadaEntrega ? finDelDiaLima(fechaEstimadaEntrega) : null
    });

    // Asignar técnicos al servicio si vienen en la creación
    if (tecnicos.length > 0) {
      for (const t of tecnicos) {
        if (!t.id_tecnico) continue;
        await prisma.tbl_servicios_asignaciones.create({
          data: {
            id_servicio: servicio.id,
            id_tecnico: Number(t.id_tecnico),
            rol_asignacion: t.rol_asignacion || 'Apoyo',
            responsable_principal: t.responsable_principal ? 1 : 0,
            responsable_documentacion: t.responsable_documentacion ? 1 : 0,
            asignado_por: req.user.id,
            user_id_registration: req.user.id
          }
        });
      }

    }

    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_emergencias', id_entidad: emergencia.id,
      accion: 'CREATE', valor_nuevo: (await fotoEmergencia(emergencia.id)) || emergencia, ip: req.ip
    });
    sincronizarRecordatorioEmergencia(emergencia.id).catch(err => console.error('Sync rec emergencia:', err));
    sincronizarRecordatorioServicio(servicio.id).catch(err => console.error('Sync rec servicio:', err));
    res.status(201).json({ data: { emergencia, servicio } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear emergencia: ' + err.message });
  }
};

const actualizar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const d = req.body;
    // Cualquier rol que ve la emergencia la edita (ver utils/registrosTecnico.js,
    // «EMERGENCIAS: edición abierta»); la visibilidad del listado acota al técnico
    // a las suyas.
    if (!await emergenciaVisible(req.user, id)) return res.status(404).json({ error: 'Emergencia no encontrada' });
    const previo = await prisma.tbl_emergencias.findUnique({
      where: { id },
      include: { servicio: { include: { ascensores: { where: { estado: 1 } } } } }
    });
    if (!previo) return res.status(404).json({ error: 'No encontrada' });

    // Se edita en cualquier estado —también atendida, finalizada o ya cerrada—,
    // salvo cancelada: ese trabajo no se hizo, y reprogramarla volvería a poner
    // días en la agenda de un servicio muerto.
    if (esEmergenciaCancelada(previo)) {
      return res.status(409).json({ error: 'La emergencia está cancelada y no se puede editar.' });
    }

    const servicioPrevio = previo.servicio;
    const cambiaServicio = (
      d.id_cliente !== undefined ||
      d.id_ascensor !== undefined ||
      d.precio_interno !== undefined ||
      d.sin_cobro !== undefined ||
      d.motivo !== undefined ||
      // La urgencia no cuenta: es informativa y no viaja al servicio.
      d.moneda !== undefined ||
      d.requiere_factura !== undefined
    );
    // Con el servicio ya cotizado para cobro, la cotización es del cliente
    // original: cambiarlo aquí dejaría el cobro a nombre de otro.
    const clienteNuevo = d.id_cliente ? Number(d.id_cliente) : null;
    if (clienteNuevo && servicioPrevio?.id_cotizacion && clienteNuevo !== servicioPrevio.id_cliente) {
      return res.status(409).json({
        error: 'El servicio de esta emergencia ya tiene una cotización de cobro: el cliente no se puede cambiar.'
      });
    }

    const puedeCambiarPrecio = ROLES_PRECIO_EM.includes(req.user.rol_codigo);
    const sinCobroNuevo = d.sin_cobro !== undefined
      ? (d.sin_cobro === true || d.sin_cobro === 1 || d.sin_cobro === '1' ? 1 : 0)
      : servicioPrevio?.sin_cobro;
    const precioRecibido = d.precio_interno !== undefined ? Number(d.precio_interno) : null;
    const precioFinal = sinCobroNuevo === 1 ? 0 : (puedeCambiarPrecio && precioRecibido !== null ? precioRecibido : Number(servicioPrevio?.precio_interno || 0));
    const requiereFacturaNuevo = d.requiere_factura !== undefined
      ? (d.requiere_factura === true || d.requiere_factura === 1 || d.requiere_factura === '1' ? 1 : 0)
      : servicioPrevio?.requiere_factura;
    const nuevoMotivo = d.motivo ?? previo.motivo;
    const urgencia = urgenciaParaEdicion('emergencia', d.nivel_urgencia, previo.nivel_urgencia);
    if (urgencia.error) return res.status(400).json({ error: urgencia.error });
    const nuevoNivel = urgencia.valor;
    const reporte = leerFechaReporte(d.fecha_reporte);
    if (reporte.error) return res.status(400).json({ error: reporte.error });
    const nuevaMoneda = d.moneda ?? servicioPrevio?.moneda ?? 'PEN';
    const nuevoIdCliente = d.id_cliente ? Number(d.id_cliente) : (servicioPrevio?.id_cliente ?? previo.id_cliente);
    const nuevoIdAscensor = d.id_ascensor ? Number(d.id_ascensor) : (servicioPrevio?.id_ascensor ?? previo.id_ascensor);

    // Fechas de agenda (opcionales en el payload: si no vienen, se conservan).
    // `dias` (rangos y/o fechas sueltas) manda sobre `fecha_programada`: esta
    // pasa a ser el primer día del trabajo.
    let fechasProgramacion;
    try { fechasProgramacion = normalizarProgramacion(d.dias ?? null); }
    catch (e) { return res.status(400).json({ error: e.message }); }

    const nuevaFechaProgramada = fechasProgramacion
      ? parseYMDLima(fechasProgramacion[0])
      : (d.fecha_programada !== undefined
        ? (d.fecha_programada ? parseYMDLima(d.fecha_programada) : servicioPrevio?.fecha_programada)
        : servicioPrevio?.fecha_programada);
    const nuevaHoraProgramada = d.hora_programada !== undefined
      ? (d.hora_programada || null)
      : servicioPrevio?.hora_programada;
    const nuevaFechaEstimada = d.fecha_estimada_entrega !== undefined
      ? (d.fecha_estimada_entrega ? parseYMDLima(d.fecha_estimada_entrega) : null)
      : servicioPrevio?.fecha_estimada_entrega;
    if (nuevaFechaProgramada && nuevaFechaEstimada && nuevaFechaEstimada < nuevaFechaProgramada) {
      return res.status(400).json({ error: 'La fecha estimada de término no puede ser anterior a la fecha programada.' });
    }

    // Validar que el ascensor pertenezca al cliente seleccionado
    if (cambiaServicio) {
      const ascBD = await prisma.tbl_ascensores.findUnique({ where: { id: nuevoIdAscensor }, include: { edificio: { select: { id_cliente: true } } } });
      if (!ascBD || ascBD.estado !== 1) {
        return res.status(400).json({ error: 'Ascensor inválido o inactivo' });
      }
      if (ascBD.edificio?.id_cliente !== nuevoIdCliente) {
        return res.status(400).json({ error: `El ascensor ${ascBD.codigo} no pertenece al cliente seleccionado` });
      }
    }

    // Foto del «antes» para el historial, tomada justo antes de escribir.
    const fotoPrevia = await fotoEmergencia(id);

    let emergenciaActualizada;
    try {
      emergenciaActualizada = await prisma.$transaction(async (tx) => {
      const em = await tx.tbl_emergencias.update({
        where: { id },
        data: {
          id_cliente: nuevoIdCliente,
          id_ascensor: nuevoIdAscensor,
          motivo: nuevoMotivo,
          nivel_urgencia: nuevoNivel,
          ...(reporte.valor ? { fecha_reporte: reporte.valor } : {}),
          // `estado_emergencia` no se edita: lo deriva el servicio que atiende la
          // emergencia (ver sincronizarEstadoAtencion en utils/estadoServicio.js).
          observaciones: d.observaciones ?? previo.observaciones,
          user_id_modification: req.user.id, date_time_modification: new Date()
        }
      });

      // Propagar al servicio vinculado los campos que afectan ejecución y cobro
      if (servicioPrevio) {
        await tx.tbl_servicios_proyectos.update({
          where: { id: servicioPrevio.id },
          data: {
            id_cliente: nuevoIdCliente,
            titulo: `Emergencia – ${nuevoMotivo.substring(0, 80)}`,
            descripcion: nuevoMotivo,
            precio_interno: precioFinal,
            moneda: nuevaMoneda,
            sin_cobro: sinCobroNuevo,
            requiere_factura: requiereFacturaNuevo,
            fecha_programada: nuevaFechaProgramada,
            hora_programada: nuevaHoraProgramada,
            fecha_estimada_entrega: nuevaFechaEstimada,
            observaciones: d.observaciones ?? servicioPrevio.observaciones,
            user_id_modification: req.user.id, date_time_modification: new Date()
          }
        });

        // Resincronizar la junction tbl_servicios_ascensores: las emergencias
        // tienen un único ascensor, así que soft-delete los demás y upsert
        // el ascensor seleccionado.
        await tx.tbl_servicios_ascensores.updateMany({
          where: { id_servicio: servicioPrevio.id, id_ascensor: { not: nuevoIdAscensor } },
          data: { estado: 0, user_id_modification: req.user.id, date_time_modification: new Date() }
        });
        await tx.tbl_servicios_ascensores.upsert({
          where: { id_servicio_id_ascensor: { id_servicio: servicioPrevio.id, id_ascensor: nuevoIdAscensor } },
          update: { monto: precioFinal, moneda: nuevaMoneda, estado: 1, user_id_modification: req.user.id, date_time_modification: new Date() },
          create: { id_servicio: servicioPrevio.id, id_ascensor: nuevoIdAscensor, monto: precioFinal, moneda: nuevaMoneda, user_id_registration: req.user.id }
        });

        // Regenerar días + eventos. Qué fechas: las enviadas; si solo se movió la
        // fecha programada, la programación vigente desplazada (conserva su
        // forma: 10/15/20 movido una semana → 17/22/27); si no, se conserva.
        if (nuevaFechaProgramada) {
          let fechas = fechasProgramacion;
          if (!fechas && d.fecha_programada !== undefined) {
            fechas = await reprogramarConservandoForma(tx, servicioPrevio.id, {
              nuevoInicio: ymdDeFecha(nuevaFechaProgramada)
            });
          }
          await sincronizarDiasYEventos(tx, servicioPrevio.id, {
            userId: req.user.id,
            confirmar: d.confirmar === true,
            fechas,
            tituloBase: `EMERGENCIA ${servicioPrevio.codigo}`,
            tipoEvento: 'emergencia',
            idEmergencia: previo.id,
            fechaFinEvento: nuevaFechaEstimada ? finDelDiaLima(nuevaFechaEstimada) : null
          });
        }
      }
      return em;
      }, { timeout: 20000 });
    } catch (e) {
      // Reprogramar dejando fuera días ya trabajados exige confirmación explícita.
      if (e instanceof ConfirmacionRequeridaError || e.code === 'REQUIERE_CONFIRMACION') {
        return res.status(409).json({
          error: 'La nueva programación dejaría fuera días que ya tienen evidencia',
          requiere_confirmacion: true,
          dias_con_evidencia: e.diasConEvidencia || []
        });
      }
      throw e;
    }

    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_emergencias', id_entidad: id,
      accion: 'UPDATE',
      valor_anterior: fotoPrevia || previo,
      valor_nuevo: (await fotoEmergencia(id)) || emergenciaActualizada,
      ip: req.ip
    });
    sincronizarRecordatorioEmergencia(id).catch(err => console.error('Sync rec emergencia:', err));
    if (servicioPrevio) {
      sincronizarRecordatorioServicio(servicioPrevio.id).catch(err => console.error('Sync rec servicio:', err));
    }
    res.json({ data: emergenciaActualizada });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar: ' + err.message });
  }
};

/**
 * Soft-delete de una emergencia: estado = 0. Como cada emergencia crea y posee
 * un servicio vinculado (1:1), la baja arrastra ese servicio y TODA su cascada
 * (asignaciones, evidencias, cobro, facturas, folder contable,
 * eventos de calendario, recordatorios) vía el motor de reversión, limpia los
 * archivos en Wasabi y libera a los técnicos sin otros servicios activos.
 * No borra físicamente: queda auditado y recuperable.
 */
const eliminar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const previo = await prisma.tbl_emergencias.findUnique({
      where: { id },
      include: { servicio: { include: { asignaciones: { where: { estado: 1 } } } } }
    });
    if (!previo) return res.status(404).json({ error: 'Emergencia no encontrada' });

    const idServicio = previo.id_servicio;
    let wasabiKeys = [];
    let tecnicoIds = [];
    await prisma.$transaction(async (tx) => {
      const emergencia = await tx.tbl_emergencias.update({
        where: { id },
        data: { estado: 0, user_id_modification: req.user.id, date_time_modification: new Date() }
      });

      // Eventos de calendario y recordatorios ligados DIRECTAMENTE a la
      // emergencia (los que cuelgan del servicio los cubre la cascada).
      await tx.tbl_calendario_eventos.updateMany({
        where: { id_emergencia: id, estado: 1 },
        data: { estado: 0, estado_evento: ESTADO_EVENTO_CANCELADO, user_id_modification: req.user.id, date_time_modification: new Date() }
      });
      await tx.tbl_recordatorios.updateMany({
        where: { id_emergencia: id, estado: 1 },
        data: { estado: 0, user_id_modification: req.user.id, date_time_modification: new Date() }
      });

      // Adjuntos de contexto: cuelgan de la emergencia, no del servicio, así que
      // la cascada de servicio no los alcanza. Sin esto quedarían huérfanos en
      // el bucket.
      wasabiKeys = await bajaAdjuntosEnTx(tx, id, req.user.id);

      if (idServicio) {
        const r = await bajaServicioCascadaEnTx(tx, idServicio, req.user.id);
        wasabiKeys = [...wasabiKeys, ...r.wasabiKeys];
        tecnicoIds = r.tecnicoIds;
      }

      await registrarAuditoria({
        id_usuario: req.user.id, entidad: 'tbl_emergencias', id_entidad: id,
        accion: 'DELETE', valor_anterior: previo, valor_nuevo: emergencia, ip: req.ip
      });
    });

    await purgarObjetosWasabi(wasabiKeys);
    await liberarTecnicos(tecnicoIds, idServicio);

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar emergencia: ' + err.message });
  }
};

// ---------------------------------------------------------------------
// ADJUNTOS DE CONTEXTO (fotos / videos de la falla)
//
// Los carga quien reporta la emergencia para que el TÉCNICO asignado los revise
// antes de salir a campo. Por eso LEER está abierto a cualquier rol que alcance
// la emergencia —incluido el técnico, que es el destinatario— mientras que
// ADJUNTAR y ELIMINAR quedan en los roles de gestión.
// ---------------------------------------------------------------------

/**
 * Resuelve la emergencia aplicando la MISMA visibilidad que el listado. Devuelve
 * null si el usuario no la alcanza (técnico no asignado, edificio fuera de su
 * alcance, etc.), para responder 404 sin filtrar su existencia.
 */
async function emergenciaVisible(user, id) {
  const where = whereEmergenciasVisibles(user);
  return prisma.tbl_emergencias.findFirst({ where: { ...where, id }, select: { id: true } });
}

const { listarArchivos, agregarArchivos, eliminarArchivo } = adjuntos.handlers({ registroVisible: emergenciaVisible });

// Cambio manual de la urgencia desde el listado, en cualquier estado.
const cambiarUrgencia = cambiarUrgenciaHandler({
  modulo: 'emergencia', tabla: 'tbl_emergencias', whereVisibles: whereEmergenciasVisibles
});

/**
 * GET /emergencias/:id/historial — quién cambió qué y cuándo en la emergencia
 * (sus datos y sus fotos/videos de contexto). Lo ve todo el que ve la
 * emergencia; los registros de ejecución tienen su propio historial en el
 * detalle del servicio (GET /servicios/:id/historial).
 */
const historial = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!await emergenciaVisible(req.user, id)) return res.status(404).json({ error: 'Emergencia no encontrada' });
    res.json({ data: await historialDeEmergencia(id) });
  } catch (err) {
    console.error('[emergencias.historial]', err);
    res.status(500).json({ error: 'Error al obtener el historial' });
  }
};

module.exports = {
  listar, listarTecnicos, obtener, crear, actualizar, eliminar, cambiarUrgencia, historial,
  listarArchivos, agregarArchivos, eliminarArchivo
};
