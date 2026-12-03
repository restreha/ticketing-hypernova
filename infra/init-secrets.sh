#!/bin/sh
# Genera los secretos la PRIMERA vez que se levanta el stack, dentro de un volumen Docker.
# Nada utilizable queda en el repositorio: cada instalación tiene claves propias.
# Si un secreto ya existe (volumen reutilizado), no se toca: reinicios idempotentes.
set -eu
DIR=/run/secrets-store
mkdir -p "$DIR"
gen() {
  # $1 = archivo, $2 = bytes aleatorios
  if [ ! -s "$DIR/$1" ]; then
    head -c "$2" /dev/urandom | base64 | tr -d '\n' > "$DIR/$1"
    echo "secreto generado: $1"
  fi
}
gen db_owner_password 24
gen app_db_password 24
gen jwt_access_secret 48
gen ticket_signing_key 32   # semilla Ed25519 (32 bytes) para firmar certificados de entradas
# postgres (uid 70 en alpine) y node (uid 1000) solo necesitan leer.
chmod 0444 "$DIR"/*
