-- ELIMINACIÓN LÓGICA DE TÉCNICOS
-- =====================================================================
-- Solo el Super Admin elimina un técnico; si tiene un usuario vinculado, ese
-- usuario se elimina en la misma operación (misma regla que
-- 20261205160000_usuario_fecha_eliminacion). La ficha NO se borra: sus
-- asignaciones, evidencias, guías y reportes siguen mostrando su nombre. El
-- técnico eliminado queda con estado = 0 y esta marca, y deja de listarse y de
-- ofrecerse en los selectores. NULL = no eliminado.
ALTER TABLE "tbl_tecnicos" ADD COLUMN "fecha_eliminacion" TIMESTAMPTZ(6);
