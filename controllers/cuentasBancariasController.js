const prisma = require('../config/prisma');
const { registrarAuditoria } = require('../utils/auditoria');
const {
  TIPOS_CUENTA, MONEDAS, METODOS_PAGO,
  TIPOS_CUENTA_CODIGOS, MONEDAS_CODIGOS
} = require('../utils/catalogosBancarios');

const ROLES_GESTION = ['super_admin', 'admin', 'contabilidad'];

function puedeGestionar(req) {
  return ROLES_GESTION.includes(req.user.rol_codigo);
}

function validarPayload(d) {
  const nombre = String(d.nombre || '').trim();
  const banco = String(d.banco || '').trim();
  const tipo_cuenta = String(d.tipo_cuenta || '').trim();
  const moneda = String(d.moneda || '').trim();
  const numero_cuenta = String(d.numero_cuenta || '').trim();
  const titular = String(d.titular || '').trim();

  if (!nombre) return 'Nombre de la cuenta obligatorio';
  if (nombre.length > 120) return 'Nombre de la cuenta excede 120 caracteres';
  if (!banco) return 'Banco obligatorio';
  if (!tipo_cuenta) return 'Tipo de cuenta obligatorio';
  if (!TIPOS_CUENTA_CODIGOS.includes(tipo_cuenta)) {
    return `Tipo de cuenta inválido. Valores permitidos: ${TIPOS_CUENTA_CODIGOS.join(', ')}`;
  }
  if (!moneda) return 'Moneda obligatoria';
  if (!MONEDAS_CODIGOS.includes(moneda)) {
    return `Moneda inválida. Valores permitidos: ${MONEDAS_CODIGOS.join(', ')}`;
  }
  if (!numero_cuenta) return 'Número de cuenta obligatorio';
  if (!titular) return 'Titular obligatorio';
  return null;
}

/**
 * Empresas emisoras a las que pertenece la cuenta: al menos una, todas activas.
 * Una cotización solo jala las cuentas de su empresa (utils/cuentasEmpresa.js).
 * @returns {Promise<{ ids: number[] } | { error: string }>}
 */
async function validarEmpresas(valor) {
  const ids = Array.isArray(valor)
    ? [...new Set(valor.map(Number).filter(n => Number.isInteger(n) && n > 0))]
    : [];
  if (ids.length === 0) return { error: 'Elige al menos una empresa emisora para la cuenta' };
  const activas = await prisma.tbl_empresas_emisoras.count({ where: { id: { in: ids }, estado: 1 } });
  if (activas !== ids.length) return { error: 'Una de las empresas elegidas no existe o fue eliminada' };
  return { ids };
}

const INCLUDE_EMPRESAS = {
  empresas: {
    include: { empresa_emisora: { select: { id: true, razon_social: true, ruc: true, estado: true } } },
    orderBy: { id_empresa_emisora: 'asc' }
  }
};

// Forma de respuesta: `ids_empresas` trae todas las vinculadas (también las
// eliminadas, cuyas cotizaciones siguen usando la cuenta) y `empresas` solo las
// activas, que son las que se muestran y editan en Configuración.
function conEmpresas({ empresas = [], ...cuenta }) {
  return {
    ...cuenta,
    ids_empresas: empresas.map(v => v.id_empresa_emisora),
    empresas: empresas
      .map(v => v.empresa_emisora)
      .filter(e => e && e.estado === 1)
      .map(({ estado: _estado, ...e }) => e)
  };
}

/**
 * Lista cuentas bancarias activas con sus empresas emisoras. Solo roles de
 * finanzas (ver rutas): Configuración, cotizaciones y registro de pagos.
 */
const listar = async (_req, res) => {
  try {
    const cuentas = await prisma.tbl_cuentas_bancarias.findMany({
      where: { estado: 1 },
      orderBy: [{ orden: 'asc' }, { id: 'asc' }],
      include: INCLUDE_EMPRESAS
    });
    res.json({ data: cuentas.map(conEmpresas) });
  } catch (err) {
    console.error('[cuentasBancarias.listar]', err);
    res.status(500).json({ error: 'Error al listar cuentas bancarias' });
  }
};

const catalogos = (_req, res) => {
  res.json({ data: { tipos_cuenta: TIPOS_CUENTA, monedas: MONEDAS, metodos_pago: METODOS_PAGO } });
};

