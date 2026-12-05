const prisma = require('../config/prisma');
const { paginar, nulosAlFinal } = require('../utils/paginacion');
const { registrarAuditoria } = require('../utils/auditoria');
const {
  SERVICIOS_PROVEEDOR, ErrorProveedor, normalizarServicios, datosProveedor
} = require('../utils/proveedores');

const INCLUDE_PROVEEDOR = {
  ubigeo: { select: { codigo: true, departamento: true, provincia: true, distrito: true } }
};

// Claves = `campo` de cada <ThOrden> en pages/Proveedores.jsx. Las columnas
// que salen de la relación con ubigeo (que puede faltar) y la lista de
// servicios se ordenan en memoria para que los vacíos queden al final.
const ORDENES_PROVEEDORES = {
  razon_social: dir => ({ razon_social: nulosAlFinal(dir) }),
  nombre: dir => ({ nombre: nulosAlFinal(dir) }),
  documento: dir => ({ numero_documento: nulosAlFinal(dir) }),
  servicios: { select: { servicios: true }, valor: p => (p.servicios || []).join(', ') },
  producto: dir => ({ producto: nulosAlFinal(dir) }),
  direccion: dir => ({ direccion: nulosAlFinal(dir) }),
  distrito: { select: { ubigeo: { select: { distrito: true } } }, valor: p => p.ubigeo?.distrito },
  provincia: { select: { ubigeo: { select: { provincia: true } } }, valor: p => p.ubigeo?.provincia },
  telefono: dir => ({ telefono: nulosAlFinal(dir) }),
  registrado: dir => ({ date_time_registration: nulosAlFinal(dir) })
};

// Orden por defecto: alfabético, como un directorio.
const ORDEN_POR_DEFECTO = [
  { razon_social: { sort: 'asc', nulls: 'last' } },
  { nombre: { sort: 'asc', nulls: 'last' } },
  { id: 'asc' }
];

/** Ids de proveedores activos con algún servicio que contenga el texto. */
async function idsPorTextoEnServicios(q) {
  const filas = await prisma.$queryRaw`
    SELECT id FROM tbl_proveedores
    WHERE estado = 1 AND array_to_string(servicios, ' ') ILIKE ${'%' + q + '%'}`;
  return filas.map(f => f.id);
}

const listar = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const { servicio, provincia, codigo_ubigeo } = req.query;
    const where = { estado: 1 };
    if (servicio) {
      const [canonico] = normalizarServicios([servicio]);
      if (canonico) where.servicios = { has: canonico };
    }
    if (codigo_ubigeo) where.codigo_ubigeo = String(codigo_ubigeo);
    else if (provincia) where.ubigeo = { is: { provincia: String(provincia) } };
    if (q) {
      const contiene = { contains: q, mode: 'insensitive' };
      const idsServicio = await idsPorTextoEnServicios(q);
      where.OR = [
        { razon_social: contiene },
        { nombre: contiene },
        { numero_documento: contiene },
        { producto: contiene },
        { direccion: contiene },
        { telefono: contiene },
        { ubigeo: { is: { distrito: contiene } } },
        { ubigeo: { is: { provincia: contiene } } },
        ...(idsServicio.length ? [{ id: { in: idsServicio } }] : [])
      ];
    }
    const result = await paginar(
      prisma.tbl_proveedores,
      { where, orderBy: ORDEN_POR_DEFECTO, include: INCLUDE_PROVEEDOR },
      req.query,
      { ordenes: ORDENES_PROVEEDORES }
    );
    res.json(result);
  } catch (err) {
    console.error('[proveedores.listar]', err);
    res.status(500).json({ error: 'Error al listar proveedores' });
  }
};

/**
 * Servicios para el filtro y las sugerencias del formulario: el catálogo base
 * más los que se hayan escrito a mano en proveedores activos.
 */
