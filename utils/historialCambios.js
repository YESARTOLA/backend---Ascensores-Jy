/**
 * HISTORIAL DE CAMBIOS de un registro, legible por una persona.
 *
 * Cada edición queda en tbl_auditoria con el valor anterior y el nuevo (JSON).
 * Este módulo convierte esas filas en lo que muestra el botón «Historial» de
 * cada sección: quién, cuándo, qué hizo y, campo por campo, el valor de antes y
 * el de después ("Motivo: «Ascensor parado» → «Ascensor detenido en piso 3»").
 *
 * Una sola fuente para todos los historiales: la configuración de cada entidad
 * (ENTIDADES) dice qué campos se muestran, con qué nombre y cómo se formatean.
 * Los campos técnicos (fechas de modificación, ids internos, relaciones
 * anidadas) se ignoran. Se comparan solo los campos presentes en ambos lados,
 * así que las filas antiguas —que guardaban la fila completa— y las nuevas
 * —que guardan una «foto» limpia del registro— conviven sin diferencias falsas.
 *
 * La visibilidad NO se decide aquí: cada endpoint comprueba antes que el
 * usuario alcance el registro (mismas reglas que su detalle).
 */
const prisma = require('../config/prisma');
const { mapaUsuariosPorId } = require('./resolverUsuarios');
const { ymdDeFecha } = require('./tiempo');
const { URGENCIAS, ETIQUETAS_ANTERIORES } = require('./urgenciaAtencion');

// Tope de eventos por historial: de sobra para un registro; evita respuestas
// gigantes si algo se editara en bucle.
const MAX_EVENTOS = 500;

const MOMENTOS = { Antes: 'Antes', Despues: 'Después', Coordinacion: 'Coordinación' };
const RESPUESTAS = { si: 'Sí', no: 'No', na: 'N/A' };
// «Estado interno» (informativo) de la emergencia: código → etiqueta. Incluye
// los valores que ya no se ofrecen (En seguimiento, alta / media / baja) para
// que los cambios antiguos de la auditoría se sigan leyendo.
const URGENCIAS_EMERGENCIA = {
  ...ETIQUETAS_ANTERIORES,
  ...Object.fromEntries((URGENCIAS.emergencia || []).map(u => [u.codigo, u.etiqueta]))
};

const ACCION_TEXTO_DEFECTO = {
  CREATE: 'Registró',
  UPDATE: 'Editó',
  DELETE: 'Eliminó',
  ATENDER: 'Marcó como atendida'
};

// ---------------------------------------------------------------------------
// Formatos
// ---------------------------------------------------------------------------

function ymdDe(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const f = v instanceof Date ? v : new Date(v);
  return isNaN(f.getTime()) ? null : ymdDeFecha(f);
}

function fechaTexto(v) {
  const ymd = ymdDe(v);
  if (!ymd) return null;
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

/** «YYYY-MM-DD HH:mm» (hora de Lima, ya resuelta en la foto) → «DD/MM/YYYY HH:mm». */
function fechaHoraTexto(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/.exec(String(v));
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}` : String(v);
}

/** Valor «vacío» homogéneo: null, '' y listas vacías cuentan igual. */
function vacio(v) {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
    || (Array.isArray(v) && v.length === 0);
}

/**
 * Clave de comparación de un campo: dos valores con la misma clave no son un
 * cambio (p. ej. '  hola ' y 'hola', o una fecha guardada como ISO y como YMD).
 */
function claveComparacion(def, v) {
  if (vacio(v)) return null;
  if (def.formato === 'fecha') return ymdDe(v);
  if (def.formato === 'listaFechas') return (Array.isArray(v) ? v : [v]).map(ymdDe).join('|');
  if (def.formato === 'bool') return v === true || v === 1 || v === '1' ? '1' : '0';
  if (Array.isArray(v)) return v.map(x => String(x)).join('|');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v).trim();
}

/** Texto para mostrar. `refs` resuelve ids de clientes, ascensores y archivos. */
function textoDe(def, v, obj, refs) {
  // Texto ya resuelto en la propia foto del registro (p. ej. nombre del cliente).
  if (def.texto && !vacio(obj?.[def.texto])) return String(obj[def.texto]);
  if (vacio(v)) return null;
  if (def.ref) {
    const r = refs[def.ref]?.get(Number(v));
    return r?.texto || `#${v}`;
  }
  if (def.formato === 'fecha') return fechaTexto(v);
  if (def.formato === 'fechaHora') return fechaHoraTexto(v);
  if (def.formato === 'listaFechas') return (Array.isArray(v) ? v : [v]).map(fechaTexto).filter(Boolean).join(', ');
  if (def.formato === 'bool') return claveComparacion(def, v) === '1' ? 'Sí' : 'No';
  if (def.mapa) return def.mapa[v] ?? String(v);
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

