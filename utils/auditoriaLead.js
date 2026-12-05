/**
 * AUDITORÍA DE LEADS: quién hizo qué en cada lead, cuándo y qué cambió.
 *
 * Todo movimiento de un lead queda trazado y se consulta con el botón
 * «Historial» del listado de Leads:
 *   - alta del lead (con los datos con los que nació),
 *   - edición de datos (campo por campo, antes → después),
 *   - cambio de estado (incluido el descarte con su motivo), venga de la tabla,
 *     de adjuntar la cotización en PDF o de crear una cotización en el sistema,
 *   - conversión en servicio (directa o al aprobar su cotización),
 *   - cotizaciones adjuntas (PDF versionado) y cotizaciones creadas en el sistema,
 *   - documentos agregados y eliminados.
 *
 * DÓNDE VIVE CADA EVENTO
 *   · Alta, edición, estado y conversión → filas de tbl_auditoria
 *     (entidad 'tbl_leads', id_entidad = id del lead). Se escriben dentro de la
 *     misma transacción que el cambio: si la auditoría falla, el cambio tampoco
 *     se guarda.
 *   · Cotizaciones (PDF y del sistema) y documentos → sus propias tablas, que ya
 *     guardan quién y cuándo (y la baja de un documento, quién la hizo). El
 *     historial los lee de ahí, así también aparecen los anteriores a esta
 *     auditoría.
 *   · Leads anteriores a la auditoría completa: el alta se reconstruye con el
 *     usuario y la fecha de registro del lead, y la conversión con el servicio
 *     que la originó.
 *
 * Una sola fuente: el controlador de leads y el de cotizaciones registran por
 * aquí, y el historial se arma aquí.
 */
const prisma = require('../config/prisma');
const { mapaUsuariosPorId } = require('./resolverUsuarios');

const ENTIDAD_LEAD = 'tbl_leads';

const ACCION_LEAD = {
  CREACION: 'CREACION',
  // Nombre histórico: las ediciones ya se auditaban con esta acción.
  EDICION: 'EDICION_DATOS',
  ESTADO: 'CAMBIO_ESTADO',
  CONVERSION: 'CONVERSION'
};

// Texto de contexto del evento ("al adjuntar la cotización v2"). Viaja dentro
// de valor_nuevo con una clave reservada para no añadir columnas a
// tbl_auditoria; el historial la separa de los campos.
const CLAVE_DETALLE = '_detalle';
// Rol que tenía el usuario al hacer el cambio (el de hoy puede ser otro).
const CLAVE_ROL = '_rol';

// Tope de filas de auditoría por lead: de sobra para un lead, evita respuestas
// gigantes si algo se editara en bucle.
const MAX_EVENTOS = 500;

// Documentos subidos o eliminados por la misma persona con menos de esta
// separación se muestran como un solo evento (una carga masiva = un evento).
const VENTANA_LOTE_MS = 10 * 1000;

// Relaciones necesarias para describir un lead (las FKs se traducen a nombres).
const INCLUDE_AUDITORIA_LEAD = {
  cliente: { select: { nombre: true } },
  tipo_servicio: { select: { nombre: true } },
  ubigeo: true,
  tipo_ascensor: { select: { nombre: true } },
  vendedor: { select: { nombres: true } }
};

// Datos del lead que se auditan: columna + etiqueta y valor legible.
const CAMPOS_LEAD = [
  { campo: 'nombre_contacto', etiqueta: 'Nombre del contacto', valor: l => l.nombre_contacto },
  { campo: 'telefono', etiqueta: 'Teléfono', valor: l => l.telefono },
  { campo: 'correo', etiqueta: 'Correo', valor: l => l.correo },
  { campo: 'canal', etiqueta: 'Canal', valor: l => l.canal },
  { campo: 'codigo_ubigeo', etiqueta: 'Ubicación', valor: l => l.ubigeo ? `${l.ubigeo.distrito}, ${l.ubigeo.provincia}, ${l.ubigeo.departamento}` : null },
  { campo: 'id_tipo_ascensor', etiqueta: 'Tipo de ascensor', valor: l => l.tipo_ascensor?.nombre ?? null },
  { campo: 'razon_social', etiqueta: 'Razón social', valor: l => l.razon_social },
  { campo: 'tipo_documento', etiqueta: 'Tipo de documento', valor: l => l.tipo_documento },
  { campo: 'ruc', etiqueta: 'RUC / DNI', valor: l => l.ruc },
  { campo: 'buen_pagador', etiqueta: 'Referencia de pago', valor: l => l.buen_pagador },
  { campo: 'nombre_proyecto', etiqueta: 'Nombre del proyecto', valor: l => l.nombre_proyecto },
  { campo: 'id_tipo_servicio_solicitado', etiqueta: 'Tipo de servicio solicitado', valor: l => l.tipo_servicio?.nombre ?? null },
  { campo: 'cliente_existente', etiqueta: '¿Cliente existente?', valor: l => (l.cliente_existente ? 'Sí' : 'No') },
  { campo: 'id_cliente', etiqueta: 'Cliente asociado', valor: l => l.cliente?.nombre ?? null },
  { campo: 'id_vendedor', etiqueta: 'Vendedora asignada', valor: l => l.vendedor?.nombres ?? null },
  { campo: 'observaciones', etiqueta: 'Observaciones', valor: l => l.observaciones }
];

