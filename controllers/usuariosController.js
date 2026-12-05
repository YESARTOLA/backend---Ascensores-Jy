const prisma = require('../config/prisma');
const bcrypt = require('bcrypt');
const { registrarAuditoria } = require('../utils/auditoria');
const { paginar, nulosAlFinal } = require('../utils/paginacion');
const { ROLES_CON_ALCANCE, ROLES_CON_ALCANCE_EDIFICIOS } = require('../utils/alcanceUsuario');
const { olvidarUsuarioActivo } = require('../utils/usuarioActivo');
const { motivoNoEliminarUsuario, marcarUsuarioEliminado, cerrarEliminacionUsuario } = require('../utils/eliminacionUsuario');

// ---------------------------------------------------------------------------
// ELIMINACIÓN LÓGICA (solo Super Admin)
// Un usuario eliminado conserva su fila: todo lo que registró sigue apuntando a
// él y los reportes, el historial y la auditoría siguen mostrando su nombre
// (esas consultas resuelven usuarios por id, sin filtrar estado). Queda con
// estado = 0 + fecha_eliminacion: el login y el middleware del token le niegan
// el acceso, los selectores de personas ya piden estado = 1, y la gestión de
// usuarios lo oculta. No se puede editar, reactivar ni volver a eliminar.
// ---------------------------------------------------------------------------
const NO_ELIMINADO = { fecha_eliminacion: null };

// Correo con que queda un usuario eliminado al liberar el suyo: único (lleva su
// id) y dentro de los 150 caracteres de la columna.
function correoLiberado(u) {
  const sufijo = `#eliminado-${u.id}`;
  return `${u.correo.slice(0, 150 - sufijo.length)}${sufijo}`;
}

/**
 * Un usuario eliminado no se ve en ninguna pantalla, pero su correo y su
 * técnico vinculado siguen siendo únicos en la tabla. Si el Super Admin crea o
 * edita un usuario con alguno de ellos, se le quitan al eliminado (el correo
 * recibe un sufijo; el técnico se desvincula) para no chocar con un registro
 * que no puede ver. Sus registros no cambian: apuntan a su id.
 *
 * Antes se valida que ningún usuario VISIBLE los tenga: eso sí es un conflicto
 * real y se informa con un mensaje claro (antes acababa en un error 500).
 *
 * @returns {Promise<{error?: string, liberados: object[]}>}
 */
async function liberarDeEliminados(tx, { correo, idTecnico, excluirId = null }) {
  const otro = excluirId ? { id: { not: excluirId } } : {};
  if (correo) {
    const choque = await tx.tbl_usuarios.findFirst({ where: { correo, ...NO_ELIMINADO, ...otro }, select: { id: true } });
    if (choque) return { error: 'Correo ya registrado' };
  }
  if (idTecnico) {
    const choque = await tx.tbl_usuarios.findFirst({ where: { id_tecnico: idTecnico, ...NO_ELIMINADO, ...otro }, select: { nombres: true } });
    if (choque) return { error: `Ese técnico ya está vinculado al usuario ${choque.nombres}` };
  }
  const condiciones = [];
  if (correo) condiciones.push({ correo });
  if (idTecnico) condiciones.push({ id_tecnico: idTecnico });
  if (condiciones.length === 0) return { liberados: [] };
  const eliminados = await tx.tbl_usuarios.findMany({
    where: { fecha_eliminacion: { not: null }, OR: condiciones, ...otro },
    select: { id: true, correo: true, id_tecnico: true }
  });
  const liberados = [];
  for (const u of eliminados) {
    const data = {};
    if (correo && u.correo === correo) data.correo = correoLiberado(u);
    if (idTecnico && u.id_tecnico === idTecnico) data.id_tecnico = null;
    await tx.tbl_usuarios.update({ where: { id: u.id }, data });
    liberados.push({ id: u.id, anterior: { correo: u.correo, id_tecnico: u.id_tecnico }, nuevo: data });
  }
  return { liberados };
}

