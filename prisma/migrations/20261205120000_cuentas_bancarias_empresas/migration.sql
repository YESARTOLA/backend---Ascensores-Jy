-- =====================================================================
-- CUENTAS BANCARIAS POR EMPRESA EMISORA
-- =====================================================================
-- Cada cuenta bancaria pertenece a una o más empresas emisoras. Una cotización
-- solo ofrece e imprime en su PDF las cuentas vinculadas a SU empresa emisora;
-- las de otras razones sociales no se jalan. Regla única en
-- utils/cuentasEmpresa.js.

-- CreateTable
CREATE TABLE "tbl_cuentas_bancarias_empresas" (
    "id_cuenta_bancaria" INTEGER NOT NULL,
    "id_empresa_emisora" INTEGER NOT NULL,
    "user_id_registration" INTEGER,
    "date_time_registration" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_cuentas_bancarias_empresas_pkey" PRIMARY KEY ("id_cuenta_bancaria","id_empresa_emisora")
);

-- CreateIndex
CREATE INDEX "tbl_cuentas_bancarias_empresas_id_empresa_emisora_idx" ON "tbl_cuentas_bancarias_empresas"("id_empresa_emisora");

-- AddForeignKey
ALTER TABLE "tbl_cuentas_bancarias_empresas" ADD CONSTRAINT "tbl_cuentas_bancarias_empresas_id_cuenta_bancaria_fkey" FOREIGN KEY ("id_cuenta_bancaria") REFERENCES "tbl_cuentas_bancarias"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_cuentas_bancarias_empresas" ADD CONSTRAINT "tbl_cuentas_bancarias_empresas_id_empresa_emisora_fkey" FOREIGN KEY ("id_empresa_emisora") REFERENCES "tbl_empresas_emisoras"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Vínculo inicial de las cuentas existentes: cada cuenta activa con la(s)
-- empresa(s) activa(s) cuya razón social coincide con su titular, sin contar
-- mayúsculas, espacios ni puntuación («ASCENSORES JY SAC» = «Ascensores Jy
-- S.A.C.»). Las que no coinciden con ninguna quedan sin empresa y se vinculan
-- a mano en Configuración › Empresas y cuentas.
INSERT INTO "tbl_cuentas_bancarias_empresas" ("id_cuenta_bancaria", "id_empresa_emisora")
SELECT c."id", e."id"
FROM "tbl_cuentas_bancarias" c
JOIN "tbl_empresas_emisoras" e
  ON e."estado" = 1
 AND regexp_replace(upper(e."razon_social"), '[^A-Z0-9]', '', 'g')
   = regexp_replace(upper(c."titular"), '[^A-Z0-9]', '', 'g')
WHERE c."estado" = 1;

-- Red de seguridad: si la empresa predeterminada quedó sin ninguna cuenta (su
-- razón social no coincide con ningún titular), recibe las cuentas que no se
-- vincularon a nadie, para que sus cotizaciones no se queden sin datos para
-- pago. Es lo que se imprimía hasta ahora; se depura luego en Configuración.
INSERT INTO "tbl_cuentas_bancarias_empresas" ("id_cuenta_bancaria", "id_empresa_emisora")
SELECT c."id", p."id"
FROM "tbl_cuentas_bancarias" c
CROSS JOIN (
  SELECT "id" FROM "tbl_empresas_emisoras"
  WHERE "estado" = 1
  ORDER BY "es_predeterminada" DESC, "id" ASC
  LIMIT 1
) p
WHERE c."estado" = 1
  AND NOT EXISTS (SELECT 1 FROM "tbl_cuentas_bancarias_empresas" x WHERE x."id_cuenta_bancaria" = c."id")
  AND NOT EXISTS (SELECT 1 FROM "tbl_cuentas_bancarias_empresas" x WHERE x."id_empresa_emisora" = p."id");
