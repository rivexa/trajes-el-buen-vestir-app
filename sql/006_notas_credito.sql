-- Notas de Crédito electrónicas (codDoc 04) para anulación de facturas autorizadas por el SRI.
-- Ejecutar en Supabase → SQL Editor, luego Reload schema del API.

CREATE TABLE IF NOT EXISTS public.notas_credito (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factura_id uuid NOT NULL REFERENCES public.facturas (id) ON DELETE RESTRICT,
    cliente_id uuid NOT NULL REFERENCES public.clientes (id) ON DELETE RESTRICT,
    secuencial_local serial NOT NULL,
    numero_nota_credito_sri text,
    clave_acceso_sri text,
    motivo text NOT NULL,
    subtotal numeric(12, 2) NOT NULL DEFAULT 0,
    total numeric(12, 2) NOT NULL DEFAULT 0,
    estado_sri text NOT NULL DEFAULT 'PROCESANDO',
    mensaje_sri text,
    xml_url text,
    fecha_emision timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notas_credito_factura_id
    ON public.notas_credito (factura_id);

CREATE INDEX IF NOT EXISTS idx_notas_credito_estado_sri
    ON public.notas_credito (estado_sri);

COMMENT ON TABLE public.notas_credito IS
    'Notas de crédito electrónicas SRI (codDoc 04) para anular facturas autorizadas.';