const ETIQUETA_ESTADO = 'Estado';
const ETIQUETA_MOTIVO = 'Motivo de descarte';

const vacio = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** Datos con los que queda un lead ({ etiqueta: valor }), sin los vacíos. */
function fotoLead(lead) {
  const foto = {};
  for (const c of CAMPOS_LEAD) {
    const v = c.valor(lead);
    if (!vacio(v)) foto[c.etiqueta] = v;
  }
  if (lead.estado_lead) foto[ETIQUETA_ESTADO] = lead.estado_lead;
  return foto;
}

/** Diferencias de datos entre dos versiones del lead (ambas con INCLUDE_AUDITORIA_LEAD). */
function diferenciasLead(previo, nuevo) {
  const anterior = {};
  const actual = {};
  for (const c of CAMPOS_LEAD) {
    const a = c.valor(previo) ?? null;
    const b = c.valor(nuevo) ?? null;
    if (a !== b) { anterior[c.etiqueta] = a; actual[c.etiqueta] = b; }
  }
  return { anterior, nuevo: actual };
}

/**
 * Registra un evento del lead en tbl_auditoria. `db` es el cliente de la
 * transacción del cambio (o prisma), para que cambio y auditoría vayan juntos.
 */
async function registrarEventoLead(db, { idLead, idUsuario, rolCodigo = null, accion, anterior = null, nuevo = null, detalle = null, ip = null }) {
  const valorNuevo = { ...(nuevo || {}) };
  if (detalle) valorNuevo[CLAVE_DETALLE] = detalle;
  if (rolCodigo) valorNuevo[CLAVE_ROL] = rolCodigo;
  await db.tbl_auditoria.create({
    data: {
      id_usuario: idUsuario || null,
      entidad: ENTIDAD_LEAD,
      id_entidad: idLead,
      accion,
      valor_anterior: anterior && Object.keys(anterior).length > 0 ? anterior : undefined,
      valor_nuevo: Object.keys(valorNuevo).length > 0 ? valorNuevo : undefined,
      ip: ip || null
    }
  });
}

/**
 * Registra un cambio de estado (y del motivo de descarte) si realmente cambió.
 * `previo` y `nuevo` son { estado_lead, motivo_descarte }; en `nuevo` un
 * motivo_descarte `undefined` significa "no se tocó".
 */
async function registrarCambioEstadoLead(db, { idLead, idUsuario, rolCodigo = null, previo, nuevo, detalle = null, ip = null }) {
  const anterior = {};
  const actual = {};
  if ((previo?.estado_lead ?? null) !== (nuevo.estado_lead ?? null)) {
    anterior[ETIQUETA_ESTADO] = previo?.estado_lead ?? null;
    actual[ETIQUETA_ESTADO] = nuevo.estado_lead ?? null;
  }
  if (nuevo.motivo_descarte !== undefined
      && (previo?.motivo_descarte ?? null) !== (nuevo.motivo_descarte ?? null)) {
    anterior[ETIQUETA_MOTIVO] = previo?.motivo_descarte ?? null;
    actual[ETIQUETA_MOTIVO] = nuevo.motivo_descarte ?? null;
  }
  if (Object.keys(actual).length === 0) return false;
  await registrarEventoLead(db, { idLead, idUsuario, rolCodigo, accion: ACCION_LEAD.ESTADO, anterior, nuevo: actual, detalle, ip });
  return true;
}

/**
 * Registra la conversión del lead en un servicio (pasa a «Ingresado»).
 * `previo` = { estado_lead, motivo_descarte } antes de convertir.
 */
