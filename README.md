# Claude Gateway test sandbox (TypeScript CDK)

Two independently destroyable stacks in one TypeScript CDK app. The upstream Claude Gateway source, `claude-gateway-stack.ts`, and `deploy.sh` are NOT included or modified. The sandbox can create a VPC or reuse one owned by another CloudFormation stack.

- `GatewayInfrastructureStack`: creates a new VPC (default design: two AZs, public/private subnets, one NAT gateway, CIDR from `vpcCidr`) **or** looks up an existing VPC by `vpcId`. It creates the three Systems Manager interface endpoints (SSM, SSM Messages, EC2 Messages), an endpoint security group allowing HTTPS from the selected VPC's private subnets, and the private `sandbox.internal` Route 53 hosted zone. It does not create the Gateway's Bedrock/ECR/Secrets Manager/CloudWatch/S3 endpoints.
- `DexSandboxStack`: private AL2023 `t3.micro` Dex/Nginx instance, private AL2023 `t3.small` Claude Code workstation, 3 local Dex users, AWS SSM console sessions, no SSH or public IPs. Secrets Manager holds generated user passwords and OIDC client secret. Dex uses a pinned container image tag. Both EC2 instances use user-data bootstrap.

## Requirements

AWS CLI credentials, Node.js, npm, AWS CDK bootstrap in the selected account/region, OpenSSL, jq. Set `region` in `config/sandbox.json` to the VPC's region (for Luke's existing VPC, `us-east-2`; for a separate deployment, choose its actual region). Verify Bedrock model access separately. This is disposable sandbox infrastructure; it incurs charges, particularly for NAT and interface endpoints. An imported VPC is **not** disposable infrastructure owned by these stacks.

## VPC selection (`config/sandbox.json`)

VPC selection is **explicit**, not based on which AWS account is used:

```json
{
  "region": "us-east-2",
  "createVpc": false,
  "vpcCidr": "10.150.0.0/16",
  "vpcId": "vpc-xxxxxxxx"
}
```

The example is a **partial configuration**, not a replacement for the rest of `sandbox.json`; replace the VPC ID with the actual one.

- `createVpc: true`: create a VPC using `vpcCidr`; `vpcId` is ignored. The existing two-AZ, public/private subnet and single-NAT configuration is retained.
- `createVpc: false`: look up `vpcId` in the configured AWS account and `region`; `vpcCidr` is ignored. The VPC and its subnets/NAT remain owned by their existing CloudFormation stack.
- The selected VPC must have private-with-egress subnets for Dex, Workstation, and the SSM endpoints, plus working DNS and required routing. Confirm the VPC ID, region, subnet layout, and available IP capacity before deployment.
- Both modes create a **new private Route 53 hosted zone and SSM endpoints** in the selected VPC. Check for an existing zone/SSM endpoints with conflicting private DNS before deploying. Do not accidentally duplicate a private-DNS-enabled endpoint for the same service.
- Switching `createVpc` or `vpcId` on an already-deployed stack is **not** a safe in-place migration. Review `cdk diff` and resource replacement/deletion implications first.

## Setup

```bash
npm install
npm run build
npx cdk bootstrap
# Create wildcard self-signed TLS cert, import into ACM, and store PEM/key for Dex EC2:
./scripts/prepare-tls.sh sandbox.internal
# SAVE CERT_ARN and TLS_SECRET_ARN printed above.
npx cdk synth -c tlsSecretArn="$TLS_SECRET_ARN"
npx cdk diff GatewayInfrastructureStack -c tlsSecretArn="$TLS_SECRET_ARN"
npx cdk deploy GatewayInfrastructureStack -c tlsSecretArn="$TLS_SECRET_ARN"
npx cdk deploy DexSandboxStack -c tlsSecretArn="$TLS_SECRET_ARN"
```

`TLS_SECRET_ARN` must be assigned in the shell from the output (e.g., `export TLS_SECRET_ARN=arn:...`). The certificate's private key and cert are generated under `~/.sandbox-certs/`, never inside the CDK project. The ACM certificate and TLS secret are created **outside** CloudFormation; remove them manually after the stacks are destroyed. Avoid copying secrets into source control.

## Gateway `.env` values (Amazon's unchanged project)

Use the CloudFormation outputs from the two stacks. **Always pass the selected `VpcId` to the upstream Gateway deployment**. Set the Gateway deployment region to the same region as the selected VPC. The Gateway stack creates its own service endpoints; the sandbox infrastructure stack creates only SSM-family endpoints:

```text
DEPLOY_REGION=<sandbox.json region>
BEDROCK_REGION=<approved Bedrock region>
VPC_ID=<GatewayInfrastructureStack VpcId>
CREATE_VPC_ENDPOINTS=true
HOSTED_ZONE_NAME=sandbox.internal
HOSTED_ZONE_ID=<GatewayInfrastructureStack HostedZoneId>
GATEWAY_HOSTNAME=gateway.sandbox.internal
CERT_ARN=<prepare-tls.sh CERT_ARN>
INGRESS_CIDR=<DexSandboxStack WorkstationCidrForGatewayIngress>
OIDC_ISSUER=https://dex.sandbox.internal
OIDC_CLIENT_ID=claude-gateway
OIDC_CLIENT_SECRET=<retrieve DexSandboxStack OidcClientSecretArn from Secrets Manager>
ALLOWED_EMAIL_DOMAINS=sandbox.internal
```