function archivoDe(def, v, refs) {
  if (def.ref !== 'archivo' || vacio(v)) return null;
  return refs.archivo?.get(Number(v))?.archivo || null;
}

// ---------------------------------------------------------------------------
// Configuración por entidad
//   campos[].clave    : propiedad comparada (para referencias, el id).
//   campos[].texto    : propiedad con el texto ya resuelto (opcional).
//   campos[].ref      : 'cliente' | 'ascensor' | 'archivo' → se resuelve el id.
//   campos[].formato  : 'fecha' | 'fechaHora' («YYYY-MM-DD HH:mm») | 'listaFechas' | 'bool'.
//   campos[].mapa     : catálogo valor → texto.
//   campos[].soloEn   : acciones en las que se muestra el campo.
//   accion(e)         : texto de la acción (si no, ACCION_TEXTO_DEFECTO).
//   registro(e, refs) : de qué registro concreto se trata (foto, guía…).
// ---------------------------------------------------------------------------

const valorDe = (e) => e.valor_nuevo || e.valor_anterior || {};

const ENTIDADES = {
  tbl_emergencias: {
    accion: e => ({ CREATE: 'Registró la emergencia', UPDATE: 'Editó la emergencia', DELETE: 'Eliminó la emergencia' })[e.accion],
    // Las ediciones anteriores al 30/11/2026 guardaban la fila de la tabla, sin
    // las fechas del servicio: si no muestran cambios, no es que no los hubiera.
    // (El cambio de urgencia solo, en cambio, sí está completo.)
    detalleIncompleto: e => e.accion === 'UPDATE'
      && !tiene(e.valor_nuevo, 'dias_programados')
      && !(e.valor_nuevo && Object.keys(e.valor_nuevo).length === 1 && tiene(e.valor_nuevo, 'nivel_urgencia')),
    campos: [
      { clave: 'id_cliente', texto: 'cliente', etiqueta: 'Cliente', ref: 'cliente' },
      { clave: 'id_ascensor', texto: 'ascensor', etiqueta: 'Ascensor', ref: 'ascensor' },
      { clave: 'motivo', etiqueta: 'Motivo' },
      { clave: 'nivel_urgencia', etiqueta: 'Estado interno', mapa: URGENCIAS_EMERGENCIA },
      { clave: 'fecha_reporte', etiqueta: 'Fecha y hora reportada', formato: 'fechaHora' },
      { clave: 'dias_programados', etiqueta: 'Días programados', formato: 'listaFechas' },
      { clave: 'hora_programada', etiqueta: 'Hora programada' },
      { clave: 'fecha_estimada_entrega', etiqueta: 'Fecha estimada de término', formato: 'fecha' },
      { clave: 'observaciones', etiqueta: 'Observaciones' },
      { clave: 'adjuntos', etiqueta: 'Fotos y videos', soloEn: ['CREATE'] }
    ]
  },

  tbl_emergencias_archivos: {
    accion: e => ({ CREATE: 'Agregó fotos o videos', DELETE: 'Quitó una foto o video' })[e.accion],
    campos: [
      { clave: 'archivos', etiqueta: 'Archivos', soloEn: ['CREATE'] },
      { clave: 'adjuntos', etiqueta: 'Cantidad', soloEn: ['CREATE'] },
      { clave: 'id_archivo', etiqueta: 'Archivo', ref: 'archivo', soloEn: ['DELETE'] }
    ]
  },

  tbl_servicios_evidencias: {
    accion: e => ({ CREATE: 'Subió una evidencia', UPDATE: 'Editó una evidencia', DELETE: 'Eliminó una evidencia' })[e.accion],
    registro: (e, refs) => {
      const v = valorDe(e);
      const nombre = refs.archivo?.get(Number(v.id_archivo))?.texto;
      const seccion = v.id_respuesta ? 'Checklist' : (MOMENTOS[v.momento] || 'Después');
      return [nombre ? `«${nombre}»` : `Evidencia #${e.id_entidad}`, seccion].join(' · ');
    },
    campos: [
      { clave: 'momento', etiqueta: 'Sección', mapa: MOMENTOS },
      { clave: 'descripcion', etiqueta: 'Comentario' },
      { clave: 'id_archivo', etiqueta: 'Archivo', ref: 'archivo' }
    ]
  },

  tbl_servicios_guias: {
    accion: e => ({ CREATE: 'Registró una guía de salida', UPDATE: 'Editó una guía de salida', DELETE: 'Eliminó una guía de salida' })[e.accion],
    registro: e => `Guía ${valorDe(e).codigo_guia || 's/n'}`,
    campos: [
      { clave: 'codigo_guia', etiqueta: 'N.º de guía' },
      { clave: 'estado_guia', etiqueta: 'Estado' },
      { clave: 'id_archivo', etiqueta: 'Archivo', ref: 'archivo' },
      { clave: 'observaciones_tecnicas', etiqueta: 'Observaciones' }
    ]
  },

  // La OT vive en el propio servicio: solo cuentan las filas de auditoría que
  // guardan exactamente { numero_ot, id_archivo_ot } (ver esEntradaOt).
  tbl_servicios_proyectos: {
    accion: (e) => {
      const antes = e.valor_anterior?.numero_ot;
      const despues = e.valor_nuevo?.numero_ot;
      if (vacio(despues)) return 'Quitó la orden de trabajo';
      if (vacio(antes)) return 'Registró la orden de trabajo';
      return 'Reemplazó la orden de trabajo';
    },
    campos: [
      { clave: 'numero_ot', etiqueta: 'N.º de OT' },
      { clave: 'id_archivo_ot', etiqueta: 'Documento de la OT', ref: 'archivo' }
    ]
  },

  tbl_servicios_observaciones: {
    accion: e => ({
      CREATE: 'Registró una observación técnica',
      UPDATE: 'Editó una observación técnica',
      DELETE: 'Eliminó una observación técnica',
      ATENDER: 'Marcó una observación como atendida'
    })[e.accion],
    registro: (e) => {
      const t = valorDe(e).texto;
      if (vacio(t)) return `Observación #${e.id_entidad}`;
      return t.length > 70 ? `«${t.slice(0, 70)}…»` : `«${t}»`;
    },
    campos: [
      { clave: 'texto', etiqueta: 'Texto' },
      { clave: 'id_archivo', etiqueta: 'Foto o archivo', ref: 'archivo' },
      { clave: 'destinatarios_alerta', etiqueta: 'Alerta a', soloEn: ['CREATE'] },
      { clave: 'atendida', etiqueta: 'Atendida', formato: 'bool', soloEn: ['ATENDER'] }
    ]
  },

  tbl_servicios_finalizacion_respuestas: {
    accion: e => (e.accion === 'CREATE' ? 'Respondió un ítem del checklist' : 'Cambió un ítem del checklist'),
    registro: e => valorDe(e).item || `Ítem #${valorDe(e).id_item ?? ''}`,
    campos: [
      { clave: 'respuesta', etiqueta: 'Respuesta', mapa: RESPUESTAS },
      { clave: 'nota', etiqueta: 'Nota' }
    ]
  },

  tbl_servicios_finalizacion_checklist: {
    accion: () => 'Generó el informe de finalización (PDF)',
    campos: []
  },

  tbl_servicios_realizados: {
    accion: () => 'Corrigió el informe del técnico',
    registro: () => 'Informe de cierre',
    campos: [
      { clave: 'observaciones_tecnicas', etiqueta: 'Observaciones técnicas' },
      { clave: 'descargo_tecnico', etiqueta: 'Descargo' }
    ]
  }
};