async function registrarConversionLead(db, { idLead, idUsuario, rolCodigo = null, previo, servicio, cliente = null, detalle = null, ip = null }) {
  const anterior = { [ETIQUETA_ESTADO]: previo?.estado_lead ?? null };
  const nuevo = { [ETIQUETA_ESTADO]: 'Ingresado', Servicio: servicio?.codigo ?? null };
  if (cliente) nuevo.Cliente = cliente;
  if (!vacio(previo?.motivo_descarte)) {
    anterior[ETIQUETA_MOTIVO] = previo.motivo_descarte;
    nuevo[ETIQUETA_MOTIVO] = null;
  }
  await registrarEventoLead(db, { idLead, idUsuario, rolCodigo, accion: ACCION_LEAD.CONVERSION, anterior, nuevo, detalle, ip });
}

// ---------------------------------------------------------------------------
// Historial legible
// ---------------------------------------------------------------------------

const TITULOS = {
  [ACCION_LEAD.CREACION]: 'Registró el lead',
  [ACCION_LEAD.EDICION]: 'Editó los datos del lead',
  [ACCION_LEAD.ESTADO]: 'Cambió el estado',
  [ACCION_LEAD.CONVERSION]: 'Convirtió el lead en servicio'
};

const tiempo = f => (f ? new Date(f).getTime() : 0);

/** Agrupa movimientos de documentos de la misma persona hechos casi a la vez. */
function agruparPorLote(movs) {
  const ordenados = [...movs].sort((a, b) => tiempo(a.fecha) - tiempo(b.fecha));
  const lotes = [];
  for (const m of ordenados) {
    const ultimo = lotes[lotes.length - 1];
    const previo = ultimo?.items[ultimo.items.length - 1];
    if (ultimo && ultimo.id_usuario === m.id_usuario
        && tiempo(m.fecha) - tiempo(previo.fecha) <= VENTANA_LOTE_MS) {
      ultimo.items.push(m);
    } else {
      lotes.push({ id_usuario: m.id_usuario, items: [m] });
    }
  }
  return lotes;
}

function eventosDeDocumentos(documentos) {
  const nombre = d => d.archivo?.nombre_original || `Documento #${d.id}`;
  const altas = documentos.map(d => ({ fecha: d.date_time_registration, id_usuario: d.user_id_registration, nombre: nombre(d), id: d.id }));
  const bajas = documentos
    .filter(d => d.estado === 0 && d.date_time_modification)
    .map(d => ({ fecha: d.date_time_modification, id_usuario: d.user_id_modification, nombre: nombre(d), id: d.id }));

  const aEvento = (tipo) => (lote) => {
    const n = lote.items.length;
    const lista = lote.items.map(i => i.nombre).join(', ');
    const agrego = tipo === 'alta';
    return {
      clave: `doc-${tipo}-${lote.items[0].id}`,
      fecha: lote.items[0].fecha,
      id_usuario: lote.id_usuario,
      accion: agrego ? 'DOCUMENTO_AGREGADO' : 'DOCUMENTO_ELIMINADO',
      titulo: agrego
        ? (n === 1 ? 'Agregó un documento' : `Agregó ${n} documentos`)
        : (n === 1 ? 'Eliminó un documento' : `Eliminó ${n} documentos`),
      anterior: agrego ? {} : { [n === 1 ? 'Documento' : 'Documentos']: lista },
      nuevo: agrego ? { [n === 1 ? 'Documento' : 'Documentos']: lista } : {}
    };
  };
  return [
    ...agruparPorLote(altas).map(aEvento('alta')),
    ...agruparPorLote(bajas).map(aEvento('baja'))
  ];
}

/**
 * Historial completo del lead, del más reciente al más antiguo. Cada evento:
 * { id, fecha, usuario, rol, accion, titulo, detalle, anterior, nuevo }.
 * `lead` es la fila de tbl_leads (la visibilidad la comprueba el llamador).
 */
