/**
 * Historial de registros POR ASCENSOR — punto único de la verdad del módulo
 * «Historial» (pestaña «Por ascensor»): cuántos mantenimientos, correctivos,
 * emergencias, atenciones rápidas, proyectos, observaciones y alertas tiene cada
 * ascensor, con quién los registró y cuándo.
 *
 * DE DÓNDE SALE CADA REGISTRO
 *   Cada módulo cuenta lo que muestra su propia pantalla:
 *   - Emergencias       → tbl_emergencias.
 *   - Correctivos       → tbl_correctivos.
 *   - Atenciones rápidas→ tbl_atenciones_rapidas (solo las ligadas a un ascensor,
 *                         directo o por el servicio en que se convirtieron).
 *   - Servicios sin fila en esos módulos → por su clasificación
 *     (utils/clasificacionServicio.js): proyecto, o el módulo de su subtipo
 *     (mantenimiento, correctivo, emergencia, atención rápida). Así entran las
 *     visitas de los planes de mantenimiento y los proyectos.
 *   - Observaciones técnicas → tbl_servicios_observaciones; las que dispararon
 *     alerta cuentan además como «Alerta» (subconjunto de las observaciones).
 *
 *   Un servicio de emergencia/correctivo ya está representado por su fila del
 *   módulo y no se cuenta dos veces. Una atención rápida convertida en un
 *   servicio de OTRO módulo son dos registros (la llamada y el trabajo); si el
 *   servicio es de atención rápida, es el mismo registro.
 *
 * POR ASCENSOR
 *   Un servicio que cubre varios ascensores cuenta una vez en cada uno (la fila
 *   de emergencia/correctivo guarda solo el primero, por eso se suman los de la
 *   junction del servicio). Las observaciones son del servicio, así que figuran
 *   en todos sus ascensores.
 *
 * PERMISOS (los mismos de cada módulo)
 *   - Ascensores: los que el usuario puede ver (eliminados solo Super Admin,
 *     edificios dados de baja solo Super Admin, ámbito Servicios/Proyectos y
 *     alcance por tipo de edificio del Administrador).
 *   - Técnico: solo los servicios (y sus emergencias, correctivos y
 *     observaciones) en los que tiene asignación activa.
 *   - Contabilidad: sin observaciones ni alertas (no ve el detalle técnico; ver
 *     observacionesServicioController.listar).
 *   - Atención rápida como módulo: solo los roles que lo tienen en el menú
 *     (super_admin, admin, coordinador). Para el resto, los servicios de
 *     atención rápida que sí pueden ver entran por su clasificación.
 *   - Ámbito: sin Servicios no hay mantenimientos/correctivos/emergencias/
 *     atenciones; sin Proyectos no hay proyectos.
 */
const prisma = require('../config/prisma');
const { ymdLima } = require('./tiempo');
const { derivarEjecucion } = require('./ejecucionFechas');
const { mapaUsuariosPorId } = require('./resolverUsuarios');
const { whereAscensorVisible } = require('./eliminacionAscensor');
const { veTodoPorEdificio } = require('./visibilidadEdificio');
const { idTecnicoFiltro } = require('./visibilidadCalendario');
const { etiquetasDestinatarios } = require('./destinatariosAlerta');
const { TIPO_REGISTRO } = require('./clasificacionServicio');
const {
  puedeVerTipoRegistro,
  servicioAlcanceWhere,
  ascensorAlcanceWhere,
  ascensorEdificioAlcanceWhere,
  conAlcance
} = require('./alcanceUsuario');

