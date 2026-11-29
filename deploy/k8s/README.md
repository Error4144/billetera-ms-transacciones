# ms-transacciones en Kubernetes (Docker Desktop)

Requisitos: Kubernetes activo en Docker Desktop y Kafka aplicado (`k8s/kafka.yaml`,
Service `kafka:9092`). Todo se ejecuta desde la carpeta `billetera-ms-transacciones`.

## 1. Certificados locales (una vez; duran 30 días)

```powershell
docker run --rm -v "${PWD}:/w" -w /w alpine:3.22 sh -c "apk add -q openssl && sh scripts/dev-certs.sh"
```

## 2. Imagen

```powershell
docker build -t billetera-ms-transacciones:local .
```

## 3. Secrets (no se guardan en Git)

```powershell
kubectl create secret generic transacciones-db --from-literal=usuario=app_transacciones --from-literal=contrasena=ELIGE-UNA-CLAVE
kubectl create secret generic transacciones-tls --from-file=ca.crt=.local-certs/ca.crt --from-file=server.crt=.local-certs/server.crt --from-file=server.key=.local-certs/server.key
```

## 4. Desplegar

```powershell
kubectl apply -f deploy/k8s/postgres-transacciones.yaml
kubectl rollout status statefulset/postgres-transacciones
kubectl apply -f deploy/k8s/ms-transacciones.yaml
kubectl rollout status deployment/ms-transacciones
```

Si el pod queda en `ErrImageNeverPull` o `ImagePullBackOff`, el clúster no ve la
imagen local. Cárgala en el nodo y reinicia:

```powershell
docker save billetera-ms-transacciones:local -o tx.tar
docker cp tx.tar desktop-control-plane:/tx.tar
docker exec desktop-control-plane ctr -n k8s.io images import /tx.tar
kubectl rollout restart deployment/ms-transacciones
```

## 5. Probar

```powershell
kubectl port-forward service/ms-transacciones 50052:50052
```

En otra ventana (misma carpeta): `npm ci` y luego `node scripts/smoke.mjs`.
Para ver los eventos que recibirá Notificaciones:

```powershell
kubectl exec deployment/kafka -- /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic billetera.finanzas.eventos.v1 --from-beginning --max-messages 5
```

## Quitar

```powershell
kubectl delete -f deploy/k8s/ms-transacciones.yaml -f deploy/k8s/postgres-transacciones.yaml
```

Los datos de PostgreSQL quedan en su volumen (`kubectl get pvc`).
