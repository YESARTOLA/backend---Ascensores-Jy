/**
 * «Estado interno» de emergencias y correctivos (columna `nivel_urgencia`; en
 * pantalla ya no se llama «Urgencia» desde el 30/11/2026).
 *
 * Desde el 30/11/2026 es un dato SOLO INFORMATIVO que el usuario fija a mano:
 * no deriva nada (ni la prioridad del servicio, ni la del recordatorio, ni el
 * estado) y se puede cambiar en cualquier momento, aunque el servicio ya haya
 * salido a campo o la atención esté cerrada (PATCH /:id/urgencia).
 *
 *   Emergencias: Observación · Cotizado · Aceptado
 *   Correctivos: Urgente · Programación · Importación
 *
 * «Observación» reemplazó a «En seguimiento» el 11/12/2026 (pedido de la
 * usuaria); la migración 20261211120000_emergencia_estado_interno_observacion
 * pasó las emergencias que lo tenían.
 *
 * Los registros anteriores conservan su valor antiguo (alta / media / baja):
 * se muestran tal cual como «valor anterior» y se reemplazan al elegir una de
 * las opciones nuevas.
 *
 * Espejo en el frontend: src/utils/urgenciaAtencion.js.
 */

const URGENCIAS = {
  emergencia: [
    { codigo: 'observacion', etiqueta: 'Observación' },
    { codigo: 'cotizado', etiqueta: 'Cotizado' },
    { codigo: 'aceptado', etiqueta: 'Aceptado' }
  ],
  correctivo: [
    { codigo: 'urgente', etiqueta: 'Urgente' },
    { codigo: 'programacion', etiqueta: 'Programación' },
    { codigo: 'importacion', etiqueta: 'Importación' }
  ]
};

// Valor con que nace el registro si nadie elige otro (alta desde el módulo,
// aprobación de cotización, conversión de lead o alta de servicio).
const URGENCIA_INICIAL = { emergencia: 'observacion', correctivo: 'programacion' };

// Valores que ya no se ofrecen, para leer los que quedan en la auditoría
// (Historial) o en registros antiguos.
const ETIQUETAS_ANTERIORES = { en_seguimiento: 'En seguimiento', alta: 'Alta', media: 'Media', baja: 'Baja' };

// Prioridad del servicio vinculado: ya no sale de la urgencia (que dejó de ser
// un nivel), sino del módulo, con los mismos valores que antes tenían por
// defecto. Después se edita desde el servicio, como siempre.
const PRIORIDAD_SERVICIO = { emergencia: 'alta', correctivo: 'media' };

const codigos = (modulo) => (URGENCIAS[modulo] || []).map(u => u.codigo);

const esUrgenciaValida = (modulo, valor) => codigos(modulo).includes(valor);

/** Para altas: el valor elegido si es una opción del módulo; si no, la inicial. */
const urgenciaParaAlta = (modulo, valor) =>
  (esUrgenciaValida(modulo, valor) ? valor : URGENCIA_INICIAL[modulo]);

/**
 * Para ediciones: undefined/'' o el mismo valor que ya tenía (aunque sea uno
 * anterior) conserva el actual; una opción del módulo lo reemplaza; cualquier
 * otra cosa es un error de validación.
 * @returns {{ valor: string } | { error: string }}
 */
function urgenciaParaEdicion(modulo, valor, previo) {
  if (valor === undefined || valor === null || valor === '' || valor === previo) return { valor: previo };
  if (esUrgenciaValida(modulo, valor)) return { valor };
  const opciones = URGENCIAS[modulo].map(u => u.etiqueta).join(', ');
  return { error: `Estado interno no válido. Opciones: ${opciones}.` };
}

/**
 * Orden por columna: el de las opciones del módulo; los valores anteriores
 * (alta/media/baja) van detrás, y los vacíos al final.
 */
function rangoUrgencia(modulo, valor) {
  if (!valor) return null;
  const i = codigos(modulo).indexOf(valor);
  return i >= 0 ? i : codigos(modulo).length;
}

/**
 * Handler de PATCH /emergencias/:id/urgencia y /correctivos/:id/urgencia:
 * cambia SOLO la urgencia, sin tocar el servicio vinculado. Por eso no exige que
 * el servicio siga editable ni que la atención esté abierta: «Cotizado» o
 * «Aceptado» llegan justamente después de atender. Acota con la misma
 * visibilidad del listado (`whereVisibles`) para no alcanzar registros ajenos.
 */
function cambiarUrgenciaHandler({ modulo, tabla, whereVisibles }) {
  // Requeridos aquí para que el catálogo se pueda importar sin la base.
  const prisma = require('../config/prisma');
  const { registrarAuditoria } = require('./auditoria');
  return async (req, res) => {
    try {
      const id = Number(req.params.id);
      const nivel = req.body?.nivel_urgencia;
      if (!esUrgenciaValida(modulo, nivel)) {
        const opciones = URGENCIAS[modulo].map(u => u.etiqueta).join(', ');
        return res.status(400).json({ error: `Estado interno no válido. Opciones: ${opciones}.` });
      }
      const previo = await prisma[tabla].findFirst({
        where: { ...whereVisibles(req.user), id },
        select: { id: true, nivel_urgencia: true }
      });
      if (!previo) return res.status(404).json({ error: 'No encontrado' });
      if (previo.nivel_urgencia === nivel) return res.json({ data: previo });

      const actualizado = await prisma[tabla].update({
        where: { id },
        data: { nivel_urgencia: nivel, user_id_modification: req.user.id, date_time_modification: new Date() },
        select: { id: true, nivel_urgencia: true }
      });
      await registrarAuditoria({
        id_usuario: req.user.id, entidad: tabla, id_entidad: id, accion: 'UPDATE',
        valor_anterior: { nivel_urgencia: previo.nivel_urgencia },
        valor_nuevo: { nivel_urgencia: nivel },
        ip: req.ip
      });
      res.json({ data: actualizado });
    } catch (err) {
      console.error(`[${tabla}.cambiarUrgencia]`, err);
      res.status(500).json({ error: 'No se pudo cambiar el estado interno' });
    }
  };
}

module.exports = {
  URGENCIAS,
  URGENCIA_INICIAL,
  ETIQUETAS_ANTERIORES,
  PRIORIDAD_SERVICIO,
  esUrgenciaValida,
  urgenciaParaAlta,
  urgenciaParaEdicion,
  rangoUrgencia,
  cambiarUrgenciaHandler
};
