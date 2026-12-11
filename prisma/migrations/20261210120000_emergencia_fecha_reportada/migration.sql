-- FECHA REPORTADA DE LA EMERGENCIA
-- =====================================================================
-- `tbl_emergencias.fecha_reporte` pasa a ser la «Fecha y hora reportada»:
-- cuándo avisó el cliente, que se elige en el formulario (antes se llenaba
-- sola con el momento del registro). La fecha de registro sigue en
-- `date_time_registration`.
--
-- Hasta ahora, al registrar una emergencia después del aviso, el equipo
-- anotaba el día del aviso como PRIMER DÍA PROGRAMADO del servicio. Para las
-- emergencias ya registradas se toma ese día (con la hora programada, que por
-- defecto era la del registro) como fecha reportada, SOLO si cae en un día
-- anterior al del registro (hora de Lima). Si es el mismo día o posterior
-- (programación real hacia adelante), se conserva el momento del registro.
UPDATE "tbl_emergencias" e
SET "fecha_reporte" = (
    p.dia
    + COALESCE(substring(p.hora from '^(?:[01]?[0-9]|2[0-3]):[0-5][0-9]')::time, time '00:00')
  ) AT TIME ZONE 'America/Lima'
FROM (
  SELECT
    s."id",
    s."hora_programada" AS hora,
    COALESCE(
      (SELECT MIN(d."fecha") FROM "tbl_servicios_dias" d WHERE d."id_servicio" = s."id" AND d."estado" = 1),
      s."fecha_programada"
    ) AS dia
  FROM "tbl_servicios_proyectos" s
) p
WHERE p."id" = e."id_servicio"
  AND p.dia IS NOT NULL
  AND p.dia < (e."fecha_reporte" AT TIME ZONE 'America/Lima')::date;
