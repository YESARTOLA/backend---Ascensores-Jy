/**
 * REGLA ÚNICA: ¿quién puede CERRAR (finalizar) un servicio, y qué constancia
 * queda cuando se cierra fuera de plazo?
 *
 *  - Técnico: el responsable documental (o el único técnico asignado). Necesita
 *    la OT cargada y está sujeto al plazo de cierre (utils/plazoCierre.js):
 *    vencido, solo cierra si el super administrador habilitó ESE servicio.
 *  - Coordinador: solo en los servicios CORRECTIVOS. Necesita la OT cargada,
 *    pero NO lo frena el plazo (pedido del 05/12/2026). No necesita estar
 *    asignado: cierra como Oficina Técnica.
 *  - Admin y super admin: cualquier servicio, sin OT ni plazo (destraban el caso).
 *
 * CONSTANCIA DE CIERRE FUERA DE PLAZO: todo cierre hecho con el plazo vencido,
 * lo haga quien lo haga, queda registrado
 *   · en el historial de estados del servicio (observación del paso a
 *     «Finalizado por técnico»), y
 *   · en tbl_auditoria (accion CIERRE_FUERA_PLAZO) con la fecha límite, los días
 *     de atraso, quién cerró y con qué rol; el detalle del servicio lo muestra
 *     como distintivo «Cerrado fuera de plazo».
 *
 * Tras el cierre el flujo es el de siempre: «En revisión administrativa» y de
 * ahí a revisión de Administración / Contabilidad.
 *
 * Espejo del frontend: pages/ServicioDetalle.jsx (`puedeFinalizar`, `requiereOt`).
 */
const prisma = require('../config/prisma');
const { mapaUsuariosPorId } = require('./resolverUsuarios');

// Roles que deben tener la OT cargada para cerrar.
const ROLES_CIERRE_CON_OT = ['tecnico', 'coordinador'];
// Roles a los que el plazo de cierre vencido les impide cerrar.
const ROLES_SUJETOS_PLAZO_CIERRE = ['tecnico'];

const ENTIDAD_SERVICIO = 'tbl_servicios_proyectos';
const ACCION_CIERRE_FUERA_PLAZO = 'CIERRE_FUERA_PLAZO';

/** ¿El servicio atiende un correctivo (activo)? Requiere `correctivo` cargado. */
function esServicioCorrectivo(servicio) {
  return !!servicio?.correctivo && servicio.correctivo.estado !== 0;
}

/** ¿Este usuario necesita la OT cargada para cerrar? */
function exigeOtAlCerrar(user) {
  return ROLES_CIERRE_CON_OT.includes(user?.rol_codigo);
}

/** ¿El plazo de cierre vencido le impide cerrar a este usuario? */
function sujetoAPlazoCierre(user) {
  return ROLES_SUJETOS_PLAZO_CIERRE.includes(user?.rol_codigo);
}

/**
 * Motivo por el que el ROL del usuario no puede cerrar este servicio, o null.
 * La comprobación del técnico (responsable documental) la hace el controlador,
 * que ya tiene cargadas las asignaciones.
 */
function motivoSinPermisoCierre(user, servicio) {
  if (user?.rol_codigo === 'coordinador' && !esServicioCorrectivo(servicio)) {
    return 'El coordinador solo puede finalizar servicios correctivos';
  }
  return null;
}

const fechaDMY = (ymd) => {
  if (!ymd) return '—';
  const [y, m, d] = String(ymd).slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

/**
 * Observación del historial de estados para un cierre fuera de plazo, o null
 * si el plazo no estaba vencido. `plazo` = utils/plazoCierre.estadoPlazoCierre.
 */
function observacionCierreFueraPlazo(plazo) {
  if (!plazo?.vencido) return null;
  const habilitado = plazo.habilitado ? ', con habilitación del super administrador' : '';
  return `Cerrado fuera de plazo: venció el ${fechaDMY(plazo.fecha_limite)} (${plazo.dias_vencido} día(s) de atraso${habilitado})`;
}

/**
 * Deja la constancia de un cierre fuera de plazo en tbl_auditoria. No hace nada
 * si el plazo no estaba vencido. No lanza: el cierre ya ocurrió y la constancia
 * también quedó en el historial de estados.
 */
async function registrarCierreFueraPlazo({ servicio, plazo, user, ip }) {
  if (!plazo?.vencido) return;
  try {
    await prisma.tbl_auditoria.create({
      data: {
        id_usuario: user?.id || null,
        entidad: ENTIDAD_SERVICIO,
        id_entidad: servicio.id,
        accion: ACCION_CIERRE_FUERA_PLAZO,
        valor_nuevo: {
          rol: user?.rol_codigo || null,
          fecha_limite: plazo.fecha_limite,
          plazo_dias: plazo.plazo_dias,
          dias_vencido: plazo.dias_vencido,
          habilitado: !!plazo.habilitado,
          habilitado_por: plazo.habilitado ? (servicio.cierre_habilitado_por || null) : null
        },
        ip: ip || null
      }
    });
  } catch (err) {
    console.error('[cierreServicio] no se pudo registrar el cierre fuera de plazo:', err.message);
  }
}

/**
 * Constancia del cierre fuera de plazo de un servicio, para el detalle:
 * { fecha, usuario, rol, fecha_limite, plazo_dias, dias_vencido, habilitado,
 *   habilitado_por } o null si se cerró dentro del plazo (o antes de existir
 * esta constancia).
 */
async function constanciaCierreFueraPlazo(idServicio) {
  const fila = await prisma.tbl_auditoria.findFirst({
    where: { entidad: ENTIDAD_SERVICIO, id_entidad: idServicio, accion: ACCION_CIERRE_FUERA_PLAZO, estado: 1 },
    orderBy: { fecha_evento: 'desc' }
  });
  if (!fila) return null;
  const v = (fila.valor_nuevo && typeof fila.valor_nuevo === 'object') ? fila.valor_nuevo : {};
  const [usuarios, rol] = await Promise.all([
    mapaUsuariosPorId([fila.id_usuario, v.habilitado_por]),
    v.rol ? prisma.tbl_roles.findFirst({ where: { codigo: v.rol }, select: { nombre: true } }) : null
  ]);
  const quien = usuarios[fila.id_usuario];
  return {
    fecha: fila.fecha_evento,
    usuario: quien?.nombres?.trim() || null,
    rol: rol?.nombre || v.rol || quien?.rol?.nombre || null,
    fecha_limite: v.fecha_limite || null,
    plazo_dias: v.plazo_dias ?? null,
    dias_vencido: v.dias_vencido ?? null,
    habilitado: !!v.habilitado,
    habilitado_por: v.habilitado_por ? (usuarios[v.habilitado_por]?.nombres?.trim() || null) : null
  };
}

module.exports = {
  ROLES_CIERRE_CON_OT,
  ROLES_SUJETOS_PLAZO_CIERRE,
  ACCION_CIERRE_FUERA_PLAZO,
  esServicioCorrectivo,
  exigeOtAlCerrar,
  sujetoAPlazoCierre,
  motivoSinPermisoCierre,
  observacionCierreFueraPlazo,
  registrarCierreFueraPlazo,
  constanciaCierreFueraPlazo
};
