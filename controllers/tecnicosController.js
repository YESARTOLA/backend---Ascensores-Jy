const prisma = require('../config/prisma');
const { registrarAuditoria } = require('../utils/auditoria');
const { paginar } = require('../utils/paginacion');
const { idTecnicoFiltro } = require('../utils/visibilidadCalendario');
const { motivoNoEliminarUsuario, marcarUsuarioEliminado, cerrarEliminacionUsuario } = require('../utils/eliminacionUsuario');
const { ESTADO_SERVICIO_PENDIENTE, ESTADO_SERVICIO_ASIGNADO, ESTADO_SERVICIO_EN_CURSO } = require('../utils/estadoServicio');
const { ESTADO_PLAN_ACTIVO } = require('../utils/estadoPlanMantenimiento');

/**
 * El TÉCNICO solo se ve a sí mismo en este módulo.
 *
 * El resto de la aplicación ya le acota todo a lo suyo (servicios, calendario,
 * emergencias, correctivos, mantenimientos…), pero este endpoint era la puerta
 * de atrás: el listado devuelve la ficha completa de la plantilla —nombre,
 * documento, teléfono y correo— y el detalle incluye TODAS las asignaciones
 * activas del técnico consultado, es decir la programación de un compañero.
 *
 * Se acota el alcance en vez de responder 403 a propósito: los formularios de
 * gestión piden esta lista junto a clientes y ascensores en un mismo
 * `Promise.all`, y un rechazo tumbaría también esas cargas. Devolviendo su
 * propia ficha, quien no deba ver la plantilla recibe una respuesta válida y
 * ninguna pantalla se queda a medias.
 *
 * `idTecnicoFiltro` es el mismo SSoT que usan calendario y mantenimientos:
 * devuelve null para los roles que ven todo, y el id del técnico (o -1 si el
 * usuario no tiene ficha vinculada) para los que solo ven lo suyo.
 */

// Texto opcional ordenado en memoria: al vaciar el campo en la edición queda
// '' (no NULL) y el orden de la base lo pondría primero en vez de al final.
const textoOpcional = (campo) => ({ select: { [campo]: true }, valor: t => t[campo] });

// Columnas ordenables de la vista lista (las claves son las que envía el
// frontend en ?sort=; ver pages/Tecnicos.jsx). Sin ?sort= se mantiene el orden
// por id que esperan los desplegables.
const ORDENES_TECNICOS = {
  nombre: dir => ({ nombre: dir }),
  telefono: textoOpcional('telefono'),
  documento: textoOpcional('documento'),
  especialidades: textoOpcional('especialidades'),
  estado: dir => ({ estado_operativo: dir }),
  // "Usuario vinculado": por su nombre; sin usuario (o con uno eliminado), al final.
  usuario: {
    select: { usuario: { select: { nombres: true, fecha_eliminacion: true } } },
    valor: t => (t.usuario && !t.usuario.fecha_eliminacion ? t.usuario.nombres : null)
  }
};

// Cuenta de usuario vinculada a la ficha (`usuario`). La de un usuario
// ELIMINADO no cuenta (usuariosController → NO_ELIMINADO): no se muestra y el
// técnico queda libre para vincularlo a otro usuario. Por eso se pide
// fecha_eliminacion y se descarta aquí, en vez de filtrar en la consulta (una
// relación 1 a 1 opcional no admite `where` en el include).
const SELECT_USUARIO_VINCULADO = { id: true, correo: true, nombres: true, fecha_eliminacion: true };
function conUsuarioVisible(tecnico) {
  if (!tecnico?.usuario) return tecnico;
  const { fecha_eliminacion, ...usuario } = tecnico.usuario;
  return { ...tecnico, usuario: fecha_eliminacion ? null : usuario };
}

const listar = async (req, res) => {
  try {
    const { q, estado_operativo, incluir_eliminados } = req.query;
    const idTec = idTecnicoFiltro(req.user);
    // Activos. Con ?incluir_eliminados=1 también los ELIMINADOS (no los
    // inactivos): lo pide Reportes para seguir filtrando el historial de un
    // técnico que ya no está. Para quien solo se ve a sí mismo no aplica.
    const where = incluir_eliminados === '1' && idTec === null
      ? { OR: [{ estado: 1 }, { fecha_eliminacion: { not: null } }] }
      : { estado: 1 };
    if (idTec !== null) where.id = idTec;
    // Va en AND: el `where` ya puede traer su propio OR (incluir_eliminados).
    if (q) where.AND = [{
      OR: [
        { nombre: { contains: q, mode: 'insensitive' } },
        { documento: { contains: q, mode: 'insensitive' } },
        { telefono: { contains: q, mode: 'insensitive' } },
        { especialidades: { contains: q, mode: 'insensitive' } },
        // También por su usuario vinculado (nombre o correo), que ahora se ve en
        // la tabla. Uno eliminado no cuenta.
        { usuario: { is: { fecha_eliminacion: null, OR: [
          { nombres: { contains: q, mode: 'insensitive' } },
          { correo: { contains: q, mode: 'insensitive' } }
        ] } } }
      ]
    }];
    if (estado_operativo) where.estado_operativo = estado_operativo;

    // paginar() devuelve { data } cuando no llega ?page= (los dropdowns que usan
    // tecnicosService.list() siguen recibiendo el arreglo completo) y el sobre
    // { data, total, page, pageSize, totalPages } cuando la vista pagina.
    const result = await paginar(
      prisma.tbl_tecnicos,
      {
        where, orderBy: { id: 'asc' },
        // `usuario` = cuenta vinculada: la gestión de usuarios la usa para no
        // ofrecer técnicos que ya tienen una (pages/Usuarios.jsx).
        include: { usuario: { select: SELECT_USUARIO_VINCULADO } }
      },
      req.query,
      { ordenes: ORDENES_TECNICOS }
    );
    result.data = result.data.map(conUsuarioVisible);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar técnicos' });
  }
};

