-- Esquema inicial de ms-transacciones (13-B). Inspeccionar la base destino antes de aplicar.
-- UUID se generan en la aplicación. No crea bases ni roles.
-- usuario_id viene de ms-usuarios (otra base): no hay llave foránea hacia usuarios.
-- Montos en pesos CLP enteros. El saldo no se guarda: se calcula con saldo_en().
-- Las llaves (usuario_id, id) impiden mezclar datos de usuarios distintos.

CREATE TABLE usuarios_inicializados (
    usuario_id UUID PRIMARY KEY,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE categorias (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    nombre TEXT NOT NULL CHECK (char_length(nombre) BETWEEN 1 AND 60 AND nombre = btrim(nombre)),
    nombre_normalizado TEXT NOT NULL CHECK (nombre_normalizado <> ''),
    tipo TEXT NOT NULL CHECK (tipo IN ('ingreso', 'gasto')),
    icono TEXT NOT NULL CHECK (icono IN ('tag', 'food', 'transit', 'home', 'health', 'leisure', 'work', 'savings')),
    color TEXT NOT NULL CHECK (color ~ '^#[0-9A-F]{6}$'),
    descripcion TEXT NOT NULL DEFAULT '' CHECK (char_length(descripcion) <= 160),
    estado TEXT NOT NULL DEFAULT 'activa' CHECK (estado IN ('activa', 'archivada')),
    predefinida BOOLEAN NOT NULL DEFAULT false,
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT categorias_usuario_id UNIQUE (usuario_id, id),
    CONSTRAINT categorias_fechas CHECK (actualizado_en >= creado_en)
);

-- Solo una categoría activa por nombre y tipo (el nombre se compara sin tildes ni mayúsculas).
CREATE UNIQUE INDEX categorias_nombre_activo_idx
    ON categorias (usuario_id, tipo, nombre_normalizado) WHERE estado = 'activa';

CREATE TABLE cuentas (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    nombre TEXT NOT NULL CHECK (char_length(nombre) BETWEEN 1 AND 60 AND nombre = btrim(nombre)),
    tipo TEXT NOT NULL CHECK (tipo IN ('efectivo', 'corriente', 'vista', 'ahorro', 'digital', 'otra')),
    moneda TEXT NOT NULL DEFAULT 'CLP' CHECK (moneda = 'CLP'),
    saldo_inicial BIGINT NOT NULL DEFAULT 0 CHECK (saldo_inicial BETWEEN 0 AND 999999999999),
    color TEXT NOT NULL CHECK (color ~ '^#[0-9A-F]{6}$'),
    icono TEXT NOT NULL CHECK (icono IN ('efectivo', 'corriente', 'vista', 'ahorro', 'digital', 'otra')),
    descripcion TEXT NOT NULL DEFAULT '' CHECK (char_length(descripcion) <= 200),
    abierta_el DATE NOT NULL,
    estado TEXT NOT NULL DEFAULT 'activa' CHECK (estado IN ('activa', 'archivada')),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT cuentas_usuario_id UNIQUE (usuario_id, id),
    CONSTRAINT cuentas_fechas CHECK (actualizado_en >= creado_en)
);

CREATE INDEX cuentas_usuario_idx ON cuentas (usuario_id, creado_en);

CREATE TABLE compromisos (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    tipo TEXT NOT NULL CHECK (tipo IN ('cobro', 'pago')),
    nombre TEXT NOT NULL CHECK (char_length(nombre) BETWEEN 1 AND 80 AND nombre = btrim(nombre)),
    monto BIGINT NOT NULL CHECK (monto BETWEEN 1 AND 999999999999),
    moneda TEXT NOT NULL DEFAULT 'CLP' CHECK (moneda = 'CLP'),
    cuenta_id UUID NOT NULL,
    categoria_id UUID NOT NULL,
    fecha_vencimiento DATE NOT NULL,
    fecha_vencimiento_original DATE,
    notas TEXT NOT NULL DEFAULT '' CHECK (char_length(notas) <= 500),
    estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'confirmado', 'cancelado')),
    fecha_efectiva DATE,
    confirmado_en TIMESTAMPTZ,
    cancelado_en TIMESTAMPTZ,
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT compromisos_usuario_id UNIQUE (usuario_id, id),
    CONSTRAINT compromisos_cuenta FOREIGN KEY (usuario_id, cuenta_id) REFERENCES cuentas (usuario_id, id),
    CONSTRAINT compromisos_categoria FOREIGN KEY (usuario_id, categoria_id) REFERENCES categorias (usuario_id, id),
    CONSTRAINT compromisos_estado_datos CHECK (
        (estado = 'pendiente' AND fecha_efectiva IS NULL AND confirmado_en IS NULL AND cancelado_en IS NULL)
        OR (estado = 'confirmado' AND fecha_efectiva IS NOT NULL AND confirmado_en IS NOT NULL AND cancelado_en IS NULL)
        OR (estado = 'cancelado' AND cancelado_en IS NOT NULL AND confirmado_en IS NULL AND fecha_efectiva IS NULL)
    ),
    CONSTRAINT compromisos_fechas CHECK (actualizado_en >= creado_en)
);