const auditarLiberados = (req, liberados) => Promise.all(liberados.map(l => registrarAuditoria({
  id_usuario: req.user.id, entidad: 'tbl_usuarios', id_entidad: l.id,
  accion: 'RELEASE_DELETED_DATA', valor_anterior: l.anterior, valor_nuevo: l.nuevo, ip: req.ip
})));

/**
 * Resuelve los flags de ámbito a guardar:
 *   - acceso_servicios / acceso_proyectos → Administrador y Coordinador.
 *   - acceso_edificios / acceso_obras     → solo Administrador.
 * Para los roles a los que no aplican se fuerzan a 1 (se ignoran en runtime). En
 * cada dimensión con alcance se exige marcar al menos uno. `previo` conserva el
 * valor actual en una edición parcial.
 * @returns {{acceso_servicios,acceso_proyectos,acceso_edificios,acceso_obras}|{error:string}}
 */
async function resolverAccesoAmbito(idRol, body, previo = null) {
  const rol = await prisma.tbl_roles.findUnique({ where: { id: Number(idRol) }, select: { codigo: true } });
  const codigo = rol?.codigo;
  const resolver = (campo) => {
    if (body[campo] !== undefined) return body[campo] ? 1 : 0;
    if (previo && previo[campo] !== undefined && previo[campo] !== null) return previo[campo];
    return 1;
  };

  // Ámbito Servicios / Proyectos (Administrador y Coordinador).
  let acceso_servicios = 1, acceso_proyectos = 1;
  if (codigo && ROLES_CON_ALCANCE.includes(codigo)) {
    acceso_servicios = resolver('acceso_servicios');
    acceso_proyectos = resolver('acceso_proyectos');
    if (acceso_servicios === 0 && acceso_proyectos === 0) {
      return { error: 'Debe marcar al menos un ámbito (Servicios o Proyectos)' };
    }
  }

  // Alcance por tipo de edificio: Edificios / Obras (solo Administrador).
  let acceso_edificios = 1, acceso_obras = 1;
  if (codigo && ROLES_CON_ALCANCE_EDIFICIOS.includes(codigo)) {
    acceso_edificios = resolver('acceso_edificios');
    acceso_obras = resolver('acceso_obras');
    if (acceso_edificios === 0 && acceso_obras === 0) {
      return { error: 'Debe marcar al menos un tipo de ubicación (Edificios u Obras)' };
    }
  }

  return { acceso_servicios, acceso_proyectos, acceso_edificios, acceso_obras };
}

// Columnas ordenables del listado (las claves son las que envía el frontend en
// ?sort=; ver pages/Usuarios.jsx). Sin ?sort= se mantiene el orden por id.
const ORDENES_USUARIOS = {
  nombre: dir => ({ nombres: dir }),
  correo: dir => ({ correo: dir }),
  rol: dir => ({ rol: { nombre: dir } }),
  // En memoria: el técnico vinculado es opcional y los usuarios sin él ('—')
  // deben quedar al final en ambos sentidos.
  tecnico: { select: { tecnico: { select: { nombre: true } } }, valor: u => u.tecnico?.nombre },
  ultimo_login: dir => ({ ultimo_login: nulosAlFinal(dir) }),
  // Por la etiqueta: «Activo» (1) va antes que «Inactivo» (0).
  estado: dir => ({ estado: dir === 'asc' ? 'desc' : 'asc' })
};

const listar = async (req, res) => {
  try {
    const { q } = req.query;
    // Los eliminados no se listan (ver NO_ELIMINADO).
    const where = { ...NO_ELIMINADO };
    if (q) where.OR = [
      { nombres: { contains: q, mode: 'insensitive' } },
      { correo: { contains: q, mode: 'insensitive' } }
    ];

    // paginar() devuelve { data } sin ?page= (compatibilidad) o el sobre
    // completo cuando la vista pagina. En ambos casos se enmascara la contraseña.
    const result = await paginar(
      prisma.tbl_usuarios,
      { where, orderBy: { id: 'asc' }, include: { rol: true, tecnico: true } },
      req.query,
      { ordenes: ORDENES_USUARIOS }
    );
    result.data = result.data.map(u => ({ ...u, contrasena: undefined }));
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar usuarios' });
  }
};

