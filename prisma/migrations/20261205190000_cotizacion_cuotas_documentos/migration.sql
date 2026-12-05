-- DOCUMENTACIÓN POR CUOTA DE LAS COTIZACIONES DE PROYECTOS
-- =====================================================================
-- Las cotizaciones de proyectos anteriores se aprueban en el sistema con sus
-- pagos ya hechos. Cada cuota guarda su propia documentación: factura,
-- constancia de pago, detracción y un documento adicional (un archivo por tipo
-- y cuota; catálogo en utils/documentosCuotaCotizacion.js).
--
-- Tabla propia (no tbl_cotizaciones_archivos) porque esa documentación vive
-- SOLO en Cotizaciones: el detalle del proyecto muestra los adjuntos de la
-- cotización y estos documentos no deben aparecer allí ni copiarse al aprobar.
-- Se liga al número de cuota del plan, no a una versión.
--
-- Tabla nueva, sin backfill.

-- CreateTable
CREATE TABLE "tbl_cotizaciones_cuotas_documentos" (
    "id" SERIAL NOT NULL,
    "id_cotizacion" INTEGER NOT NULL,
    "numero_cuota" INTEGER NOT NULL,
    "tipo" VARCHAR(30) NOT NULL,
    "id_archivo" INTEGER NOT NULL,
    "estado" INTEGER NOT NULL DEFAULT 1,
    "user_id_registration" INTEGER,
    "date_time_registration" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
    "user_id_modification" INTEGER,
    "date_time_modification" TIMESTAMPTZ(6),

    CONSTRAINT "tbl_cotizaciones_cuotas_documentos_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tbl_cotizaciones_cuotas_documentos_id_cotizacion_numero_cuo_idx" ON "tbl_cotizaciones_cuotas_documentos"("id_cotizacion", "numero_cuota");

-- AddForeignKey
ALTER TABLE "tbl_cotizaciones_cuotas_documentos" ADD CONSTRAINT "tbl_cotizaciones_cuotas_documentos_id_cotizacion_fkey" FOREIGN KEY ("id_cotizacion") REFERENCES "tbl_cotizaciones"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_cotizaciones_cuotas_documentos" ADD CONSTRAINT "tbl_cotizaciones_cuotas_documentos_id_archivo_fkey" FOREIGN KEY ("id_archivo") REFERENCES "tbl_archivos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
