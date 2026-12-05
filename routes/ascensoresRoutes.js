const express = require('express');
const router = express.Router();
const verificarToken = require('../middleware/authMiddleware');
const { permitirRoles, soloFinanzas } = require('../middleware/rbacMiddleware');
const c = require('../controllers/ascensoresController');

router.use(verificarToken);

router.get('/', c.listar);
// Antes de '/:id' para que 'exportar' no se interprete como un id.
// El Coordinador consulta el módulo pero no exporta el listado (Excel/PDF).
router.get('/exportar', permitirRoles('super_admin', 'admin', 'contabilidad'), c.exportar);
router.get('/:id', c.obtener);
router.get('/:id/historial', c.historial);
// Alta de ascensores: el Coordinador ya no registra nuevos (sí edita los
// existentes). La Vendedora sigue pudiendo crearlo desde la conversión de su
// lead (wizard cliente → edificio → ascensor de pages/Leads.jsx).
router.post('/', permitirRoles('super_admin', 'admin', 'vendedora'), c.crear);
router.put('/:id', permitirRoles('super_admin', 'admin', 'coordinador'), c.actualizar);
// Precio de UN subtipo, sin tocar el resto del catálogo del ascensor. Se edita
// inline desde el modal de plan de mantenimiento, y solo lo hacen los roles con
// visibilidad financiera: el Coordinador no ve precios, así que tampoco los fija.
router.put('/:id/precios', soloFinanzas, c.guardarPrecio);
router.patch('/:id/estado', permitirRoles('super_admin', 'admin'), c.cambiarEstado);
// Eliminar en cascada (más que marcar como Inactivo) y su vista previa:
// exclusivo del Super Admin, igual que eliminar un edificio.
router.get('/:id/impacto-eliminacion', permitirRoles('super_admin'), c.impactoEliminacion);
router.delete('/:id', permitirRoles('super_admin'), c.eliminar);

module.exports = router;
