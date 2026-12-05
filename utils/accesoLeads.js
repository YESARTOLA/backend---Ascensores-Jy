/**
 * SSoT de ACCESO al módulo LEADS: qué rol hace qué y qué leads ve cada uno.
 *
 * Flujo comercial:
 *   1. La CENTRAL DE VENTAS (rol `central_ventas`) es el punto de captura: da de
 *      alta el lead y registra a qué Vendedora queda asignado. Solo tiene acceso
 *      a este módulo (ninguna otra ruta del sistema).
 *   2. La VENDEDORA ve ÚNICAMENTE sus leads (id_vendedor = su usuario), los
 *      edita, les cambia el estado (incluido descartarlos y adjuntar la
 *      cotización que los pasa a "Cotizado") y los convierte en
 *      cliente/servicio. También da de alta los que
 *      consigue por su cuenta, y esos nacen asignados a ella misma: es la única
 *      asignación con la que podría seguir viéndolos. Lo que no hace es asignar
 *      ni reasignar leads (eso es de la Central) ni ver la cartera de las demás.
 *   3. Administración (super_admin, admin, coordinador) mantiene la visión
 *      completa de la cartera.
 *
 * Este archivo es el único lugar donde se declaran esas reglas: las rutas
 * (leadsRoutes) y el controlador (leadsController) las consumen desde aquí.
 */

const ROL_VENDEDORA = 'vendedora';
const ROL_CENTRAL_VENTAS = 'central_ventas';

// Roles con visión de TODA la cartera de leads.
const ROLES_LEADS_GLOBALES = ['super_admin', 'admin', 'coordinador', ROL_CENTRAL_VENTAS];

// Alta de leads: la Central de ventas, el superadministrador, el Administrador,
// el Coordinador y la Vendedora. La Vendedora registra los prospectos que
// consigue ella misma; el lead queda asignado a su usuario (lo fuerza
// `leadsController.crear`, no la UI), porque solo ve los suyos y con cualquier
// otra asignación lo perdería de vista. El resto ve toda la cartera y elige
// libremente a quién asignarlo.
const ROLES_ALTA_LEAD = ['super_admin', 'admin', 'coordinador', ROL_CENTRAL_VENTAS, ROL_VENDEDORA];

// Lectura de la lista y del detalle (la Vendedora, acotada a los suyos).
const ROLES_LECTURA_LEAD = [...ROLES_LEADS_GLOBALES, ROL_VENDEDORA];

// Edición de los datos del lead: la Central corrige cualquiera; la Vendedora,
// solo los suyos (el alcance por lead lo aplica `puedeVerLead`).
const ROLES_EDICION_LEAD = [...ROLES_LEADS_GLOBALES, ROL_VENDEDORA];

// Ciclo comercial del lead: cambio de estado, descarte y cotizaciones adjuntas
// (pasar a "Cotizado" ES adjuntar el PDF, así que van juntos). La Vendedora lo
// opera solo sobre SUS leads (el alcance por lead lo aplica `puedeVerLead`).
const ROLES_ESTADO_LEAD = [...ROLES_LEADS_GLOBALES, ROL_VENDEDORA];

// Documentos libres del lead (expediente comercial): los suben y eliminan la
// Central de ventas y administración; la Vendedora solo los consulta.
const ROLES_GESTION_LEAD = [...ROLES_LEADS_GLOBALES];

// Conversión a cliente/servicio: la Vendedora responsable (más administración).
const ROLES_CONVERSION_LEAD = ['super_admin', 'admin', ROL_VENDEDORA];

// A quién se puede ASIGNAR un lead. Coincide con quien puede convertirlo: no
// tiene sentido asignar un lead a alguien que después no podrá trabajarlo.
// Incluye administración porque en la práctica parte del equipo comercial está
// dado de alta con esos roles y no con el rol `vendedora`.
const ROLES_ASIGNABLES_LEAD = [...ROLES_CONVERSION_LEAD];

// Historial (auditoría) de cada lead: quién lo registró, editó, cambió de
// estado, cotizó, convirtió o le cargó documentos, con fecha y hora. Lo
// consultan los roles con visión de toda la cartera (utils/auditoriaLead.js).
const ROLES_HISTORIAL_LEAD = [...ROLES_LEADS_GLOBALES];

/** ¿Este usuario solo puede ver los leads que tiene asignados? */
const soloSusLeads = (user) => user?.rol_codigo === ROL_VENDEDORA;

/** Fragmento Prisma que acota la consulta de leads al usuario (o {} si ve todo). */
const leadAlcanceWhere = (user) => (soloSusLeads(user) ? { id_vendedor: user.id } : {});

/** ¿El usuario puede ver/operar este lead concreto? */
const puedeVerLead = (user, lead) => !soloSusLeads(user) || (!!lead && lead.id_vendedor === user.id);

module.exports = {
  ROL_VENDEDORA,
  ROL_CENTRAL_VENTAS,
  ROLES_LEADS_GLOBALES,
  ROLES_ALTA_LEAD,
  ROLES_LECTURA_LEAD,
  ROLES_EDICION_LEAD,
  ROLES_ESTADO_LEAD,
  ROLES_GESTION_LEAD,
  ROLES_CONVERSION_LEAD,
  ROLES_ASIGNABLES_LEAD,
  ROLES_HISTORIAL_LEAD,
  soloSusLeads,
  leadAlcanceWhere,
  puedeVerLead
};