// Catálogo de tipos, en el orden en que se muestran. `etiqueta` es la de las
// columnas y tarjetas; `singular`, la de la columna «Tipo» del detalle.
const TIPOS_HISTORIAL = [
  { codigo: 'mantenimiento',   etiqueta: 'Mantenimientos',     singular: 'Mantenimiento' },
  { codigo: 'correctivo',      etiqueta: 'Correctivos',        singular: 'Correctivo' },
  { codigo: 'emergencia',      etiqueta: 'Emergencias',        singular: 'Emergencia' },
  { codigo: 'atencion_rapida', etiqueta: 'Atenciones rápidas', singular: 'Atención rápida' },
  { codigo: 'proyecto',        etiqueta: 'Proyectos',          singular: 'Proyecto' },
  { codigo: 'servicio',        etiqueta: 'Otros servicios',    singular: 'Servicio' },
  { codigo: 'observacion',     etiqueta: 'Observaciones',      singular: 'Observación' },
  { codigo: 'alerta',          etiqueta: 'Alertas',            singular: 'Alerta' }
];
const ETIQUETA_SINGULAR = Object.fromEntries(TIPOS_HISTORIAL.map(t => [t.codigo, t.singular]));

const MODULOS_SERVICIO = ['mantenimiento', 'correctivo', 'emergencia', 'atencion_rapida'];
const ROLES_MODULO_ATENCION = ['super_admin', 'admin', 'coordinador'];
const ROLES_SIN_OBSERVACIONES = ['contabilidad'];
// Roles que entran al módulo Historial (el menú lo muestra a todos salvo los
// roles comerciales, que tienen su propio menú).
const ROLES_HISTORIAL = ['super_admin', 'admin', 'coordinador', 'tecnico', 'contabilidad'];

/** Tipos que el usuario puede ver en el historial, en orden de catálogo. */
function tiposVisibles(user) {
  const verServicios = puedeVerTipoRegistro(user, TIPO_REGISTRO.SERVICIO);
  const verProyectos = puedeVerTipoRegistro(user, TIPO_REGISTRO.PROYECTO);
  const verObservaciones = !ROLES_SIN_OBSERVACIONES.includes(user?.rol_codigo) && (verServicios || verProyectos);
  return TIPOS_HISTORIAL
    .filter(t => {
      if (t.codigo === 'proyecto') return verProyectos;
      if (t.codigo === 'observacion' || t.codigo === 'alerta') return verObservaciones;
      return verServicios;
    })
    .map(t => t.codigo);
}

/** `where` de tbl_ascensores con los ascensores que el usuario puede ver. */
function whereAscensoresVisibles(user) {
  const where = {};
  conAlcance(where, whereAscensorVisible(user));
  conAlcance(where, ascensorAlcanceWhere(user));
  conAlcance(where, ascensorEdificioAlcanceWhere(user));
  // Los registros de un edificio dado de baja solo los ve el Super Admin
  // (utils/visibilidadEdificio.js); a nivel de ascensor es su propio edificio.
  if (!veTodoPorEdificio(user)) conAlcance(where, { edificio: { is: { estado: 1 } } });
  return where;
}

const SELECT_ASCENSOR = {
  id: true, codigo: true, ubicacion: true, tipo: true, estado: true, estado_operativo: true,
  edificio: { select: { id: true, nombre: true, cliente: { select: { id: true, nombre: true } } } }
};

function formaAscensor(a) {
  return {
    id: a.id,
    codigo: a.codigo,
    ubicacion: a.ubicacion || null,
    tipo: a.tipo || null,
    inactivo: a.estado !== 1,
    estado_operativo: a.estado_operativo,
    edificio: a.edificio ? { id: a.edificio.id, nombre: a.edificio.nombre } : null,
    cliente: a.edificio?.cliente ? { id: a.edificio.cliente.id, nombre: a.edificio.cliente.nombre } : null
  };
}

/** Ascensores visibles, como Map id → forma de presentación. */
async function cargarAscensoresVisibles(user, idAscensor = null) {
  const where = whereAscensoresVisibles(user);
  if (idAscensor) conAlcance(where, { id: idAscensor });
  const filas = await prisma.tbl_ascensores.findMany({ where, select: SELECT_ASCENSOR });
  return new Map(filas.map(a => [a.id, formaAscensor(a)]));
}