const crear = async (req, res) => {
  try {
    if (!puedeGestionar(req)) return res.status(403).json({ error: 'No autorizado' });
    const err = validarPayload(req.body);
    if (err) return res.status(400).json({ error: err });
    const empresas = await validarEmpresas(req.body.ids_empresas);
    if (empresas.error) return res.status(400).json({ error: empresas.error });

    const orden = Number.isFinite(Number(req.body.orden)) ? Number(req.body.orden) : 0;
    const creada = await prisma.tbl_cuentas_bancarias.create({
      data: {
        nombre: String(req.body.nombre).trim(),
        banco: String(req.body.banco).trim(),
        tipo_cuenta: String(req.body.tipo_cuenta).trim(),
        moneda: String(req.body.moneda).trim(),
        numero_cuenta: String(req.body.numero_cuenta).trim(),
        cci: req.body.cci ? String(req.body.cci).trim() : null,
        titular: String(req.body.titular).trim(),
        orden,
        user_id_registration: req.user.id,
        empresas: {
          create: empresas.ids.map(idEmpresa => ({ id_empresa_emisora: idEmpresa, user_id_registration: req.user.id }))
        }
      },
      include: INCLUDE_EMPRESAS
    });
    const cuenta = conEmpresas(creada);
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_cuentas_bancarias', id_entidad: cuenta.id,
      accion: 'CREATE', valor_nuevo: cuenta, ip: req.ip
    });
    res.status(201).json({ data: cuenta });
  } catch (err) {
    console.error('[cuentasBancarias.crear]', err);
    res.status(500).json({ error: 'Error al crear cuenta bancaria' });
  }
};

const actualizar = async (req, res) => {
  try {
    if (!puedeGestionar(req)) return res.status(403).json({ error: 'No autorizado' });
    const id = Number(req.params.id);
    const previoCrudo = await prisma.tbl_cuentas_bancarias.findUnique({ where: { id }, include: INCLUDE_EMPRESAS });
    if (!previoCrudo) return res.status(404).json({ error: 'Cuenta no encontrada' });
    const previo = conEmpresas(previoCrudo);

    const err = validarPayload({ ...previo, ...req.body });
    if (err) return res.status(400).json({ error: err });
    // Empresas: solo se tocan si llegan.
    const enviaEmpresas = req.body.ids_empresas !== undefined;
    const empresas = enviaEmpresas ? await validarEmpresas(req.body.ids_empresas) : null;
    if (empresas?.error) return res.status(400).json({ error: empresas.error });

    const cuenta = await prisma.$transaction(async (tx) => {
      if (enviaEmpresas) {
        // Se reemplazan los vínculos con empresas activas; los de empresas ya
        // eliminadas se conservan (sus cotizaciones siguen imprimiendo la cuenta).
        await tx.tbl_cuentas_bancarias_empresas.deleteMany({
          where: { id_cuenta_bancaria: id, empresa_emisora: { estado: 1 } }
        });
        await tx.tbl_cuentas_bancarias_empresas.createMany({
          data: empresas.ids.map(idEmpresa => ({
            id_cuenta_bancaria: id, id_empresa_emisora: idEmpresa, user_id_registration: req.user.id
          })),
          skipDuplicates: true
        });
      }
      return conEmpresas(await tx.tbl_cuentas_bancarias.update({
        where: { id },
        include: INCLUDE_EMPRESAS,
        data: {
          nombre: req.body.nombre !== undefined ? String(req.body.nombre).trim() : previo.nombre,
          banco: req.body.banco !== undefined ? String(req.body.banco).trim() : previo.banco,
          tipo_cuenta: req.body.tipo_cuenta !== undefined ? String(req.body.tipo_cuenta).trim() : previo.tipo_cuenta,
          moneda: req.body.moneda !== undefined ? String(req.body.moneda).trim() : previo.moneda,
          numero_cuenta: req.body.numero_cuenta !== undefined ? String(req.body.numero_cuenta).trim() : previo.numero_cuenta,
          cci: req.body.cci !== undefined ? (req.body.cci ? String(req.body.cci).trim() : null) : previo.cci,
          titular: req.body.titular !== undefined ? String(req.body.titular).trim() : previo.titular,
          orden: req.body.orden !== undefined && Number.isFinite(Number(req.body.orden))
            ? Number(req.body.orden) : previo.orden,
          user_id_modification: req.user.id,
          date_time_modification: new Date()
        }
      }));
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_cuentas_bancarias', id_entidad: id,
      accion: 'UPDATE', valor_anterior: previo, valor_nuevo: cuenta, ip: req.ip
    });
    res.json({ data: cuenta });
  } catch (err) {
    console.error('[cuentasBancarias.actualizar]', err);
    res.status(500).json({ error: 'Error al actualizar cuenta bancaria' });
  }
};

/**
 * Soft-delete: estado = 0. La cuenta deja de aparecer en el listado y en
 * los PDFs futuros, pero queda el rastro auditado.
 */
const eliminar = async (req, res) => {
  try {
    if (!puedeGestionar(req)) return res.status(403).json({ error: 'No autorizado' });
    const id = Number(req.params.id);
    const previo = await prisma.tbl_cuentas_bancarias.findUnique({ where: { id } });
    if (!previo) return res.status(404).json({ error: 'Cuenta no encontrada' });
    const cuenta = await prisma.tbl_cuentas_bancarias.update({
      where: { id },
      data: { estado: 0, user_id_modification: req.user.id, date_time_modification: new Date() }
    });
    await registrarAuditoria({
      id_usuario: req.user.id, entidad: 'tbl_cuentas_bancarias', id_entidad: id,
      accion: 'DELETE', valor_anterior: previo, valor_nuevo: cuenta, ip: req.ip
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('[cuentasBancarias.eliminar]', err);
    res.status(500).json({ error: 'Error al eliminar cuenta bancaria' });
  }
};

module.exports = { listar, catalogos, crear, actualizar, eliminar };
