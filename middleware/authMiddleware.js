const jwt = require('jsonwebtoken');
const { usuarioSigueActivo } = require('../utils/usuarioActivo');

async function verificarToken(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token no proporcionado' });
  }

  const token = authHeader.split(' ')[1];

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(403).json({ error: 'Token inválido o expirado' });
  }

  // Un token válido no basta: el usuario pudo ser eliminado o desactivado
  // después de iniciar sesión (utils/usuarioActivo.js). 401 hace que el
  // frontend cierre la sesión y vuelva al login, donde ya no puede entrar.
  try {
    if (!(await usuarioSigueActivo(payload.id))) {
      return res.status(401).json({ error: 'Tu usuario ya no tiene acceso al sistema' });
    }
  } catch (err) {
    console.error('[verificarToken] No se pudo comprobar el usuario:', err.message);
    return res.status(503).json({ error: 'Servicio no disponible. Intenta de nuevo.' });
  }

  req.user = payload; // Puedes acceder desde los controladores
  next();
}

// VERSIÓN SIMULADA (para pruebas sin frontend/login)
// function verificarToken(req, res, next) {
//   req.user = { id: 1 };
//   next();
// }

module.exports = verificarToken;