// Datos del servicio que acompañan a cada registro. Sin precios: el historial es
// operativo y lo ven roles sin visibilidad financiera.
const SELECT_SERVICIO = {
  id: true, codigo: true, tipo_registro: true, titulo: true, estado_servicio: true,
  fecha_programada: true, numero_ot: true, id_mantenimiento_plan: true,
  user_id_registration: true, date_time_registration: true,
  tipo_servicio: { select: { nombre: true, modulo_asociado: true } },
  ascensores: { where: { estado: 1 }, select: { id_ascensor: true } },
  asignaciones: {
    where: { estado: 1 },
    orderBy: [{ responsable_principal: 'desc' }, { id: 'asc' }],
    select: { id_tecnico: true, tecnico: { select: { nombre: true } } }
  },
  historial_estados: { where: { estado: 1 }, orderBy: { fecha_cambio: 'asc' }, select: { estado_nuevo: true, fecha_cambio: true } },
  servicio_realizado: { select: { fecha_realizacion: true } }
};

function formaServicio(s) {
  if (!s) return null;
  return {
    id: s.id,
    codigo: s.codigo,
    tipo_registro: s.tipo_registro,
    subtipo: s.tipo_servicio?.nombre || null,
    estado_servicio: s.estado_servicio,
    numero_ot: s.numero_ot || null,
    id_mantenimiento_plan: s.id_mantenimiento_plan || null
  };
}

const tecnicosDe = (s) => (s?.asignaciones || []).map(a => a.tecnico?.nombre).filter(Boolean).join(', ') || null;

function ejecucionDe(s) {
  if (!s) return null;
  const ej = derivarEjecucion(s);
  return { inicio: ej.fecha_inicio_real, fin: ej.fecha_fin_real };
}

/** Clasificación de un servicio que no tiene fila en un módulo. */
function tipoDeServicio(s) {
  if (s.tipo_registro === TIPO_REGISTRO.PROYECTO) return 'proyecto';
  const modulo = s.tipo_servicio?.modulo_asociado;
  if (MODULOS_SERVICIO.includes(modulo)) return modulo;
  // Visita de un plan cuyo subtipo perdió el módulo: sigue siendo mantenimiento.
  if (s.id_mantenimiento_plan) return 'mantenimiento';
  return 'servicio';
}

/** Día (YYYY-MM-DD) del registro: los `@db.Date` se leen tal cual, el resto en Lima. */
function diaDe(fecha, esDia) {
  if (!fecha) return null;
  const d = new Date(fecha);
  return esDia ? d.toISOString().slice(0, 10) : ymdLima(d);
}

/**
 * Carga todos los registros por ascensor visibles para el usuario.
 *
 * @param {object} user
 * @param {object} filtros  { id_ascensor, tipo, desde, hasta, q } (crudos de la query)
 * @returns {Promise<{ ascensores: Map, registros: object[], tipos: string[] }>}
 */
