# ms-transacciones (13-B)

Servicio gRPC (NestJS + PostgreSQL) de cuentas, categorías, movimientos,
presupuestos, compromisos, ahorro e indicadores. Contrato:
[`proto/billetera/transacciones/v1/transacciones.proto`](proto/billetera/transacciones/v1/transacciones.proto).

## Estado

| Etapa | RPC | Estado |
|---|---|---|
| 1 | Cuentas, categorías, movimientos | Listo y probado |
| 2–5 | Presupuestos, compromisos, ahorro, indicadores, Kafka | Responden `UNIMPLEMENTED` |

## Identidad (independiente de ms-usuarios)

El servicio no valida sesiones. El llamador (BFF o Agente) valida la sesión en
ms-usuarios y envía el UUID del usuario en el metadato `x-billetera-user-id`.
Solo se acepta si el certificado TLS del llamador tiene una URI SAN incluida en
`TRUSTED_CALLERS`. Cada consulta filtra por ese usuario.

`IDENTITY_MODE=insecure-dev` desactiva TLS para pruebas locales y se rechaza con
`NODE_ENV=production`.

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
niegan a usar otra base. Variables: las mismas `POSTGRES_*` de `.env.example`.

## Reglas principales

- Montos: pesos CLP enteros entre 1 y 999.999.999.999.
- Movimientos: fecha hoy o anterior, cuentas activas, categoría del mismo tipo.
- Una transferencia no deja la cuenta de origen con saldo libre negativo.
- Editar o borrar exige `expected_version`; con otra versión responde `FAILED_PRECONDITION`.
- `idempotency_key` repetida devuelve el resultado original sin duplicar.
- Las escrituras de un mismo usuario se procesan de a una (bloqueo en PostgreSQL).

## Pendiente de acordar (13-A)

- Que el BFF envíe `x-billetera-user-id` y use un certificado con
  `spiffe://billetera/bff-graphql` para llamar a este servicio.
- Nombre del tópico Kafka de hechos financieros.