// ---------------------------------------------------------------------------
// Construcción
// ---------------------------------------------------------------------------

const tiene = (obj, k) => !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k);

function cambiosDe(e, cfg, refs) {
  const ant = e.valor_anterior && typeof e.valor_anterior === 'object' ? e.valor_anterior : null;
  const nue = e.valor_nuevo && typeof e.valor_nuevo === 'object' ? e.valor_nuevo : null;
  const out = [];
  for (const def of cfg.campos) {
    if (def.soloEn && !def.soloEn.includes(e.accion)) continue;
    const enAnt = tiene(ant, def.clave) || (def.texto && tiene(ant, def.texto));
    const enNue = tiene(nue, def.clave) || (def.texto && tiene(nue, def.texto));
    const vAnt = ant?.[def.clave];
    const vNue = nue?.[def.clave];
    let incluir;
    if (enAnt && enNue) {
      // Con id y texto (cliente, ascensor) compara el id si ambos lo traen.
      incluir = claveComparacion(def, vAnt) !== claveComparacion(def, vNue);
    } else if (enNue && !ant) {
      incluir = !vacio(vNue) || (def.texto && !vacio(nue[def.texto]));
    } else if (enAnt && !nue) {
      incluir = !vacio(vAnt) || (def.texto && !vacio(ant[def.texto]));
    } else {
      incluir = false;
    }
    if (!incluir) continue;
    out.push({
      campo: def.clave,
      etiqueta: def.etiqueta,
      antes: ant ? textoDe(def, vAnt, ant, refs) : null,
      despues: nue ? textoDe(def, vNue, nue, refs) : null,
      archivo_antes: ant ? archivoDe(def, vAnt, refs) : null,
      archivo_despues: nue ? archivoDe(def, vNue, refs) : null
    });
  }
  return out;
}

