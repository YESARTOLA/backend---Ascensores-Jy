const express = require('express');
const router = express.Router();
const verificarToken = require('../middleware/authMiddleware');
const { permitirRoles } = require('../middleware/rbacMiddleware');
const c = require('../controllers/tecnicosController');

router.use(verificarToken);

router.get('/', c.listar);
// Vista previa de la eliminación: mismo alcance que la eliminación.
router.get('/:id/impacto-eliminacion', permitirRoles('super_admin'), c.impactoEliminacion);
router.get('/:id', c.obtener);
router.post('/', permitirRoles('super_admin', 'admin'), c.crear);
router.put('/:id', permitirRoles('super_admin', 'admin'), c.actualizar);
router.patch('/:id/estado', permitirRoles('super_admin', 'admin'), c.cambiarEstado);
// Eliminación lógica, en cadena con su usuario vinculado: solo el Super Admin
// (misma regla que DELETE /usuarios/:id).
router.delete('/:id', permitirRoles('super_admin'), c.eliminar);

module.exports = router;