CREATE INDEX compromisos_vencimiento_idx ON compromisos (usuario_id, fecha_vencimiento);
CREATE INDEX compromisos_cuenta_idx ON compromisos (cuenta_id);
CREATE INDEX compromisos_categoria_idx ON compromisos (categoria_id);

CREATE TABLE movimientos (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    tipo TEXT NOT NULL CHECK (tipo IN ('gasto', 'ingreso', 'transferencia')),
    cuenta_id UUID NOT NULL,
    monto BIGINT NOT NULL CHECK (monto BETWEEN 1 AND 999999999999),
    fecha DATE NOT NULL,
    descripcion TEXT NOT NULL DEFAULT '' CHECK (char_length(descripcion) <= 200),
    categoria_id UUID,
    cuenta_destino_id UUID,
    clasificacion TEXT CHECK (clasificacion IN ('automatica', 'necesario', 'prescindible', 'excluido')),
    compromiso_id UUID UNIQUE,
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT movimientos_cuenta FOREIGN KEY (usuario_id, cuenta_id) REFERENCES cuentas (usuario_id, id),
    CONSTRAINT movimientos_destino FOREIGN KEY (usuario_id, cuenta_destino_id) REFERENCES cuentas (usuario_id, id),
    CONSTRAINT movimientos_categoria FOREIGN KEY (usuario_id, categoria_id) REFERENCES categorias (usuario_id, id),
    CONSTRAINT movimientos_compromiso FOREIGN KEY (usuario_id, compromiso_id) REFERENCES compromisos (usuario_id, id),
    CONSTRAINT movimientos_tipo_datos CHECK (
        (tipo = 'transferencia' AND cuenta_destino_id IS NOT NULL AND cuenta_destino_id <> cuenta_id
            AND categoria_id IS NULL AND clasificacion IS NULL)
        OR (tipo = 'ingreso' AND categoria_id IS NOT NULL AND cuenta_destino_id IS NULL AND clasificacion IS NULL)
        OR (tipo = 'gasto' AND categoria_id IS NOT NULL AND cuenta_destino_id IS NULL AND clasificacion IS NOT NULL)
    ),
    CONSTRAINT movimientos_fechas CHECK (actualizado_en >= creado_en)
);

CREATE INDEX movimientos_usuario_fecha_idx ON movimientos (usuario_id, fecha DESC, creado_en DESC, id);
CREATE INDEX movimientos_cuenta_fecha_idx ON movimientos (cuenta_id, fecha);
CREATE INDEX movimientos_destino_fecha_idx ON movimientos (cuenta_destino_id, fecha)
    WHERE cuenta_destino_id IS NOT NULL;
CREATE INDEX movimientos_categoria_idx ON movimientos (categoria_id) WHERE categoria_id IS NOT NULL;

