/**
 * ¿El usuario de un token SIGUE teniendo acceso al sistema?
 *
 * El JWT dura horas (JWT_EXPIRES_IN) y no se puede revocar: sin esta
 * comprobación, un usuario eliminado o desactivado seguiría trabajando con la
 * sesión que ya tenía abierta hasta que el token venciera. El login
 * (models/authModel.js) ya exige estado = 1; aquí se exige lo mismo en cada
 * petición autenticada (middleware/authMiddleware.js).
 *
 * Acceso = estado 1 y sin eliminación lógica (tbl_usuarios.fecha_eliminacion).
 *
 * Para no consultar la base en cada petición, el resultado se guarda unos
 * segundos por usuario. Al eliminar o cambiar el estado de un usuario se llama
 * a `olvidarUsuarioActivo`, así que en esta instancia el corte es inmediato; en
 * otra instancia del backend, como mucho tras CACHE_MS.
 */
const prisma = require('../config/prisma');

const CACHE_MS = 30 * 1000;
const cache = new Map(); // id → { activo, hasta }

const tieneAcceso = (u) => !!u && u.estado === 1 && u.fecha_eliminacion == null;

async function usuarioSigueActivo(id) {
  const idNum = Number(id);
  if (!idNum) return false;
  const ahora = Date.now();
  const guardado = cache.get(idNum);
  if (guardado && guardado.hasta > ahora) return guardado.activo;
  const u = await prisma.tbl_usuarios.findUnique({
    where: { id: idNum },
    select: { estado: true, fecha_eliminacion: true }
  });
  const activo = tieneAcceso(u);
  cache.set(idNum, { activo, hasta: ahora + CACHE_MS });
  return activo;
}

function olvidarUsuarioActivo(id) {
  cache.delete(Number(id));
}

module.exports = { usuarioSigueActivo, olvidarUsuarioActivo, tieneAcceso };