/** Ids referenciados (clientes, ascensores, archivos) en todas las entradas. */
function idsReferenciados(entradas) {
  const ids = { cliente: new Set(), ascensor: new Set(), archivo: new Set() };
  for (const e of entradas) {
    const cfg = ENTIDADES[e.entidad];
    if (!cfg) continue;
    for (const lado of [e.valor_anterior, e.valor_nuevo]) {
      if (!lado || typeof lado !== 'object') continue;
      for (const def of cfg.campos) {
        if (def.ref && !vacio(lado[def.clave])) ids[def.ref].add(Number(lado[def.clave]));
      }
      // El nombre del archivo identifica la evidencia aunque no haya cambiado.
      if (e.entidad === 'tbl_servicios_evidencias' && !vacio(lado.id_archivo)) ids.archivo.add(Number(lado.id_archivo));
    }
  }
  return ids;
}

async function resolverReferencias(entradas) {
  const ids = idsReferenciados(entradas);
  const lista = (s) => [...s].filter(n => Number.isInteger(n) && n > 0);
  const [clientes, ascensores, archivos] = await Promise.all([
    lista(ids.cliente).length
      ? prisma.tbl_clientes.findMany({ where: { id: { in: lista(ids.cliente) } }, select: { id: true, nombre: true } })
      : [],
    lista(ids.ascensor).length
      ? prisma.tbl_ascensores.findMany({
        where: { id: { in: lista(ids.ascensor) } },
        select: { id: true, codigo: true, edificio: { select: { nombre: true } } }
      })
      : [],
    lista(ids.archivo).length
      ? prisma.tbl_archivos.findMany({
        where: { id: { in: lista(ids.archivo) } },
        select: { id: true, nombre_original: true, ruta_almacenamiento: true, mime_type: true }
      })
      : []
  ]);
  return {
    cliente: new Map(clientes.map(c => [c.id, { texto: c.nombre }])),
    ascensor: new Map(ascensores.map(a => [a.id, { texto: textoAscensor(a) }])),
    archivo: new Map(archivos.map(a => [a.id, { texto: a.nombre_original || `Archivo #${a.id}`, archivo: a }]))
  };
}

function textoAscensor(a) {
  if (!a) return null;
  return [a.codigo, a.edificio?.nombre].filter(Boolean).join(' · ');
}

/**
 * Convierte filas de tbl_auditoria en eventos del historial, del más reciente
 * al más antiguo.
 */
async function construirHistorial(entradas) {
  const filas = entradas.filter(e => ENTIDADES[e.entidad]);
  const [refs, usuarios] = await Promise.all([
    resolverReferencias(filas),
    mapaUsuariosPorId(filas.map(e => e.id_usuario))
  ]);
  return filas.map(e => {
    const cfg = ENTIDADES[e.entidad];
    const u = e.id_usuario ? usuarios[e.id_usuario] : null;
    return {
      id: e.id,
      fecha: e.fecha_evento,
      accion: e.accion,
      accion_texto: cfg.accion?.(e) || ACCION_TEXTO_DEFECTO[e.accion] || e.accion,
      registro: cfg.registro ? cfg.registro(e, refs) : null,
      usuario: u ? { nombres: u.nombres, rol: u.rol?.nombre || null } : null,
      cambios: cambiosDe(e, cfg, refs),
      detalle_incompleto: !!cfg.detalleIncompleto?.(e)
    };
  });
}

