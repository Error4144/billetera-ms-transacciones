# ms-transacciones (13-B)

Servicio gRPC (NestJS + PostgreSQL + Kafka) de cuentas, categorías, movimientos,
presupuestos, compromisos, ahorro e indicadores. Contrato:
[`proto/billetera/transacciones/v1/transacciones.proto`](proto/billetera/transacciones/v1/transacciones.proto)
(39 RPC, todas implementadas).

## Lugar en la arquitectura

| Flecha | Cómo |
|---|---|
| BFF → Transacciones | gRPC con TLS mutuo, `ms-transacciones:50052` |
| Agente MCP → Transacciones | gRPC con TLS mutuo, mismo servicio |
| Usuarios → Kafka → Transacciones | consume `billetera.usuarios.eventos.v1` |
| Transacciones → Kafka → Notificaciones | publica `billetera.finanzas.eventos.v1` |

Kubernetes: [`deploy/k8s/README.md`](deploy/k8s/README.md).

## Levantar todo junto (local, con Docker)

[`compose.integracion.yaml`](compose.integracion.yaml) agrega Transacciones (con su
PostgreSQL) al compose del equipo sin modificarlo. Requiere `.local-certs` de este repo
(paso 1 de `deploy/k8s/README.md`) y las ramas `feat/13b-finanzas` del BFF y del frontend.
Desde `billetera-ms-usuarios`:

```powershell
docker --context desktop-linux compose -f compose.dev.yaml -f ../billetera-ms-transacciones/compose.integracion.yaml up -d --build --wait
```

Prueba de punta a punta (desde `billetera-bff-graphql`): `node scripts/integration/test-finance.mjs`.

## Identidad (independiente de ms-usuarios)

El servicio no valida sesiones. El llamador (BFF o Agente) valida la sesión en
ms-usuarios y envía el UUID del usuario en el metadato `x-user-id` (y opcionalmente
`x-correlation-id`, que se copia como `correlacionId` en los eventos), igual que con Notificaciones.
Solo se acepta si el certificado TLS del llamador tiene una URI SAN incluida en
`TRUSTED_CALLERS`. Cada consulta filtra por ese usuario.

`IDENTITY_MODE=insecure-dev` desactiva TLS para pruebas locales y se rechaza con
`NODE_ENV=production`.

## Kafka

- Cada cambio guarda su evento en `outbox_eventos` en la misma transacción; un
  proceso en segundo plano lo publica (clave = usuarioId). Si Kafka está caído,
  el gRPC sigue funcionando y los eventos esperan.
- Sobre del evento igual al de ms-usuarios: `eventoId, tipo, versionEsquema,
  ocurridoEn, usuarioId, agregadoTipo, agregadoId, correlacionId, datos`.
- Eventos publicados: `MovimientoRegistrado/Actualizado/Eliminado`,
  `PresupuestoAlertaAlcanzada` (umbral, limite, excedido; solo mes actual),
  `CompromisoCreado/Actualizado/Confirmado/Cancelado`, `MetaAhorroAlcanzada`, `MetaAhorroCerrada`.
- Consumidos: `UsuarioRegistrado` crea las categorías iniciales. Cada evento se
  procesa una vez (`eventos_recibidos`); mensajes inválidos se omiten.
- Con `KAFKA_CREATE_TOPICS=true` crea ambos tópicos si faltan (3 particiones).

## Comandos

```powershell
npm ci
npm run build
node --env-file=.env dist/main.js --check-config   # valida variables
node --env-file=.env dist/main.js --migrate        # aplica migraciones (no se hace al arrancar)
node --env-file=.env dist/main.js                  # servidor gRPC en GRPC_PORT
npm test                                           # requiere la base billetera_transacciones_test
```

Las pruebas borran y recrean el esquema de `billetera_transacciones_test` y se
niegan a usar otra base. Con `KAFKA_TEST_BROKERS=host:puerto` también prueban
Kafka real; sin esa variable esas pruebas se omiten.

## Reglas principales (las mismas del frontend)

- Montos: pesos CLP enteros entre 1 y 999.999.999.999.
- Movimientos: fecha hoy o anterior, cuentas activas, categoría del mismo tipo.
- Transferencias y gastos no pueden usar dinero reservado para metas.
- Presupuestos: mes actual o futuro, uno por categoría y mes.
- Confirmar un compromiso crea su movimiento; ese movimiento no se borra suelto.
- Editar o borrar exige `expected_version`; con otra versión responde `FAILED_PRECONDITION`.
- `idempotency_key` repetida devuelve el resultado original sin duplicar.
- Las escrituras de un mismo usuario se procesan de a una (bloqueo en PostgreSQL).

## Pendiente de acordar (13-A)

- Que el BFF y el Agente llamen con `x-user-id` y un certificado
  (`spiffe://billetera/bff-graphql`, `spiffe://billetera/ms-agente-mcp`) de una CA común.
- Notificaciones propone además el evento `ObservacionAlertaActualizada` (zona horaria,
  versión de preferencias, reconciliación periódica). Aún no se emite: falta acordar el detalle.