Do not set `CREATE_VPC_ENDPOINTS=false` for this design: the infrastructure stack no longer creates the Gateway service endpoints. If another owner has already provisioned any of the same private-DNS-enabled service endpoints, resolve the duplication before deployment. The Gateway stack is intentionally unchanged.

Read OIDC secret in CloudShell with `aws secretsmanager get-secret-value --secret-id <ARN> --query SecretString --output text`. Keep `.env` out of git. `deploy.sh`'s final HTTP probe is expected to fail in CloudShell because the Gateway ALB is internal. Validate from the EC2 workstation using Session Manager. The workstation role has only SSM permissions and permission to read the TLS secret; it has no Bedrock access.

## Test accounts

- `user1@sandbox.internal`
- `user2@sandbox.internal`
- `user3@sandbox.internal`

Passwords are distinct and generated by Secrets Manager. The CloudFormation outputs identify their secret ARNs. Dex hashes passwords with bcrypt at first boot and stores only hashes in its configuration. To change accounts or the client secret, update Secrets Manager and rerun `/tmp/dex-bootstrap.sh` on the Dex instance, then restart `dex-container`; changes are not hot-reloaded automatically.

## EC2 troubleshooting

AWS Console > EC2 > Instances > Connect > Session Manager. No SSH and no inbound connectivity from outside the VPC.

```bash
sudo tail -n 100 /var/log/cloud-init-output.log
sudo tail -n 100 /var/log/dex-bootstrap.log
sudo systemctl status dex-container nginx
sudo docker logs dex-sandbox
sudo nginx -t
curl -k https://dex.sandbox.internal/.well-known/openid-configuration
```

After connecting to Session Manager, use `sudo -iu ec2-user` for Claude Code. The workstation has Links (or w3m fallback) for in-VPC browser-based login. Self-signed cert is installed into workstation OS trust store. Terminal-browser compatibility with the **Gateway's entire device authorization UI** remains to be tested.

## Tear down

1. Destroy the unchanged Gateway stack using its own project.
2. `npx cdk destroy DexSandboxStack -c tlsSecretArn="$TLS_SECRET_ARN"`
3. `npx cdk diff GatewayInfrastructureStack -c tlsSecretArn="$TLS_SECRET_ARN"` and review what will be removed; then `npx cdk destroy GatewayInfrastructureStack -c tlsSecretArn="$TLS_SECRET_ARN"` if appropriate. This removes this stack's hosted zone and SSM endpoints. If `createVpc` was `true`, it also removes the VPC it created; if `false`, the imported VPC remains owned by the original stack.
4. Delete the imported ACM certificate, TLS Secrets Manager secret, and any resources `deploy.sh` created outside CloudFormation (CodeBuild, build S3 bucket, IAM role).

Do not delete a VPC created by this sandbox before the Gateway and Dex stacks are gone. Never destroy Luke's original VPC stack as part of this sandbox teardown. Tagging applies to these two stacks, but not necessarily to resources created by Amazon's unmodified deployment script.

## Important limitations

- **Not deployed or end-to-end verified**. Check `npm run build`, `cdk synth`, instance bootstrap logs, and actual OIDC login in the target account.
- Docker image pull, OS packages, and Claude installer use outbound NAT. Corporate/VPN connectivity to the selected VPC must be assessed separately; AWS Console/SSM is the intended management path for the sandbox EC2 instances.
- The self-signed wildcard certificate is for `*.sandbox.internal` only. Dex and Gateway use the same cert, but Dex gets its PEM/key from Secrets Manager and Gateway uses the imported ACM certificate. The certificate is not publicly trusted and expires in 365 days.
- EC2 bootstrap is not tracked by CloudFormation as a health condition. A green stack deployment does not prove Dex or Claude Code installation succeeded.
- EC2 instances have no inbound SSH or public IPs. SSM requires the instance profile, agent, and SSM endpoints to be healthy.
- No guarantee that the unchanged Gateway handles every OIDC variation. Verify discovery, issuer, client credentials, redirect URI and claims during integration.

## IMPORTANT: Gateway-to-Dex TLS compatibility gate (unresolved)

The generated self-signed certificate is trusted by the workstation, **not automatically by Amazon's unchanged Gateway container**. The Gateway performs HTTPS OIDC discovery and token exchanges with Dex. If it validates the issuer certificate against its container trust store, authentication will fail. **Do not consider this a working end-to-end deployment until the Gateway trust behavior is established.** Do not disable certificate validation to bypass this.

The preferred path is to inspect the Gateway's documented OIDC trust/pinning mechanism and configure it through supported external settings, if available. If it has no such mechanism, a publicly trusted certificate or an explicit exception to the no-Gateway-modification requirement must be discussed before completing authentication testing. No modification to Amazon's Gateway project is included here.

## Validation notes

The revised infrastructure and configuration have **not** passed a full TypeScript compilation or CDK synthesis in this environment (project dependencies unavailable). Run `npm install && npm run build && npx cdk synth -c tlsSecretArn=...` before any AWS deployment. A successful CDK deploy does not prove EC2 user-data succeeded.