async function leerAuditoria(where) {
  return prisma.tbl_auditoria.findMany({
    where: { estado: 1, ...where },
    orderBy: [{ fecha_evento: 'desc' }, { id: 'desc' }],
    take: MAX_EVENTOS
  });
}

// ---------------------------------------------------------------------------
// Historiales concretos
// ---------------------------------------------------------------------------

/** Filas de auditoría cuyo valor (anterior o nuevo) pertenece al servicio. */
const delServicio = (idServicio) => ({
  OR: [
    { valor_nuevo: { path: ['id_servicio'], equals: idServicio } },
    { valor_anterior: { path: ['id_servicio'], equals: idServicio } }
  ]
});

const esFotoChecklist = (e) => !vacio(e.valor_nuevo?.id_respuesta ?? e.valor_anterior?.id_respuesta);

// Sección del álbum en la que se ve una evidencia (sin momento → «Después»).
const seccionEvidencia = (v) => (v?.momento === 'Antes' || v?.momento === 'Coordinacion' ? v.momento : 'Despues');

function esEntradaOt(e) {
  const v = e.valor_nuevo || e.valor_anterior;
  if (!v || typeof v !== 'object') return false;
  const claves = Object.keys(v);
  return claves.includes('numero_ot') && claves.every(k => k === 'numero_ot' || k === 'id_archivo_ot');
}

/**
 * Secciones del detalle de un servicio con historial propio. Cada una dice qué
 * filas de auditoría le corresponden.
 */
const SECCIONES_SERVICIO = {
  guias: {
    where: id => ({ entidad: 'tbl_servicios_guias', ...delServicio(id) })
  },
  evidencias: {
    where: id => ({ entidad: 'tbl_servicios_evidencias', ...delServicio(id) }),
    // Una foto movida de «Antes» a «Después» aparece en el historial de ambas.
    filtro: (e, { momento }) => !esFotoChecklist(e) && (!momento
      || [e.valor_anterior, e.valor_nuevo].some(v => v && seccionEvidencia(v) === momento))
  },
  ot: {
    where: id => ({ entidad: 'tbl_servicios_proyectos', id_entidad: id }),
    filtro: e => esEntradaOt(e)
  },
  observaciones: {
    where: id => ({ entidad: 'tbl_servicios_observaciones', ...delServicio(id) })
  },
  checklist: {
    where: id => ({
      entidad: { in: ['tbl_servicios_finalizacion_respuestas', 'tbl_servicios_finalizacion_checklist', 'tbl_servicios_evidencias'] },
      ...delServicio(id)
    }),
    filtro: e => e.entidad !== 'tbl_servicios_evidencias' || esFotoChecklist(e)
  },
  informe: {
    where: id => ({ entidad: 'tbl_servicios_realizados', ...delServicio(id) })
  }
};

async function historialDeServicio(idServicio, seccion, opciones = {}) {
  const def = SECCIONES_SERVICIO[seccion];
  if (!def) return null;
  const filas = await leerAuditoria(def.where(idServicio));
  const momento = MOMENTOS[opciones.momento] ? opciones.momento : null;
  const visibles = def.filtro ? filas.filter(e => def.filtro(e, { momento })) : filas;
  return construirHistorial(visibles);
}

/** Historial de una emergencia: sus datos y sus fotos/videos de contexto. */
async function historialDeEmergencia(idEmergencia) {
  const filas = await leerAuditoria({
    OR: [
      { entidad: 'tbl_emergencias', id_entidad: idEmergencia },
      { entidad: 'tbl_emergencias_archivos', accion: 'CREATE', id_entidad: idEmergencia },
      { entidad: 'tbl_emergencias_archivos', valor_anterior: { path: ['id_emergencia'], equals: idEmergencia } }
    ]
  });
  return construirHistorial(filas);
}

module.exports = {
  SECCIONES_SERVICIO,
  construirHistorial,
  historialDeServicio,
  historialDeEmergencia
};
