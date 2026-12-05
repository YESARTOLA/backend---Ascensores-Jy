const express = require('express');
const router = express.Router();
const verificarToken = require('../middleware/authMiddleware');
const { permitirRoles } = require('../middleware/rbacMiddleware');
const c = require('../controllers/proveedoresController');

// Registro de proveedores: los mismos roles que lo ven en el menú. Sirve a
// Servicios y a Proyectos, así que no depende del ámbito del usuario.
router.use(verificarToken);
router.use(permitirRoles('super_admin', 'admin', 'coordinador'));

router.get('/', c.listar);
router.get('/servicios', c.servicios);
router.post('/', c.crear);
router.put('/:id', c.actualizar);
router.delete('/:id', permitirRoles('super_admin', 'admin'), c.eliminar);

module.exports = router;