async function cargarHistorialAscensores(user, filtros = {}) {
  const tipos = tiposVisibles(user);
  const idAscensor = Number(filtros.id_ascensor) || null;
  const ascensores = await cargarAscensoresVisibles(user, idAscensor);
  const ids = [...ascensores.keys()];
  if (ids.length === 0 || tipos.length === 0) return { ascensores, registros: [], tipos };

  const ver = (t) => tipos.includes(t);
  const idTec = idTecnicoFiltro(user);
  // Técnico: solo servicios en los que tiene asignación activa.
  const asignado = idTec ? { asignaciones: { some: { id_tecnico: idTec, estado: 1 } } } : null;
  const enAscensores = { ascensores: { some: { estado: 1, id_ascensor: { in: ids } } } };
  const servicioVisible = { estado: 1, ...enAscensores, ...servicioAlcanceWhere(user), ...(asignado || {}) };

  // Emergencias y correctivos: por su ascensor o por los del servicio vinculado.
  const whereModulo = {
    AND: [
      { estado: 1 },
      { OR: [{ id_ascensor: { in: ids } }, { servicio: { is: enAscensores } }] },
      ...(asignado ? [{ servicio: { is: asignado } }] : [])
    ]
  };
  const verAtenciones = ver('atencion_rapida') && ROLES_MODULO_ATENCION.includes(user.rol_codigo);

  const [emergencias, correctivos, atenciones, servicios, observaciones] = await Promise.all([
    ver('emergencia')
      ? prisma.tbl_emergencias.findMany({ where: whereModulo, include: { servicio: { select: SELECT_SERVICIO } } })
      : [],
    ver('correctivo')
      ? prisma.tbl_correctivos.findMany({ where: whereModulo, include: { servicio: { select: SELECT_SERVICIO } } })
      : [],
    verAtenciones
      ? prisma.tbl_atenciones_rapidas.findMany({
          where: { estado: 1, OR: [{ id_ascensor: { in: ids } }, { id_servicio_convertido: { not: null } }] },
          include: { responsable_usuario: { select: { nombres: true } } }
        })
      : [],
    prisma.tbl_servicios_proyectos.findMany({ where: servicioVisible, select: SELECT_SERVICIO }),
    ver('observacion')
      ? prisma.tbl_servicios_observaciones.findMany({
          where: { estado: 1, servicio: { is: servicioVisible } },
          include: {
            archivo: { select: { id: true, nombre_original: true, ruta_almacenamiento: true, mime_type: true } },
            servicio: { select: SELECT_SERVICIO }
          }
        })
      : []
  ]);

  // Servicios en que se convirtieron las atenciones: su junction da los
  // ascensores y su módulo decide si son el mismo registro.
  const serviciosPorId = new Map(servicios.map(s => [s.id, s]));
  const idsConvertidos = [...new Set(atenciones.map(a => a.id_servicio_convertido).filter(Boolean))]
    .filter(id => !serviciosPorId.has(id));
  if (idsConvertidos.length > 0) {
    const extra = await prisma.tbl_servicios_proyectos.findMany({
      where: { id: { in: idsConvertidos }, estado: 1 },
      select: SELECT_SERVICIO
    });
    extra.forEach(s => serviciosPorId.set(s.id, s));
  }

  // Servicios ya representados por la fila de su módulo.
  const representados = new Set([
    ...emergencias.map(e => e.id_servicio),
    ...correctivos.map(c => c.id_servicio),
    ...atenciones
      .filter(a => serviciosPorId.get(a.id_servicio_convertido)?.tipo_servicio?.modulo_asociado === 'atencion_rapida')
      .map(a => a.id_servicio_convertido)
  ].filter(Boolean));

  const usuarios = await mapaUsuariosPorId([
    ...emergencias.map(e => e.user_id_registration),
    ...correctivos.map(c => c.user_id_registration),
    ...atenciones.map(a => a.user_id_registration),
    ...servicios.map(s => s.user_id_registration),
    ...observaciones.flatMap(o => [o.registrada_por ?? o.user_id_registration, o.atendida_por])
  ]);
  const persona = (id) => {
    const u = id ? usuarios[id] : null;
    return u ? { id: u.id, nombres: u.nombres, rol: u.rol?.nombre || null } : null;
  };

  const registros = [];
  // Un registro por cada ascensor visible que toque.
  const emitir = (idsAsc, base) => {
    for (const idA of new Set(idsAsc)) {
      const asc = ascensores.get(idA);
      if (!asc) continue;
      registros.push({ ...base, clave: `${base.origen}-${base.id_origen}-${idA}`, ascensor: asc });
    }
  };
  const ascensoresDe = (s) => (s?.ascensores || []).map(sa => sa.id_ascensor);

  for (const e of emergencias) {
    emitir([e.id_ascensor, ...ascensoresDe(e.servicio)], {
      tipo: 'emergencia', origen: 'emergencia', id_origen: e.id,
      fecha: e.fecha_reporte, fecha_es_dia: false,
      fecha_registro: e.date_time_registration,
      registrado_por: persona(e.user_id_registration),
      titulo: e.motivo, detalle: e.observaciones || null,
      urgencia: e.nivel_urgencia, estado: e.estado_emergencia,
      servicio: formaServicio(e.servicio), tecnicos: tecnicosDe(e.servicio), ejecucion: ejecucionDe(e.servicio)
    });
  }
  for (const c of correctivos) {
    emitir([c.id_ascensor, ...ascensoresDe(c.servicio)], {
      tipo: 'correctivo', origen: 'correctivo', id_origen: c.id,
      fecha: c.fecha_reporte, fecha_es_dia: false,
      fecha_registro: c.date_time_registration,
      registrado_por: persona(c.user_id_registration),
      titulo: c.falla, detalle: c.observaciones || null,
      urgencia: c.nivel_urgencia, estado: c.estado_correctivo,
      servicio: formaServicio(c.servicio), tecnicos: tecnicosDe(c.servicio), ejecucion: ejecucionDe(c.servicio)
    });
  }
  for (const a of atenciones) {
    const conv = a.id_servicio_convertido ? serviciosPorId.get(a.id_servicio_convertido) : null;
    emitir([a.id_ascensor, ...ascensoresDe(conv)].filter(Boolean), {
      tipo: 'atencion_rapida', origen: 'atencion', id_origen: a.id,
      fecha: a.date_time_registration, fecha_es_dia: false,
      fecha_registro: a.date_time_registration,
      registrado_por: persona(a.user_id_registration),
      titulo: a.mensaje_rapido || a.tipo_solicitud || `Atención de ${a.nombre_contacto}`,
      detalle: [a.tipo_solicitud && a.mensaje_rapido ? a.tipo_solicitud : null,
        `Contacto: ${a.nombre_contacto}${a.telefono ? ` · ${a.telefono}` : ''}`,
        a.observaciones || null].filter(Boolean).join(' · '),
      responsable: a.responsable_usuario?.nombres || a.responsable || null,
      urgencia: a.nivel_urgencia, estado: a.estado_atencion,
      servicio: formaServicio(conv), tecnicos: tecnicosDe(conv), ejecucion: ejecucionDe(conv)
    });
  }
  for (const s of servicios) {
    if (representados.has(s.id)) continue;
    const tipo = tipoDeServicio(s);
    if (!ver(tipo)) continue;
    emitir(ascensoresDe(s), {
      tipo, origen: 'servicio', id_origen: s.id,
      fecha: s.fecha_programada || s.date_time_registration, fecha_es_dia: Boolean(s.fecha_programada),
      fecha_registro: s.date_time_registration,
      registrado_por: persona(s.user_id_registration),
      titulo: s.titulo || s.tipo_servicio?.nombre || s.codigo, detalle: null,
      urgencia: null, estado: s.estado_servicio,
      servicio: formaServicio(s), tecnicos: tecnicosDe(s), ejecucion: ejecucionDe(s)
    });
  }
  for (const o of observaciones) {
    const alerta = o.genera_alerta === 1;
    const destinatarios = alerta && o.destinatarios_alerta
      ? etiquetasDestinatarios(o.destinatarios_alerta.split(','))
      : [];
    emitir(ascensoresDe(o.servicio), {
      tipo: 'observacion', origen: 'observacion', id_origen: o.id,
      alerta,
      // Las alertas anteriores a poder elegir destinatario salían a todos.
      destinatarios_alerta: alerta ? (destinatarios.length ? destinatarios : ['Todos']) : [],
      fecha: o.date_time_registration, fecha_es_dia: false,
      fecha_registro: o.date_time_registration,
      registrado_por: persona(o.registrada_por ?? o.user_id_registration),
      titulo: o.texto, detalle: null,
      urgencia: null,
      estado: o.atendida === 1 ? 'Atendida' : 'Pendiente',
      atendida: o.atendida === 1
        ? { por: persona(o.atendida_por), fecha: o.fecha_atendida }
        : null,
      archivo: o.archivo || null,
      servicio: formaServicio(o.servicio), tecnicos: tecnicosDe(o.servicio), ejecucion: null
    });
  }

  return { ascensores, registros: filtrarRegistros(registros, filtros), tipos };
}

