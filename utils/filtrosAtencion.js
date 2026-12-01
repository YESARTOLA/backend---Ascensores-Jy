/**
 * Filtros compartidos por los listados de Emergencias y Correctivos. Ambos se
 * resuelven sobre el servicio vinculado, que es donde viven los técnicos y la
 * ejecución:
 *
 *   id_tecnico                  — técnico con asignación activa en el servicio.
 *   inicio_desde / inicio_hasta — fecha de INICIO DE EJECUCIÓN (YYYY-MM-DD,
 *                                 día de Lima): la primera vez que el servicio
 *                                 pasó a "En curso". Es el mismo dato que
 *                                 `derivarEjecucion` expone como
 *                                 `fecha_inicio_real`; un caso que aún no
 *                                 arrancó no tiene inicio y no entra.
 *   numero_ot                   — N.º de orden de trabajo del servicio
 *                                 (coincidencia parcial, sin distinguir
 *                                 mayúsculas). La OT la sube el técnico durante
 *                                 la ejecución y vive en
 *                                 tbl_servicios_proyectos.numero_ot; un caso
 *                                 sin OT nunca coincide.
 */
const { whereInicioEnRango } = require('./ejecucionFechas');
const { parseYMDLima, parseYMDFinDiaLima } = require('./tiempo');

const esYMD = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

/**
 * Fragmento Prisma para la entidad (emergencia o correctivo), o null si no hay
 * filtros. Pensado para sumarse con `conAlcance`, sin pisar el `where.servicio`
 * que ya pone la visibilidad del técnico.
 */
function whereFiltrosAtencion(query = {}) {
  const condiciones = [];

  const idTecnico = Number(query.id_tecnico);
  if (Number.isInteger(idTecnico) && idTecnico > 0) {
    condiciones.push({ asignaciones: { some: { id_tecnico: idTecnico, estado: 1 } } });
  }

  const desde = esYMD(query.inicio_desde) ? parseYMDLima(query.inicio_desde) : null;
  const hasta = esYMD(query.inicio_hasta) ? parseYMDFinDiaLima(query.inicio_hasta) : null;
  const inicioEnRango = whereInicioEnRango({ desde, hasta });
  if (inicioEnRango) condiciones.push(inicioEnRango);

  const numeroOt = String(query.numero_ot || '').trim();
  if (numeroOt) condiciones.push({ numero_ot: { contains: numeroOt, mode: 'insensitive' } });

  return condiciones.length ? { servicio: { is: { AND: condiciones } } } : null;
}

/**
 * Opciones del filtro «Técnico»: las fichas con asignación activa en algún caso
 * VISIBLE del módulo, es decir exactamente los nombres que puede pintar la
 * columna Técnico de la tabla (y que `id_tecnico` sabe filtrar).
 *
 * No se acota a usuarios con rol Técnico ni a fichas activas: la columna
 * muestra a cualquiera que esté asignado (fichas sin usuario, arquitectas,
 * técnicos dados de baja…), y el filtro debe poder encontrarlos a todos.
 *
 *   relacion      — 'correctivo' | 'emergencia' (relación 1:1 del servicio).
 *   whereVisibles — la misma cláusula de visibilidad que usa el listado.
 */
function tecnicosAsignadosEn(prisma, relacion, whereVisibles) {
  return prisma.tbl_tecnicos.findMany({
    where: {
      asignaciones: { some: { estado: 1, servicio: { [relacion]: { is: whereVisibles } } } }
    },
    select: { id: true, nombre: true },
    orderBy: { nombre: 'asc' }
  });
}

module.exports = { whereFiltrosAtencion, tecnicosAsignadosEn };
