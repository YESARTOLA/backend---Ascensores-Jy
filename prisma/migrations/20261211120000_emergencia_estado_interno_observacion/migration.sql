-- «Estado interno» de emergencias (columna nivel_urgencia, solo informativo):
-- la opción «En seguimiento» se reemplaza por «Observación» (11/12/2026, pedido
-- de la usuaria). Las emergencias que la tenían pasan a la nueva, que además es
-- el valor con que nace toda emergencia (utils/urgenciaAtencion.js).
-- Solo datos: no cambia la estructura. Los correctivos no usan este valor.
UPDATE "tbl_emergencias"
SET "nivel_urgencia" = 'observacion'
WHERE "nivel_urgencia" = 'en_seguimiento';
