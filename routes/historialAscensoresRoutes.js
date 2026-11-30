const express = require('express');
const router = express.Router();
const verificarToken = require('../middleware/authMiddleware');
const { permitirRoles } = require('../middleware/rbacMiddleware');
const { ROLES_HISTORIAL } = require('../utils/historialAscensores');
const c = require('../controllers/historialAscensoresController');

router.use(verificarToken);
// Los mismos roles que tienen el módulo Historial en el menú.
router.use(permitirRoles(...ROLES_HISTORIAL));

router.get('/resumen', c.resumen);
router.get('/ascensores', c.ascensores);
router.get('/', c.listar);

module.exports = router;
