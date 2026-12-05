/**
 * ELIMINACIÓN LÓGICA DE UN USUARIO — regla única.
 *
 * La usan la gestión de usuarios (DELETE /usuarios/:id) y la eliminación de un
 * técnico, que arrastra a su usuario vinculado (DELETE /tecnicos/:id).
 *
 * El usuario conserva su fila: todo lo que registró sigue apuntando a él y los
 * reportes, el historial y la auditoría siguen mostrando su nombre. Queda con
 * estado = 0 + fecha_eliminacion: el login y el middleware del token le niegan
 * el acceso (utils/usuarioActivo.js) y la gestión de usuarios lo oculta.
 *
 * Se hace en dos pasos para que el llamador pueda meter la marca en su propia
 * transacción:
 *   1. motivoNoEliminarUsuario  → validación previa (404 / 400).
 *   2. marcarUsuarioEliminado   → dentro de la transacción.
 *   3. cerrarEliminacionUsuario → tras confirmar: corta la sesión y audita.
 */
const { registrarAuditoria } = require('./auditoria');
const { olvidarUsuarioActivo } = require('./usuarioActivo');

/**
 * @param {object|null} usuario  fila de tbl_usuarios (al menos id y fecha_eliminacion)
 * @param {number} idActor       quien elimina
 * @returns {{status: number, error: string}|null}
 */
function motivoNoEliminarUsuario(usuario, idActor) {
  if (!usuario || usuario.fecha_eliminacion) return { status: 404, error: 'Usuario no encontrado' };
  // Siempre queda al menos un Super Admin con acceso: quien elimina.
  if (usuario.id === Number(idActor)) return { status: 400, error: 'No puedes eliminar tu propio usuario' };
  return null;
}

async function marcarUsuarioEliminado(tx, id, idActor, ahora) {
  await tx.tbl_usuarios.update({
    where: { id },
    data: { estado: 0, fecha_eliminacion: ahora, user_id_modification: idActor, date_time_modification: ahora }
  });
}

/**
 * @param {object} previo  usuario antes de eliminar (id, nombres, correo, estado)
 * @param {object} extra   datos para la auditoría (p. ej. el técnico que lo arrastró)
 */
async function cerrarEliminacionUsuario(previo, req, ahora, extra = {}) {
  olvidarUsuarioActivo(previo.id);
  await registrarAuditoria({
    id_usuario: req.user.id, entidad: 'tbl_usuarios', id_entidad: previo.id, accion: 'DELETE',
    valor_anterior: { nombres: previo.nombres, correo: previo.correo, estado: previo.estado, fecha_eliminacion: null },
    valor_nuevo: { estado: 0, fecha_eliminacion: ahora, ...extra },
    ip: req.ip
  });
}

module.exports = { motivoNoEliminarUsuario, marcarUsuarioEliminado, cerrarEliminacionUsuario };
