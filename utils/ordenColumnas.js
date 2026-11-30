/**
 * Definiciones de orden reutilizables para los mapas `ordenes` de paginar()
 * (ver utils/paginacion.js).
 */
const prisma = require('../config/prisma');

/**
 * Columna «Registrado por» (o cualquier columna que muestre un usuario guardado
 * solo como id, sin relación Prisma): se ordena por el NOMBRE del usuario, que
 * es lo que ve la tabla, no por su id.
 *
 *   ordenes: { registrado_por: ordenPorUsuario('user_id_registration') }
 */
function ordenPorUsuario(campo = 'user_id_registration') {
  return {
    select: { [campo]: true },
    preparar: async (filas) => {
      const ids = [...new Set(filas.map(f => f[campo]).filter(Boolean))];
      if (!ids.length) return new Map();
      const usuarios = await prisma.tbl_usuarios.findMany({
        where: { id: { in: ids } },
        select: { id: true, nombres: true }
      });
      return new Map(usuarios.map(u => [u.id, u.nombres]));
    },
    valor: (fila, nombres) => nombres.get(fila[campo]) ?? null
  };
}

module.exports = { ordenPorUsuario };