async function historialLead(lead) {
  const id = lead.id;
  const [filas, cotizacionesPdf, documentos, cotizacionesSistema, servicioConvertido] = await Promise.all([
    prisma.tbl_auditoria.findMany({
      where: { entidad: ENTIDAD_LEAD, id_entidad: id, estado: 1 },
      orderBy: { fecha_evento: 'desc' },
      take: MAX_EVENTOS
    }),
    prisma.tbl_leads_cotizaciones.findMany({
      where: { id_lead: id },
      include: { archivo: { select: { nombre_original: true } } }
    }),
    prisma.tbl_leads_archivos.findMany({
      where: { id_lead: id },
      include: { archivo: { select: { nombre_original: true } } }
    }),
    prisma.tbl_cotizaciones.findMany({
      where: { id_lead: id },
      select: { id: true, codigo: true, estado: true, user_id_registration: true, date_time_registration: true }
    }),
    lead.id_servicio_convertido
      ? prisma.tbl_servicios_proyectos.findUnique({
          where: { id: lead.id_servicio_convertido },
          select: { codigo: true, user_id_registration: true, date_time_registration: true }
        })
      : null
  ]);

  const eventos = filas.map(f => {
    const { [CLAVE_DETALLE]: detalle, [CLAVE_ROL]: rolCodigo, ...nuevo } = (f.valor_nuevo && typeof f.valor_nuevo === 'object') ? f.valor_nuevo : {};
    return {
      clave: `aud-${f.id}`,
      fecha: f.fecha_evento,
      id_usuario: f.id_usuario,
      rol_codigo: rolCodigo || null,
      accion: f.accion,
      titulo: TITULOS[f.accion] || f.accion,
      detalle: detalle || null,
      anterior: (f.valor_anterior && typeof f.valor_anterior === 'object') ? f.valor_anterior : {},
      nuevo
    };
  });

  // Leads anteriores a la auditoría completa: alta reconstruida con el registro.
  if (!filas.some(f => f.accion === ACCION_LEAD.CREACION)) {
    eventos.push({
      clave: 'alta',
      fecha: lead.date_time_registration,
      id_usuario: lead.user_id_registration,
      rol_codigo: lead.rol_codigo_registrador || null,
      accion: ACCION_LEAD.CREACION,
      titulo: TITULOS[ACCION_LEAD.CREACION],
      detalle: 'Lead registrado antes de la auditoría completa: sus datos iniciales no quedaron guardados.',
      anterior: {},
      nuevo: {}
    });
  }

  // Conversión anterior a la auditoría: la reconstruye el servicio que la originó.
  if (servicioConvertido && !filas.some(f => f.accion === ACCION_LEAD.CONVERSION)) {
    eventos.push({
      clave: 'conversion',
      fecha: servicioConvertido.date_time_registration,
      id_usuario: servicioConvertido.user_id_registration,
      accion: ACCION_LEAD.CONVERSION,
      titulo: TITULOS[ACCION_LEAD.CONVERSION],
      detalle: null,
      anterior: {},
      nuevo: { [ETIQUETA_ESTADO]: 'Ingresado', Servicio: servicioConvertido.codigo }
    });
  }

  for (const c of cotizacionesPdf) {
    eventos.push({
      clave: `cot-pdf-${c.id}`,
      fecha: c.date_time_registration,
      id_usuario: c.user_id_registration,
      accion: 'COTIZACION_ADJUNTA',
      titulo: `Adjuntó la cotización en PDF (versión ${c.version})`,
      detalle: null,
      anterior: {},
      nuevo: { Archivo: c.archivo?.nombre_original || null }
    });
  }

  for (const c of cotizacionesSistema) {
    eventos.push({
      clave: `cot-${c.id}`,
      fecha: c.date_time_registration,
      id_usuario: c.user_id_registration,
      accion: 'COTIZACION_CREADA',
      titulo: `Creó la cotización ${c.codigo}`,
      detalle: c.estado === 0 ? 'La cotización fue eliminada después.' : null,
      anterior: {},
      nuevo: {}
    });
  }

  eventos.push(...eventosDeDocumentos(documentos));

  // Rol: el que tenía al hacer el cambio si quedó guardado; si no, el actual.
  const codigosRol = [...new Set(eventos.map(e => e.rol_codigo).filter(Boolean))];
  const [usuarios, roles] = await Promise.all([
    mapaUsuariosPorId(eventos.map(e => e.id_usuario)),
    codigosRol.length === 0 ? [] : prisma.tbl_roles.findMany({
      where: { codigo: { in: codigosRol } }, select: { codigo: true, nombre: true }
    })
  ]);
  const nombreRol = new Map(roles.map(r => [r.codigo, r.nombre]));
  return eventos
    .sort((a, b) => tiempo(b.fecha) - tiempo(a.fecha))
    .slice(0, MAX_EVENTOS)
    .map(e => {
      const u = e.id_usuario ? usuarios[e.id_usuario] : null;
      return {
        id: e.clave,
        fecha: e.fecha,
        usuario: u ? u.nombres?.trim() : (e.id_usuario ? `Usuario ${e.id_usuario}` : null),
        rol: e.rol_codigo ? (nombreRol.get(e.rol_codigo) || e.rol_codigo) : (u?.rol?.nombre || null),
        accion: e.accion,
        titulo: e.titulo,
        detalle: e.detalle,
        anterior: e.anterior,
        nuevo: e.nuevo
      };
    });
}

module.exports = {
  ENTIDAD_LEAD,
  ACCION_LEAD,
  INCLUDE_AUDITORIA_LEAD,
  CAMPOS_LEAD,
  fotoLead,
  diferenciasLead,
  registrarEventoLead,
  registrarCambioEstadoLead,
  registrarConversionLead,
  historialLead
};
