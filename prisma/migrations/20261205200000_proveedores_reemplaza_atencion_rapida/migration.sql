-- =====================================================================
-- PROVEEDORES (reemplaza al módulo «Atención rápida»)
-- =====================================================================
-- El módulo Atención rápida no se usaba y sus datos no eran relevantes: se
-- eliminan su tabla y TODOS sus registros (también sus filas de auditoría) y,
-- en su lugar, se crea el registro de proveedores.
--
-- Lo que NO se toca: los servicios que en su momento se generaron desde una
-- atención rápida viven en tbl_servicios_proyectos (y sus emergencias,
-- correctivos, cobros…) y no dependen de esta tabla; tampoco los subtipos de
-- servicio con modulo_asociado = 'atencion_rapida', que siguen siendo una
-- clasificación válida de servicios.

-- 1) Limpieza de Atención rápida -----------------------------------------
DELETE FROM "tbl_auditoria" WHERE "entidad" = 'tbl_atenciones_rapidas';

DROP TABLE IF EXISTS "tbl_atenciones_rapidas";

-- Los permisos del catálogo pasan a ser los de Proveedores: se conservan sus
-- asignaciones por rol (el Coordinador tenía ver/crear/editar).
UPDATE "tbl_permisos"
SET "codigo" = replace("codigo", 'atenciones_rapidas.', 'proveedores.'),
    "nombre" = replace("nombre", 'Atención rápida', 'Proveedores'),
    "recurso" = 'proveedores',
    "date_time_modification" = CURRENT_TIMESTAMP
WHERE "recurso" = 'atenciones_rapidas'
  AND NOT EXISTS (SELECT 1 FROM "tbl_permisos" p WHERE p."recurso" = 'proveedores');

-- 2) Proveedores ----------------------------------------------------------
-- CreateTable
CREATE TABLE "tbl_proveedores" (
    "id" SERIAL NOT NULL,
    "razon_social" VARCHAR(200),
    "nombre" VARCHAR(150),
    "numero_documento" VARCHAR(11),
    "servicios" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "producto" TEXT,
    "direccion" TEXT,
    "codigo_ubigeo" VARCHAR(6),
    "telefono" VARCHAR(30),
    "estado" INTEGER NOT NULL DEFAULT 1,
    "user_id_registration" INTEGER,
    "date_time_registration" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
    "user_id_modification" INTEGER,
    "date_time_modification" TIMESTAMPTZ(6),

    CONSTRAINT "tbl_proveedores_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tbl_proveedores_numero_documento_idx" ON "tbl_proveedores"("numero_documento");

-- AddForeignKey
ALTER TABLE "tbl_proveedores" ADD CONSTRAINT "tbl_proveedores_codigo_ubigeo_fkey" FOREIGN KEY ("codigo_ubigeo") REFERENCES "tbl_ubigeo_peru"("codigo") ON DELETE SET NULL ON UPDATE CASCADE;