const servicios = async (_req, res) => {
  try {
    const usados = await prisma.$queryRaw`
      SELECT DISTINCT unnest(servicios) AS servicio FROM tbl_proveedores WHERE estado = 1`;
    const extra = usados
      .map(u => u.servicio)
      .filter(s => s && !SERVICIOS_PROVEEDOR.includes(s))
      .sort((a, b) => a.localeCompare(b, 'es'));
    res.json({ data: [...SERVICIOS_PROVEEDOR, ...extra] });
  } catch (err) {
    console.error('[proveedores.servicios]', err);
    res.status(500).json({ error: 'Error al listar servicios de proveedores' });
  }
};

/**
 * Valida lo que necesita la base: el ubigeo existe y el RUC/DNI no lo tiene
 * otro proveedor activo. Devuelve un mensaje de error o null.
 */
async function errorDeConsistencia(datos, idActual = null) {
  if (datos.codigo_ubigeo) {
    const ubigeo = await prisma.tbl_ubigeo_peru.findUnique({ where: { codigo: datos.codigo_ubigeo } });
    if (!ubigeo) return 'El distrito elegido no existe en el catálogo de ubigeo.';
  }
  if (datos.numero_documento) {
    const otro = await prisma.tbl_proveedores.findFirst({
      where: {
        estado: 1,
        numero_documento: datos.numero_documento,
        ...(idActual ? { id: { not: idActual } } : {})
      },
      select: { razon_social: true, nombre: true }
    });
    if (otro) return `Ya existe un proveedor con ese RUC/DNI: ${otro.razon_social || otro.nombre}.`;
  }
  return null;
}

const crear = async (req, res) => {
  try {
    const datos = datosProveedor(req.body);
    const error = await errorDeConsistencia(datos);
    if (error) return res.status(400).json({ error });
    const proveedor = await prisma.tbl_proveedores.create({
      data: { ...datos, user_id_registration: req.user.id },
      include: INCLUDE_PROVEEDOR
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_proveedores', id_entidad: proveedor.id,
      accion: 'CREATE', valor_nuevo: proveedor, ip: req.ip
    });
    res.status(201).json({ data: proveedor });
  } catch (err) {
    if (err instanceof ErrorProveedor) return res.status(400).json({ error: err.message });
    console.error('[proveedores.crear]', err);
    res.status(500).json({ error: 'Error al registrar el proveedor' });
  }
};

const actualizar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const previo = await prisma.tbl_proveedores.findFirst({ where: { id, estado: 1 } });
    if (!previo) return res.status(404).json({ error: 'Proveedor no encontrado' });
    const datos = datosProveedor(req.body);
    const error = await errorDeConsistencia(datos, id);
    if (error) return res.status(400).json({ error });
    const proveedor = await prisma.tbl_proveedores.update({
      where: { id },
      data: { ...datos, user_id_modification: req.user.id, date_time_modification: new Date() },
      include: INCLUDE_PROVEEDOR
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_proveedores', id_entidad: id,
      accion: 'UPDATE', valor_anterior: previo, valor_nuevo: proveedor, ip: req.ip
    });
    res.json({ data: proveedor });
  } catch (err) {
    if (err instanceof ErrorProveedor) return res.status(400).json({ error: err.message });
    console.error('[proveedores.actualizar]', err);
    res.status(500).json({ error: 'Error al actualizar el proveedor' });
  }
};

// Baja lógica, como en el resto del sistema.
const eliminar = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const previo = await prisma.tbl_proveedores.findFirst({ where: { id, estado: 1 } });
    if (!previo) return res.status(404).json({ error: 'Proveedor no encontrado' });
    await prisma.tbl_proveedores.update({
      where: { id },
      data: { estado: 0, user_id_modification: req.user.id, date_time_modification: new Date() }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_proveedores', id_entidad: id,
      accion: 'DELETE', valor_anterior: previo, ip: req.ip
    });
    res.json({ data: { id } });
  } catch (err) {
    console.error('[proveedores.eliminar]', err);
    res.status(500).json({ error: 'Error al eliminar el proveedor' });
  }
};

module.exports = { listar, servicios, crear, actualizar, eliminar };
