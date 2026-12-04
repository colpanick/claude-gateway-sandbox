#!/usr/bin/env bash
set -euo pipefail
exec > >(tee -a /var/log/workstation-bootstrap.log) 2>&1
set +x

dnf install -y git curl jq tar gzip nodejs npm awscli
# Links availability varies by AL2023 repository snapshot; fail clearly if absent.
if ! dnf install -y links; then
  echo 'Links package unavailable. Trying w3m as a terminal browser fallback.'
  dnf install -y w3m
fi

install -d -m 0755 /etc/claude-code
cat > /etc/claude-code/managed-settings.json <<JSON
{
  "forceLoginMethod": "gateway",
  "forceLoginGatewayUrl": "https://${GATEWAY_HOSTNAME}",
  "parentSettingsBehavior": "merge"
}
JSON

# Self-signed cert trust is provided via the same Secrets Manager TLS material.
TLS_JSON=$(aws secretsmanager get-secret-value --region "$AWS_REGION" --secret-id "$TLS_SECRET_ARN" --query SecretString --output text)
printf '%s' "$TLS_JSON" | jq -r '.certificate' > /etc/pki/ca-trust/source/anchors/sandbox-wildcard.crt
unset TLS_JSON
update-ca-trust

# Official Claude Code native installer. Run as the unprivileged interactive user.
# Installer can change upstream; bootstrap logs will show an explicit failure.
runuser -l ec2-user -c 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'
echo 'Workstation bootstrap finished'
