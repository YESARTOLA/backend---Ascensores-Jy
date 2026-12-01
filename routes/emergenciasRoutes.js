const express = require('express');
const router = express.Router();
const verificarToken = require('../middleware/authMiddleware');
const { permitirRoles } = require('../middleware/rbacMiddleware');
const { requiereAlcance } = require('../utils/alcanceUsuario');
const { ROLES_GESTION: ROLES_ADJUNTOS } = require('../utils/adjuntosEmergencia');
const { ROLES_EDICION_EMERGENCIA } = require('../utils/registrosTecnico');
const c = require('../controllers/emergenciasController');

router.use(verificarToken);
// Módulo de dominio Servicios: bloqueado para usuarios cuyo ámbito sea solo Proyectos.
router.use(requiereAlcance('servicio'));

router.get('/', c.listar);
// Opciones del filtro «Técnico» (antes de '/:id' para que no se lea como id).
router.get('/tecnicos', c.listarTecnicos);

// Adjuntos de contexto. Declarados ANTES de '/:id' para que Express no capture
// "archivos" como un id.
//
// El GET NO lleva permitirRoles a propósito: el destinatario de estas fotos y
// videos es el TÉCNICO asignado, así que restringirlo a los roles de gestión
// vaciaría la funcionalidad. El acceso se acota en el controlador con la misma
// visibilidad del listado (un técnico solo alcanza sus emergencias asignadas).
router.get('/:id/archivos', c.listarArchivos);
router.post('/:id/archivos', permitirRoles(...ROLES_ADJUNTOS), c.agregarArchivos);
router.delete('/:id/archivos/:idVinculo', permitirRoles(...ROLES_ADJUNTOS), c.eliminarArchivo);

// Historial de cambios: abierto a quien ve la emergencia (el controlador aplica
// la visibilidad del listado).
router.get('/:id/historial', c.historial);

// Editar: cualquier rol del módulo, en cualquier estado salvo cancelada (ver
// utils/registrosTecnico.js, «EMERGENCIAS: edición abierta»). Crear sigue siendo
// de los roles de gestión.
router.get('/:id', permitirRoles(...ROLES_EDICION_EMERGENCIA), c.obtener);
router.post('/', permitirRoles('super_admin', 'admin', 'coordinador'), c.crear);
router.put('/:id', permitirRoles(...ROLES_EDICION_EMERGENCIA), c.actualizar);
// Urgencia informativa: se cambia sola y en cualquier estado (utils/urgenciaAtencion.js).
router.patch('/:id/urgencia', permitirRoles(...ROLES_EDICION_EMERGENCIA), c.cambiarUrgencia);
router.delete('/:id', permitirRoles('super_admin'), c.eliminar);

module.exports = router;
