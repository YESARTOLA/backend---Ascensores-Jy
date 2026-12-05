-- ELIMINACIÓN LÓGICA DE USUARIOS
-- =====================================================================
-- Solo el Super Admin elimina un usuario. La fila NO se borra: sus registros
-- (servicios, cobros, auditoría, leads, recordatorios…) siguen apuntando a él y
-- mostrando su nombre en los reportes. El usuario eliminado queda con
-- estado = 0 y esta marca: no puede iniciar sesión, su sesión abierta se corta
-- y deja de aparecer en la gestión de usuarios y en los selectores.
-- NULL = no eliminado (un estado = 0 sin marca es solo "Inactivo").
ALTER TABLE "tbl_usuarios" ADD COLUMN "fecha_eliminacion" TIMESTAMPTZ(6);
