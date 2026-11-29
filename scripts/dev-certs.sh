#!/bin/sh
# Certificados LOCALES de desarrollo para ms-transacciones (válidos 30 días).
# No sirven para producción. Se ejecuta dentro de un contenedor con openssl:
#   docker run --rm -v "${PWD}:/w" -w /w alpine:3.22 sh -c "apk add -q openssl && sh scripts/dev-certs.sh"
# Genera .local-certs/ con:
#   ca.crt/ca.key        CA local de Transacciones
#   server.crt/.key      certificado del servicio (spiffe://billetera/ms-transacciones)
#   bff.crt/.key         cliente de prueba con la identidad del BFF
#   agente.crt/.key      cliente de prueba con la identidad del Agente MCP
set -eu
OUT=.local-certs
if [ -f "$OUT/ca.crt" ]; then
  echo "Ya existe $OUT/ca.crt; no se sobrescribe. Borra la carpeta para regenerar."
  exit 0
fi
mkdir -p "$OUT"
cd "$OUT"
curve="-newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes"
openssl req -x509 $curve -days 30 -subj "/CN=billetera-transacciones-dev-ca" -keyout ca.key -out ca.crt 2>/dev/null

leaf() {
  name=$1; san=$2; usage=$3
  printf 'subjectAltName=%s\nextendedKeyUsage=%s\nkeyUsage=digitalSignature\nbasicConstraints=CA:FALSE\n' "$san" "$usage" > "$name.ext"
  openssl req $curve -subj "/CN=$name" -keyout "$name.key" -out "$name.csr" 2>/dev/null
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile "$name.ext" -out "$name.crt" 2>/dev/null
  rm -f "$name.csr" "$name.ext"
}

leaf server "DNS:ms-transacciones,DNS:localhost,URI:spiffe://billetera/ms-transacciones" serverAuth
leaf bff "URI:spiffe://billetera/bff-graphql" clientAuth
leaf agente "URI:spiffe://billetera/ms-agente-mcp" clientAuth
rm -f ca.srl
chmod 600 ./*.key
# Los contenedores corren como el usuario "node" (uid 1000): las llaves de servicio deben ser suyas.
chown 1000:1000 server.key bff.key agente.key
echo "Certificados creados en $OUT (válidos 30 días)"