const obtener = async (req, res) => {
  try {
    const id = Number(req.params.id);
    // Un técnico solo abre su propia ficha: la de otro traería su agenda
    // completa. 404 y no 403, igual que en el detalle de servicios, para no
    // confirmar qué fichas existen.
    const idTec = idTecnicoFiltro(req.user);
    if (idTec !== null && id !== idTec) {
      return res.status(404).json({ error: 'Técnico no encontrado' });
    }
    const tecnico = await prisma.tbl_tecnicos.findUnique({
      where: { id },
      include: {
        usuario: { select: SELECT_USUARIO_VINCULADO },
        asignaciones: {
          where: { estado: 1 },
          orderBy: { id: 'desc' },
          include: {
            servicio: { include: { cliente: true, ascensores: { where: { estado: 1 }, include: { ascensor: true } }, tipo_servicio: true } }
          }
        }
      }
    });
    if (!tecnico) return res.status(404).json({ error: 'Técnico no encontrado' });
    res.json({ data: conUsuarioVisible(tecnico) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener técnico' });
  }
};

const crear = async (req, res) => {
  try {
    const data = req.body;
    if (!data.nombre) return res.status(400).json({ error: 'Nombre obligatorio' });
    const tecnico = await prisma.tbl_tecnicos.create({
      data: {
        nombre: data.nombre,
        telefono: data.telefono || null,
        documento: data.documento || null,
        especialidades: data.especialidades || null,
        estado_operativo: data.estado_operativo || 'Disponible',
        observaciones: data.observaciones || null,
        user_id_registration: req.user.id
      }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_tecnicos', id_entidad: tecnico.id,
      accion: 'CREATE', valor_nuevo: tecnico, ip: req.ip
    });
    res.status(201).json({ data: tecnico });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear técnico' });
  }
};

const actualizar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const data = req.body;
    const previo = await prisma.tbl_tecnicos.findUnique({ where: { id } });
    if (!previo || previo.fecha_eliminacion) return res.status(404).json({ error: 'Técnico no encontrado' });
    const tecnico = await prisma.tbl_tecnicos.update({
      where: { id },
      data: {
        nombre: data.nombre ?? previo.nombre,
        telefono: data.telefono ?? previo.telefono,
        documento: data.documento ?? previo.documento,
        especialidades: data.especialidades ?? previo.especialidades,
        estado_operativo: data.estado_operativo ?? previo.estado_operativo,
        observaciones: data.observaciones ?? previo.observaciones,
        user_id_modification: req.user.id,
        date_time_modification: new Date()
      }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_tecnicos', id_entidad: id,
      accion: 'UPDATE', valor_anterior: previo, valor_nuevo: tecnico, ip: req.ip
    });
    res.json({ data: tecnico });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar técnico' });
  }
};

const cambiarEstado = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { estado } = req.body;
    const previo = await prisma.tbl_tecnicos.findUnique({ where: { id } });
    // Un eliminado no se reactiva por aquí (su usuario seguiría eliminado).
    if (!previo || previo.fecha_eliminacion) return res.status(404).json({ error: 'Técnico no encontrado' });
    const tecnico = await prisma.tbl_tecnicos.update({
      where: { id },
      data: { estado: Number(estado), user_id_modification: req.user.id, date_time_modification: new Date() }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_tecnicos', id_entidad: id,
      accion: 'STATUS_CHANGE', valor_anterior: { estado: previo.estado }, valor_nuevo: { estado: Number(estado) }, ip: req.ip
    });
    res.json({ data: tecnico });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cambiar estado' });
  }
};

