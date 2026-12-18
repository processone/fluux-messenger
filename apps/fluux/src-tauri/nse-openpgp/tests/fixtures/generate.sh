#!/bin/sh
# Regenerates the synthetic loopback TLS fixtures the extension's unit tests trust:
# a throwaway CA and a server certificate for nse.invalid, valid for a century so the
# tests never expire. They secure nothing real; run this only to replace them.
set -eu
cd "$(dirname "$0")"
openssl ecparam -name prime256v1 -genkey -noout -out ca.key
openssl req -x509 -new -key ca.key -sha256 -days 36500 -subj "/CN=Fluux synthetic test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -out ca.pem
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out server.key
openssl req -new -key server.key -subj "/CN=nse.invalid" -out server.csr
printf 'subjectAltName=DNS:nse.invalid\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature\n' > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -sha256 -days 36500 \
  -extfile server.ext -out server.pem
# Reissue for the same key with a distinct issuer and dates; a key pin needs no CA match.
openssl req -x509 -new -key server.key -sha256 -days 36499 -subj "/CN=nse.invalid" \
  -addext "subjectAltName=DNS:nse.invalid" -out server-renewed.pem
rm -f server.csr server.ext ca.srl ca.key
