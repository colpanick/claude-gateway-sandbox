#!/usr/bin/env bash
set -euo pipefail
CONFIG="config/sandbox.json"
REGION=$(jq -er '.region | select(type == "string" and length > 0)' "$CONFIG")
ZONE=$(jq -er '.zone | select(type == "string" and length > 0)' "$CONFIG")
OUT="${HOME}/.sandbox-certs/${ZONE}"
mkdir -p "$OUT"
chmod 0700 "$OUT"
umask 077
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 365 \
  -subj "/CN=*.${ZONE}" -addext "subjectAltName=DNS:*.${ZONE}" \
  -keyout "$OUT/tls.key" -out "$OUT/tls.crt"
CERT_ARN=$(aws acm import-certificate --region "$REGION" \
  --certificate "fileb://$OUT/tls.crt" --private-key "fileb://$OUT/tls.key" \
  --query CertificateArn --output text)
jq -n --rawfile cert "$OUT/tls.crt" --rawfile key "$OUT/tls.key" \
  '{certificate:$cert,privateKey:$key}' > "$OUT/tls-secret.json"
SECRET_ARN=$(aws secretsmanager create-secret --region "$REGION" \
  --name "claude-gateway-test-wildcard-$(date +%s)" \
  --description 'Temporary wildcard TLS cert and key for Dex sandbox' \
  --tags Key=Project,Value=ClaudeGatewayTest Key=Environment,Value=Sandbox \
  --secret-string "file://$OUT/tls-secret.json" --query ARN --output text)
chmod 0600 "$OUT"/*
printf 'CERT_ARN=%s\nTLS_SECRET_ARN=%s\n' "$CERT_ARN" "$SECRET_ARN"
echo 'Keep these values. ACM cert and Secrets Manager secret are external to CDK and must be deleted separately.'
