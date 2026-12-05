#!/usr/bin/env bash
set -euo pipefail
exec > >(tee -a /var/log/dex-bootstrap.log) 2>&1
set +x

dnf install -y docker nginx jq httpd-tools awscli curl
systemctl enable --now docker
install -d -m 0700 /etc/dex /etc/nginx/sandbox

# TLS key and passwords are fetched by instance role, not passed in EC2 user data.
TLS_JSON=$(aws secretsmanager get-secret-value --region "$AWS_REGION" --secret-id "$TLS_SECRET_ARN" --query SecretString --output text)
printf '%s' "$TLS_JSON" | jq -r '.certificate' > /etc/nginx/sandbox/tls.crt
printf '%s' "$TLS_JSON" | jq -r '.privateKey' > /etc/nginx/sandbox/tls.key
unset TLS_JSON
chmod 0600 /etc/nginx/sandbox/tls.key

CLIENT_SECRET=$(aws secretsmanager get-secret-value --region "$AWS_REGION" --secret-id "$CLIENT_SECRET_ARN" --query SecretString --output text)
for i in 1 2 3; do
  arnvar="USER${i}_ARN"
  PASSWORD=$(aws secretsmanager get-secret-value --region "$AWS_REGION" --secret-id "${!arnvar}" --query SecretString --output text)
  # htpasswd emits a bcrypt hash; strip the 'username:' prefix.
  HASH=$(htpasswd -nbBC 10 "user${i}" "$PASSWORD" | cut -d: -f2- | tr -d '\r\n')
  printf -v "HASH${i}" '%s' "$HASH"
  unset PASSWORD HASH
done

# These generated secrets have alphanumeric characters only, safe as YAML scalars.
cat > /etc/dex/config.yaml <<YAML
issuer: https://${DEX_HOSTNAME}
storage:
  type: sqlite3
  config:
    file: /var/dex/dex.db
web:
  http: 0.0.0.0:5556
oauth2:
  skipApprovalScreen: true
enablePasswordDB: true
staticClients:
  - id: ${CLIENT_ID}
    name: Claude Gateway Sandbox
    secret: ${CLIENT_SECRET}
    redirectURIs:
      - https://${GATEWAY_HOSTNAME}/oauth/callback
staticPasswords:
  - email: user1@sandbox.internal
    hash: '${HASH1}'
    username: user1
    userID: '00000000-0000-4000-8000-000000000001'
  - email: user2@sandbox.internal
    hash: '${HASH2}'
    username: user2
    userID: '00000000-0000-4000-8000-000000000002'
  - email: user3@sandbox.internal
    hash: '${HASH3}'
    username: user3
    userID: '00000000-0000-4000-8000-000000000003'
YAML
unset CLIENT_SECRET HASH1 HASH2 HASH3
chmod 0600 /etc/dex/config.yaml
mkdir -p /var/lib/dex
chmod 0700 /var/lib/dex

cat > /etc/nginx/conf.d/dex-sandbox.conf <<NGINX
server {
    listen 443 ssl;
    server_name ${DEX_HOSTNAME};
    ssl_certificate /etc/nginx/sandbox/tls.crt;
    ssl_certificate_key /etc/nginx/sandbox/tls.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    location / {
        proxy_pass http://127.0.0.1:5556;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    }
}
NGINX
nginx -t
systemctl enable --now nginx

cat > /etc/systemd/system/dex-container.service <<UNIT
[Unit]
Description=Dex OIDC container
After=network-online.target docker.service
Requires=docker.service
Wants=network-online.target
[Service]
Restart=always
RestartSec=5
ExecStartPre=-/usr/bin/docker rm -f dex-sandbox
ExecStart=/usr/bin/docker run --user 0:0 --name dex-sandbox --rm -p 127.0.0.1:5556:5556 -v /etc/dex:/etc/dex:ro -v /var/lib/dex:/var/dex ${DEX_IMAGE} serve /etc/dex/config.yaml
ExecStop=/usr/bin/docker stop dex-sandbox
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now dex-container
curl -fsS --retry 10 --retry-delay 3 --retry-connrefused http://127.0.0.1:5556/.well-known/openid-configuration >/dev/null
echo 'Dex bootstrap finished'
