-- DETRACCIÓN DE LOS ABONOS
-- =====================================================================
-- Al registrar un abono, Contabilidad indica el PORCENTAJE de detracción que
-- el cliente descuenta de ese abono. El abono se sigue imputando al cobro por
-- su monto completo; la detracción es la parte que el cliente no transfiere a
-- la cuenta de la empresa sino que deposita aparte (cuenta de detracciones del
-- Banco de la Nación), muchas veces después del abono. Por eso se controla por
-- separado: lo que va a ser de detracción queda en el abono y sus depósitos en
-- una tabla propia. Regla única en utils/detraccion.js.
--
-- Columnas nuevas con valor por defecto y tabla nueva, sin backfill: los
-- abonos existentes quedan "sin detracción".

-- AlterTable
ALTER TABLE "tbl_pagos" ADD COLUMN "porcentaje_detraccion" DECIMAL(5,2),
ADD COLUMN "monto_detraccion" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "tbl_pagos_detracciones" (
    "id" SERIAL NOT NULL,
    "id_pago" INTEGER NOT NULL,
    "monto" DECIMAL(12,2) NOT NULL,
    "fecha_pago" DATE NOT NULL,
    "numero_constancia" VARCHAR(60),
    "id_cuenta_bancaria" INTEGER,
    "id_archivo_constancia" INTEGER,
    "observaciones" TEXT,
    "registrado_por" INTEGER,
    "estado" INTEGER NOT NULL DEFAULT 1,
    "user_id_registration" INTEGER,
    "date_time_registration" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
    "user_id_modification" INTEGER,
    "date_time_modification" TIMESTAMPTZ(6),

    CONSTRAINT "tbl_pagos_detracciones_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tbl_pagos_detracciones_id_pago_idx" ON "tbl_pagos_detracciones"("id_pago");

-- AddForeignKey
ALTER TABLE "tbl_pagos_detracciones" ADD CONSTRAINT "tbl_pagos_detracciones_id_pago_fkey" FOREIGN KEY ("id_pago") REFERENCES "tbl_pagos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_pagos_detracciones" ADD CONSTRAINT "tbl_pagos_detracciones_id_cuenta_bancaria_fkey" FOREIGN KEY ("id_cuenta_bancaria") REFERENCES "tbl_cuentas_bancarias"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_pagos_detracciones" ADD CONSTRAINT "tbl_pagos_detracciones_id_archivo_constancia_fkey" FOREIGN KEY ("id_archivo_constancia") REFERENCES "tbl_archivos"("id") ON DELETE SET NULL ON UPDATE CASCADE;