/** Texto en el que busca el filtro libre. */
function textoBusqueda(r) {
  return [
    r.ascensor?.codigo, r.ascensor?.ubicacion, r.ascensor?.edificio?.nombre, r.ascensor?.cliente?.nombre,
    ETIQUETA_SINGULAR[r.tipo], r.alerta ? 'alerta' : null,
    r.titulo, r.detalle, r.estado, r.urgencia, r.responsable,
    r.servicio?.codigo, r.servicio?.numero_ot, r.servicio?.subtipo,
    r.tecnicos, r.registrado_por?.nombres, r.atendida?.por?.nombres,
    ...(r.destinatarios_alerta || [])
  ].filter(Boolean).join(' ').toLowerCase();
}

/** Filtros de tipo, fechas (día del registro, inclusivo) y texto libre. */
function filtrarRegistros(registros, { tipo, desde, hasta, q } = {}) {
  const texto = String(q || '').trim().toLowerCase();
  return registros.filter(r => {
    if (tipo) {
      if (tipo === 'alerta') { if (!r.alerta) return false; }
      else if (r.tipo !== tipo) return false;
    }
    if (desde || hasta) {
      const dia = diaDe(r.fecha, r.fecha_es_dia);
      if (!dia) return false;
      if (desde && dia < String(desde).slice(0, 10)) return false;
      if (hasta && dia > String(hasta).slice(0, 10)) return false;
    }
    if (texto && !textoBusqueda(r).includes(texto)) return false;
    return true;
  });
}