// ---------------------------------------------------------------------------
// ELIMINACIÓN LÓGICA (solo Super Admin)
// El técnico queda con estado = 0 + fecha_eliminacion: deja de listarse y de
// ofrecerse en los selectores (todos piden estado = 1), pero su ficha se
// conserva, así que sus asignaciones, evidencias, guías y reportes siguen con
// su nombre. Si tiene un usuario vinculado, ese usuario se elimina en la misma
// transacción con la regla de utils/eliminacionUsuario.js (no entra más y su
// sesión abierta se corta).
// No se reasigna nada: lo que tenga por ejecutar sigue a su nombre (el modal
// de confirmación lo avisa con impactoEliminacion) y las visitas nuevas de sus
// planes nacen sin técnico (tecnicoActivoDelPlan ya lo exige activo).
// ---------------------------------------------------------------------------

// Servicios que aún no se ejecutan (o están en ejecución).
const ESTADOS_POR_EJECUTAR = [ESTADO_SERVICIO_PENDIENTE, ESTADO_SERVICIO_ASIGNADO, ESTADO_SERVICIO_EN_CURSO];

// Técnico con su usuario vinculado VIGENTE (uno ya eliminado no cuenta).
async function tecnicoParaEliminar(id) {
  const tecnico = await prisma.tbl_tecnicos.findUnique({
    where: { id },
    include: { usuario: { select: { id: true, nombres: true, correo: true, estado: true, fecha_eliminacion: true, rol: { select: { nombre: true } } } } }
  });
  if (!tecnico) return null;
  const usuario = tecnico.usuario && !tecnico.usuario.fecha_eliminacion ? tecnico.usuario : null;
  return { tecnico, usuario };
}

/**
 * GET /tecnicos/:id/impacto-eliminacion — lo que el modal de confirmación
 * muestra antes de eliminar: el usuario que caerá en cadena y el trabajo que
 * sigue a su nombre.
 */
const impactoEliminacion = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = await tecnicoParaEliminar(id);
    if (!r || r.tecnico.fecha_eliminacion) return res.status(404).json({ error: 'Técnico no encontrado' });
    const [serviciosPorEjecutar, planesActivos] = await Promise.all([
      prisma.tbl_servicios_asignaciones.count({
        where: { id_tecnico: id, estado: 1, servicio: { estado: 1, estado_servicio: { in: ESTADOS_POR_EJECUTAR } } }
      }),
      prisma.tbl_mantenimientos_planes.count({ where: { id_tecnico: id, estado: 1, estado_plan: ESTADO_PLAN_ACTIVO } })
    ]);
    const u = r.usuario;
    res.json({
      data: {
        tecnico: { id: r.tecnico.id, nombre: r.tecnico.nombre },
        usuario: u ? { id: u.id, nombres: u.nombres, correo: u.correo, rol: u.rol?.nombre || null } : null,
        // El Super Admin no puede eliminarse a sí mismo, tampoco por esta vía.
        bloqueo: u ? motivoNoEliminarUsuario(u, req.user.id)?.error || null : null,
        servicios_por_ejecutar: serviciosPorEjecutar,
        planes_activos: planesActivos
      }
    });
  } catch (err) {
    console.error('[tecnicos.impactoEliminacion]', err);
    res.status(500).json({ error: 'Error al calcular el impacto de la eliminación' });
  }
};

/** DELETE /tecnicos/:id — ver el bloque de arriba. */
const eliminar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'Técnico no válido' });
    const r = await tecnicoParaEliminar(id);
    if (!r || r.tecnico.fecha_eliminacion) return res.status(404).json({ error: 'Técnico no encontrado' });
    const { tecnico: previo, usuario } = r;
    if (usuario) {
      const motivo = motivoNoEliminarUsuario(usuario, req.user.id);
      if (motivo) {
        return res.status(400).json({ error: `Este técnico está vinculado a tu usuario: ${motivo.error.toLowerCase()}` });
      }
    }
    const ahora = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.tbl_tecnicos.update({
        where: { id },
        data: { estado: 0, fecha_eliminacion: ahora, user_id_modification: req.user.id, date_time_modification: ahora }
      });
      if (usuario) await marcarUsuarioEliminado(tx, usuario.id, req.user.id, ahora);
    });
    const { usuario: _u, ...fichaPrevia } = previo;
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_tecnicos', id_entidad: id, accion: 'DELETE',
      valor_anterior: fichaPrevia,
      valor_nuevo: { estado: 0, fecha_eliminacion: ahora, usuario_eliminado: usuario ? usuario.id : null },
      ip: req.ip
    });
    if (usuario) await cerrarEliminacionUsuario(usuario, req, ahora, { por_eliminacion_tecnico: id });
    res.json({
      mensaje: usuario ? 'Técnico y usuario eliminados' : 'Técnico eliminado',
      usuario_eliminado: usuario ? { id: usuario.id, nombres: usuario.nombres } : null
    });
  } catch (err) {
    console.error('[tecnicos.eliminar]', err);
    res.status(500).json({ error: 'Error al eliminar el técnico' });
  }
};

module.exports = { listar, obtener, crear, actualizar, cambiarEstado, impactoEliminacion, eliminar };