const crear = async (req, res) => {
  try {
    const d = req.body;
    if (!d.nombres || !d.correo || !d.contrasena || !d.id_rol) {
      return res.status(400).json({ error: 'Faltan campos obligatorios' });
    }
    const acceso = await resolverAccesoAmbito(d.id_rol, d);
    if (acceso.error) return res.status(400).json({ error: acceso.error });
    const idTecnico = d.id_tecnico ? Number(d.id_tecnico) : null;
    const hash = await bcrypt.hash(d.contrasena, 10);
    // El correo o el técnico pueden estar en manos de un usuario ELIMINADO: se
    // le quitan en la misma transacción (liberarDeEliminados).
    const r = await prisma.$transaction(async (tx) => {
      const lib = await liberarDeEliminados(tx, { correo: d.correo, idTecnico });
      if (lib.error) return lib;
      const u = await tx.tbl_usuarios.create({
        data: {
          nombres: d.nombres,
          correo: d.correo,
          contrasena: hash,
          id_rol: Number(d.id_rol),
          id_tecnico: idTecnico,
          telefono: d.telefono || null,
          acceso_servicios: acceso.acceso_servicios,
          acceso_proyectos: acceso.acceso_proyectos,
          acceso_edificios: acceso.acceso_edificios,
          acceso_obras: acceso.acceso_obras,
          user_id_registration: req.user.id
        }
      });
      return { u, liberados: lib.liberados };
    });
    if (r.error) return res.status(400).json({ error: r.error });
    const { u } = r;
    await auditarLiberados(req, r.liberados);
    await registrarAuditoria({ id_usuario: req.user.id, entidad: 'tbl_usuarios', id_entidad: u.id, accion: 'CREATE', valor_nuevo: { ...u, contrasena: '***' }, ip: req.ip });
    res.status(201).json({ data: { ...u, contrasena: undefined } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear usuario' });
  }
};

const actualizar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const d = req.body;
    const previo = await prisma.tbl_usuarios.findUnique({ where: { id } });
    if (!previo || previo.fecha_eliminacion) return res.status(404).json({ error: 'No encontrado' });
    const idRolFinal = d.id_rol ? Number(d.id_rol) : previo.id_rol;
    const acceso = await resolverAccesoAmbito(idRolFinal, d, previo);
    if (acceso.error) return res.status(400).json({ error: acceso.error });
    const data = {
      nombres: d.nombres ?? previo.nombres,
      correo: d.correo ?? previo.correo,
      id_rol: idRolFinal,
      id_tecnico: d.id_tecnico !== undefined ? (d.id_tecnico ? Number(d.id_tecnico) : null) : previo.id_tecnico,
      telefono: d.telefono ?? previo.telefono,
      acceso_servicios: acceso.acceso_servicios,
      acceso_proyectos: acceso.acceso_proyectos,
      acceso_edificios: acceso.acceso_edificios,
      acceso_obras: acceso.acceso_obras,
      user_id_modification: req.user.id,
      date_time_modification: new Date()
    };
    const cambiaContrasena = !!d.contrasena;
    if (cambiaContrasena) data.contrasena = await bcrypt.hash(d.contrasena, 10);
    // Solo se revisan el correo y el técnico que CAMBIAN: los que ya tenía son
    // suyos.
    const correoNuevo = data.correo !== previo.correo ? data.correo : null;
    const tecnicoNuevo = data.id_tecnico && data.id_tecnico !== previo.id_tecnico ? data.id_tecnico : null;
    const r = await prisma.$transaction(async (tx) => {
      const lib = await liberarDeEliminados(tx, { correo: correoNuevo, idTecnico: tecnicoNuevo, excluirId: id });
      if (lib.error) return lib;
      const u = await tx.tbl_usuarios.update({ where: { id }, data });
      return { u, liberados: lib.liberados };
    });
    if (r.error) return res.status(400).json({ error: r.error });
    const { u } = r;
    await auditarLiberados(req, r.liberados);
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_usuarios', id_entidad: id,
      accion: cambiaContrasena ? 'UPDATE_WITH_PASSWORD' : 'UPDATE',
      valor_anterior: { ...previo, contrasena: '***' },
      valor_nuevo: { ...u, contrasena: '***' },
      ip: req.ip
    });
    res.json({ data: { ...u, contrasena: undefined } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar usuario' });
  }
};