CREATE TABLE ajustes_cuenta (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    cuenta_id UUID NOT NULL,
    fecha DATE NOT NULL,
    motivo TEXT NOT NULL CHECK (char_length(motivo) BETWEEN 1 AND 160 AND motivo = btrim(motivo)),
    saldo_anterior BIGINT NOT NULL,
    saldo_real BIGINT NOT NULL CHECK (abs(saldo_real) <= 999999999999),
    diferencia BIGINT GENERATED ALWAYS AS (saldo_real - saldo_anterior) STORED,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ajustes_cuenta FOREIGN KEY (usuario_id, cuenta_id) REFERENCES cuentas (usuario_id, id),
    CONSTRAINT ajustes_con_cambio CHECK (saldo_real <> saldo_anterior)
);

CREATE INDEX ajustes_cuenta_fecha_idx ON ajustes_cuenta (cuenta_id, fecha);

CREATE TABLE presupuestos (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    categoria_id UUID NOT NULL,
    periodo TEXT NOT NULL CHECK (periodo ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    limite BIGINT NOT NULL CHECK (limite BETWEEN 1 AND 999999999999),
    umbral_alerta INTEGER NOT NULL DEFAULT 80 CHECK (umbral_alerta BETWEEN 1 AND 100),
    descripcion TEXT NOT NULL DEFAULT '' CHECK (char_length(descripcion) <= 160),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT presupuestos_categoria FOREIGN KEY (usuario_id, categoria_id) REFERENCES categorias (usuario_id, id),
    CONSTRAINT presupuestos_unico UNIQUE (usuario_id, categoria_id, periodo),
    CONSTRAINT presupuestos_fechas CHECK (actualizado_en >= creado_en)
);

CREATE INDEX presupuestos_periodo_idx ON presupuestos (usuario_id, periodo);

CREATE TABLE metas_ahorro (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    nombre TEXT NOT NULL CHECK (char_length(nombre) BETWEEN 1 AND 60 AND nombre = btrim(nombre)),
    descripcion TEXT NOT NULL DEFAULT '' CHECK (char_length(descripcion) <= 200),
    objetivo BIGINT NOT NULL CHECK (objetivo BETWEEN 1 AND 999999999999),
    fecha_objetivo DATE NOT NULL,
    plan_mensual BIGINT CHECK (plan_mensual BETWEEN 1 AND 999999999999),
    plantilla TEXT NOT NULL CHECK (plantilla IN ('emergencia', 'tecnologia', 'viajes', 'educacion',
        'vivienda', 'vehiculo', 'salud', 'compras', 'personal')),
    icono TEXT NOT NULL CHECK (icono <> ''),
    color TEXT NOT NULL CHECK (color ~ '^#[0-9A-F]{6}$'),
    moneda TEXT NOT NULL DEFAULT 'CLP' CHECK (moneda = 'CLP'),
    estado TEXT NOT NULL DEFAULT 'en-progreso' CHECK (estado IN ('en-progreso', 'pausada',
        'alcanzada', 'finalizada', 'cancelada')),
    creada_el DATE NOT NULL,
    alcanzada_el DATE,
    cerrada_el DATE,
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT metas_usuario_id UNIQUE (usuario_id, id),
    CONSTRAINT metas_alcanzada CHECK (estado <> 'alcanzada' OR alcanzada_el IS NOT NULL),
    CONSTRAINT metas_cerrada CHECK (estado NOT IN ('finalizada', 'cancelada') OR cerrada_el IS NOT NULL),
    CONSTRAINT metas_fechas CHECK (actualizado_en >= creado_en)
);

-- Reservar no mueve dinero: solo separa saldo de una cuenta para una meta.
CREATE TABLE operaciones_ahorro (
    id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    meta_id UUID NOT NULL,
    cuenta_id UUID NOT NULL,
    tipo TEXT NOT NULL CHECK (tipo IN ('aporte', 'liberacion')),
    fecha DATE NOT NULL,
    monto BIGINT NOT NULL CHECK (monto BETWEEN 1 AND 999999999999),
    descripcion TEXT NOT NULL DEFAULT '' CHECK (char_length(descripcion) <= 200),
    registrado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT operaciones_meta FOREIGN KEY (usuario_id, meta_id) REFERENCES metas_ahorro (usuario_id, id),
    CONSTRAINT operaciones_cuenta FOREIGN KEY (usuario_id, cuenta_id) REFERENCES cuentas (usuario_id, id)
);

CREATE INDEX operaciones_meta_idx ON operaciones_ahorro (meta_id, fecha);
CREATE INDEX operaciones_cuenta_fecha_idx ON operaciones_ahorro (cuenta_id, fecha);

-- Evita duplicar una operación si el BFF reintenta con la misma clave.
CREATE TABLE claves_idempotencia (
    usuario_id UUID NOT NULL,
    clave UUID NOT NULL,
    operacion TEXT NOT NULL CHECK (operacion <> ''),
    respuesta JSONB NOT NULL,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (usuario_id, clave)
);

-- Hechos financieros pendientes de publicar en Kafka; mismo patrón que ms-usuarios.
CREATE TABLE outbox_eventos (
    evento_id UUID PRIMARY KEY,
    usuario_id UUID NOT NULL,
    tipo TEXT NOT NULL CHECK (tipo <> ''),
    version_esquema INTEGER NOT NULL DEFAULT 1 CHECK (version_esquema > 0),
    ocurrido_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    agregado_tipo TEXT NOT NULL CHECK (agregado_tipo IN ('Cuenta', 'Categoria', 'Movimiento',
        'Presupuesto', 'Compromiso', 'MetaAhorro')),
    agregado_id UUID NOT NULL,
    correlacion_id UUID NOT NULL,
    datos JSONB NOT NULL CHECK (jsonb_typeof(datos) = 'object'),
    publicado_en TIMESTAMPTZ,
    intentos INTEGER NOT NULL DEFAULT 0 CHECK (intentos >= 0),
    proximo_intento_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT outbox_fechas CHECK (publicado_en IS NULL OR publicado_en >= ocurrido_en)
);

CREATE INDEX outbox_pendientes_idx ON outbox_eventos (proximo_intento_en, ocurrido_en)
    WHERE publicado_en IS NULL;

-- Saldo registrado de una cuenta al cierre de un día: saldo inicial, ingresos,
-- gastos, transferencias (salen del origen y entran al destino) y ajustes.
CREATE FUNCTION saldo_en(p_cuenta UUID, p_dia DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
    SELECT (c.saldo_inicial
        + COALESCE((SELECT sum(CASE m.tipo WHEN 'ingreso' THEN m.monto ELSE -m.monto END)
                    FROM movimientos m WHERE m.cuenta_id = c.id AND m.fecha <= p_dia), 0)
        + COALESCE((SELECT sum(m.monto)
                    FROM movimientos m WHERE m.cuenta_destino_id = c.id AND m.fecha <= p_dia), 0)
        + COALESCE((SELECT sum(a.diferencia)
                    FROM ajustes_cuenta a WHERE a.cuenta_id = c.id AND a.fecha <= p_dia), 0))::BIGINT
    FROM cuentas c WHERE c.id = p_cuenta
$$;

-- Monto reservado para metas en una cuenta al cierre de un día.
CREATE FUNCTION reservado_en(p_cuenta UUID, p_dia DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(sum(CASE o.tipo WHEN 'aporte' THEN o.monto ELSE -o.monto END), 0)::BIGINT
    FROM operaciones_ahorro o WHERE o.cuenta_id = p_cuenta AND o.fecha <= p_dia
$$;

-- Fechas en que cambia el saldo o lo reservado de una cuenta, desde p_desde.
-- Entre esas fechas los valores no cambian, así que basta revisarlas.
CREATE FUNCTION fechas_control(p_cuenta UUID, p_desde DATE) RETURNS SETOF DATE
LANGUAGE sql STABLE AS $$
    SELECT p_desde
    UNION SELECT fecha FROM movimientos WHERE cuenta_id = p_cuenta AND fecha >= p_desde
    UNION SELECT fecha FROM movimientos WHERE cuenta_destino_id = p_cuenta AND fecha >= p_desde
    UNION SELECT fecha FROM ajustes_cuenta WHERE cuenta_id = p_cuenta AND fecha >= p_desde
    UNION SELECT fecha FROM operaciones_ahorro WHERE cuenta_id = p_cuenta AND fecha >= p_desde
$$;
