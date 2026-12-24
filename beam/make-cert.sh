#!/usr/bin/env bash
# Makes a local certificate authority and a certificate for your laptop's LAN address.
# Run: ./make-cert.sh            (finds the address itself)
# Or:  ./make-cert.sh 192.168.2.25
set -euo pipefail
cd "$(dirname "$0")"

DIR="${CERT_DIR:-certs}"

# A public certificate must not be replaced by a local one. Remove the domain
# setting first to go back to local certificates.
PUBLIC_DOMAIN="${BEAM_PUBLIC_DOMAIN:-}"
if [ -n "${PUBLIC_DOMAIN//[[:space:]]/}" ] || [ -e "$DIR/public-domain.txt" ]; then
  echo "Public-domain HTTPS is on. make-cert.sh will not replace the public certificate."
  echo "To go back to a local certificate, remove $DIR/public-domain.txt and unset BEAM_PUBLIC_DOMAIN."
  exit 1
fi

IP="${1:-${HOST_IP:-}}"
if [ -z "$IP" ]; then
  IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
fi
if [ -z "$IP" ]; then
  IP="$(ipconfig getifaddr en1 2>/dev/null || true)"
fi
if [ -z "$IP" ]; then
  IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
fi
if [ -z "$IP" ]; then
  echo "Could not find your local IP address."
  echo "Run this instead:  ./make-cert.sh 192.168.1.20"
  exit 1
fi

echo "Address for the certificate: $IP"
mkdir -p "$DIR"

# --- The local authority. Phones install this once. ---
cat > "$DIR/ca.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = Lifepoint Beam Test CA
O = Lifepoint Beam Local Test
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
EOF

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -keyout "$DIR/rootCA.key" -out "$DIR/rootCA.pem" -config "$DIR/ca.cnf"

# --- The certificate the server uses for this address. ---
cat > "$DIR/leaf.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = $IP
O = Lifepoint Beam Local Test
EOF

cat > "$DIR/leaf-ext.cnf" <<EOF
[v3_leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:$IP,IP:127.0.0.1,DNS:localhost
EOF

openssl req -new -newkey rsa:2048 -nodes -sha256 \
  -keyout "$DIR/server.key" -out "$DIR/server.csr" -config "$DIR/leaf.cnf"

# 397 days: Apple accepts no more than this for a server certificate.
openssl x509 -req -in "$DIR/server.csr" -CA "$DIR/rootCA.pem" -CAkey "$DIR/rootCA.key" \
  -CAcreateserial -out "$DIR/server.crt" -days 397 -sha256 \
  -extfile "$DIR/leaf-ext.cnf" -extensions v3_leaf

cp "$DIR/rootCA.pem" "$DIR/ca.crt"

echo ""
echo "Done. Files in $DIR :"
echo "  server.crt, server.key   the server uses these"
echo "  ca.crt                   phones install this one"