const cambiarEstado = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { estado } = req.body;
    const previo = await prisma.tbl_usuarios.findUnique({ where: { id } });
    // Un eliminado no se reactiva por aquí: dejaría un usuario con acceso que
    // la gestión de usuarios no muestra.
    if (!previo || previo.fecha_eliminacion) return res.status(404).json({ error: 'Usuario no encontrado' });
    const u = await prisma.tbl_usuarios.update({
      where: { id },
      data: { estado: Number(estado), user_id_modification: req.user.id, date_time_modification: new Date() }
    });
    olvidarUsuarioActivo(id);
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_usuarios', id_entidad: id,
      accion: 'STATUS_CHANGE', valor_anterior: { estado: previo.estado }, valor_nuevo: { estado: Number(estado) }, ip: req.ip
    });
    res.json({ data: { ...u, contrasena: undefined } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cambiar estado' });
  }
};

/**
 * DELETE /usuarios/:id — eliminación LÓGICA, solo Super Admin (ver
 * NO_ELIMINADO). No toca nada más que la fila del usuario: sus servicios,
 * cobros, leads, recordatorios, auditoría, etc. quedan intactos y siguen
 * mostrando su nombre. Su sesión abierta se corta en la siguiente petición
 * (utils/usuarioActivo.js). Regla compartida con la eliminación de un técnico
 * en utils/eliminacionUsuario.js. Su técnico vinculado NO se elimina.
 */
const eliminar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'Usuario no válido' });
    const previo = await prisma.tbl_usuarios.findUnique({ where: { id } });
    const motivo = motivoNoEliminarUsuario(previo, req.user.id);
    if (motivo) return res.status(motivo.status).json({ error: motivo.error });
    const ahora = new Date();
    await marcarUsuarioEliminado(prisma, id, req.user.id, ahora);
    await cerrarEliminacionUsuario(previo, req, ahora);
    res.json({ mensaje: 'Usuario eliminado' });
  } catch (err) {
    console.error('[usuarios.eliminar]', err);
    res.status(500).json({ error: 'Error al eliminar usuario' });
  }
};

/**
 * Catálogo mínimo de usuarios ACTIVOS para poblar selectores de personas
 * (responsable de una atención rápida, vendedor de un lead, …).
 *
 * Existe aparte de `listar` porque ese endpoint es de gestión de usuarios y
 * está restringido a super_admin: admin y coordinador recibían 403 y los
 * selectores quedaban vacíos. Aquí solo se exponen id, nombres y rol — nada de
 * correo, contraseña ni flags de acceso.
 *
 * Filtro opcional `?rol=` (código de rol, admite lista separada por comas).
 */
const catalogo = async (req, res) => {
  try {
    const rolParam = String(req.query.rol || '').trim();
    const codigos = rolParam ? rolParam.split(',').map(r => r.trim()).filter(Boolean) : [];
    const where = { estado: 1 };
    if (codigos.length > 0) where.rol = { codigo: { in: codigos } };
    const list = await prisma.tbl_usuarios.findMany({
      where,
      select: { id: true, nombres: true, rol: { select: { id: true, codigo: true, nombre: true } } },
      orderBy: { nombres: 'asc' }
    });
    res.json({ data: list });
  } catch (err) {
    console.error('[usuarios.catalogo]', err);
    res.status(500).json({ error: 'Error al listar el catálogo de usuarios' });
  }
};

const roles = async (_req, res) => {
  try {
    const list = await prisma.tbl_roles.findMany({ where: { estado: 1 } });
    res.json({ data: list });
  } catch (err) {
    res.status(500).json({ error: 'Error al listar roles' });
  }
};

const permisos = async (_req, res) => {
  try {
    const list = await prisma.tbl_permisos.findMany({ where: { estado: 1 } });
    res.json({ data: list });
  } catch (err) {
    res.status(500).json({ error: 'Error al listar permisos' });
  }
};

module.exports = { listar, catalogo, crear, actualizar, cambiarEstado, eliminar, roles, permisos };