/** Conteo por tipo (las alertas son además observaciones). */
function contarPorTipo(registros) {
  const conteos = Object.fromEntries(TIPOS_HISTORIAL.map(t => [t.codigo, 0]));
  for (const r of registros) {
    conteos[r.tipo] = (conteos[r.tipo] || 0) + 1;
    if (r.alerta) conteos.alerta += 1;
  }
  // Total de registros: las alertas no suman aparte (ya están en observaciones).
  conteos.total = registros.length;
  return conteos;
}

/**
 * Resumen por ascensor: una fila por ascensor con sus conteos, total y el
 * último registro (por la fecha en que se REGISTRÓ, no la programada: una
 * visita de plan se crea con meses de antelación y no es actividad reciente).
 * Con un ascensor elegido se devuelve aunque no tenga registros (para ver sus
 * ceros en vez de una tabla vacía).
 */
function resumirPorAscensor(ascensores, registros, { incluirSinRegistros = false } = {}) {
  const grupos = new Map();
  for (const r of registros) {
    if (!grupos.has(r.ascensor.id)) grupos.set(r.ascensor.id, []);
    grupos.get(r.ascensor.id).push(r);
  }
  if (incluirSinRegistros) {
    for (const id of ascensores.keys()) if (!grupos.has(id)) grupos.set(id, []);
  }
  return [...grupos.entries()].map(([id, lista]) => {
    let ultimo = null;
    for (const r of lista) {
      if (r.fecha_registro && (!ultimo || new Date(r.fecha_registro) > new Date(ultimo.fecha_registro))) ultimo = r;
    }
    return {
      ascensor: ascensores.get(id),
      conteos: contarPorTipo(lista),
      ultimo_registro: ultimo
        ? { fecha: ultimo.fecha_registro, tipo: ultimo.tipo, alerta: !!ultimo.alerta, registrado_por: ultimo.registrado_por?.nombres || null }
        : null
    };
  });
}

module.exports = {
  TIPOS_HISTORIAL,
  ETIQUETA_SINGULAR,
  ROLES_HISTORIAL,
  tiposVisibles,
  whereAscensoresVisibles,
  cargarAscensoresVisibles,
  cargarHistorialAscensores,
  filtrarRegistros,
  contarPorTipo,
  resumirPorAscensor
};
