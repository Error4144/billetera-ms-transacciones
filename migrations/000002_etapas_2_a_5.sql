-- Ajustes para presupuestos, compromisos, ahorro y Kafka (etapas 2 a 5).
-- Alinea los límites de texto con las reglas del frontend.

ALTER TABLE compromisos DROP CONSTRAINT compromisos_nombre_check,
    ADD CONSTRAINT compromisos_nombre_check CHECK (char_length(nombre) BETWEEN 1 AND 120 AND nombre = btrim(nombre));

ALTER TABLE metas_ahorro DROP CONSTRAINT metas_ahorro_nombre_check,
    ADD CONSTRAINT metas_ahorro_nombre_check CHECK (char_length(nombre) BETWEEN 1 AND 90 AND nombre = btrim(nombre)),
    DROP CONSTRAINT metas_ahorro_descripcion_check,
    ADD CONSTRAINT metas_ahorro_descripcion_check CHECK (char_length(descripcion) <= 500),
    DROP CONSTRAINT metas_ahorro_icono_check,
    ADD CONSTRAINT metas_ahorro_icono_check CHECK (icono IN ('emergencia', 'tecnologia', 'viajes', 'educacion',
        'vivienda', 'vehiculo', 'salud', 'compras', 'personal')),
    ALTER COLUMN fecha_objetivo DROP NOT NULL;

ALTER TABLE operaciones_ahorro DROP CONSTRAINT operaciones_ahorro_descripcion_check,
    ADD CONSTRAINT operaciones_ahorro_descripcion_check CHECK (char_length(descripcion) <= 500);

CREATE INDEX metas_usuario_idx ON metas_ahorro (usuario_id, creado_en);

-- Último aviso de presupuesto enviado a Notificaciones, para no repetirlo.
ALTER TABLE presupuestos ADD COLUMN ultimo_aviso TEXT NOT NULL DEFAULT 'ninguno'
    CHECK (ultimo_aviso IN ('ninguno', 'umbral', 'limite', 'excedido'));

-- Eventos de Kafka ya procesados (Kafka puede entregar el mismo evento dos veces).
CREATE TABLE eventos_recibidos (
    evento_id UUID PRIMARY KEY,
    topico TEXT NOT NULL,
    tipo TEXT NOT NULL,
    usuario_id UUID,
    recibido_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Gasto de una categoría en un mes, contando solo hasta p_hasta (hoy).
CREATE FUNCTION gastado_en(p_usuario UUID, p_categoria UUID, p_periodo TEXT, p_hasta DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(sum(monto), 0)::BIGINT FROM movimientos
    WHERE usuario_id = p_usuario AND categoria_id = p_categoria AND tipo = 'gasto'
      AND fecha >= to_date(p_periodo || '-01', 'YYYY-MM-DD')
      AND fecha < to_date(p_periodo || '-01', 'YYYY-MM-DD') + INTERVAL '1 month'
      AND fecha <= p_hasta
$$;

-- Reservado para una meta (opcionalmente en una cuenta) al cierre de un día.
CREATE FUNCTION reservado_meta(p_meta UUID, p_cuenta UUID, p_dia DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(sum(CASE tipo WHEN 'aporte' THEN monto ELSE -monto END), 0)::BIGINT
    FROM operaciones_ahorro
    WHERE meta_id = p_meta AND (p_cuenta IS NULL OR cuenta_id = p_cuenta) AND fecha <= p_dia
$$;
