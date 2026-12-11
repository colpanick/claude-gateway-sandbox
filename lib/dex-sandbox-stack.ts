import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as fs from 'fs';
import * as path from 'path';
import { Construct } from 'constructs';

export class DexSandboxStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & {
    cfg: any; vpc: ec2.IVpc; zone: route53.IHostedZone;
  }) {
    super(scope, id, props);
    const { cfg, vpc, zone } = props;
    // Generated values stay in Secrets Manager; no password or private key in user data.
    // Per-user generated secrets allow independent credentials and rotation.
    const userSecrets = [1, 2, 3].map(n => new secretsmanager.Secret(this, `User${n}Password`, {
      description: `Sandbox user${n}@sandbox.internal password`,
      generateSecretString: { passwordLength: 24, excludePunctuation: true },
    }));
    const clientSecret = new secretsmanager.Secret(this, 'DexOidcClientSecret', {
      description: 'Dex confidential OIDC client secret for unchanged Gateway deploy.sh',
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
    });
    // Created by scripts/prepare-tls.sh before deploying DexSandboxStack.
    const tlsSecretArn = this.node.tryGetContext('tlsSecretArn') as string | undefined;
    if (!tlsSecretArn) throw new Error('Deploy DexSandboxStack with -c tlsSecretArn=<ARN printed by prepare-tls.sh>');
    const tlsSecret = secretsmanager.Secret.fromSecretCompleteArn(this, 'TlsSecret', tlsSecretArn);
    const role = new iam.Role(this, 'DexInstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    for (const secret of [...userSecrets, clientSecret]) secret.grantRead(role);
    tlsSecret.grantRead(role);
    const dexSg = new ec2.SecurityGroup(this, 'DexSecurityGroup', { vpc, allowAllOutbound: true });
    dexSg.addIngressRule(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.tcp(443), 'Private Dex HTTPS');
    const ami = ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.X86_64 });
    const dex = new ec2.Instance(this, 'DexInstance', {
      vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      instanceType: new ec2.InstanceType(cfg.dexInstanceType), machineImage: ami,
      role, securityGroup: dexSg, requireImdsv2: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(16, { encrypted: true }) }],
    });
    const bootstrap = fs.readFileSync(path.resolve(__dirname, '../../bootstrap/dex.sh'), 'utf8');
    dex.userData.addCommands(
      `export AWS_REGION='${cfg.region}'`,
      `export DEX_HOSTNAME='${cfg.dexHostname}'`,
      `export GATEWAY_HOSTNAME='${cfg.gatewayHostname}'`,
      `export DEX_IMAGE='${cfg.dexImage}'`,
      `export CLIENT_ID='${cfg.oidcClientId}'`,
      `export CLIENT_SECRET_ARN='${clientSecret.secretArn}'`,
      `export TLS_SECRET_ARN='${tlsSecret.secretArn}'`,
      ...userSecrets.map((s, i) => `export USER${i + 1}_ARN='${s.secretArn}'`),
      `echo '${Buffer.from(bootstrap).toString('base64')}' | base64 -d > /tmp/dex-bootstrap.sh`,
      `bash /tmp/dex-bootstrap.sh`,
    );
    new route53.ARecord(this, 'DexRecord', {
      zone, recordName: cfg.dexHostname, target: route53.RecordTarget.fromIpAddresses(dex.instancePrivateIp),
      ttl: cdk.Duration.seconds(60),
    });
    const workstationRole = new iam.Role(this, 'WorkstationRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    tlsSecret.grantRead(workstationRole);
    const workstationSg = new ec2.SecurityGroup(this, 'WorkstationSecurityGroup', { vpc });
    const workstation = new ec2.Instance(this, 'Workstation', {
      vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      instanceType: new ec2.InstanceType(cfg.workstationInstanceType), machineImage: ami,
      role: workstationRole, securityGroup: workstationSg, requireImdsv2: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(20, { encrypted: true }) }],
    });
    const wsBootstrap = fs.readFileSync(path.resolve(__dirname, '../../bootstrap/workstation.sh'), 'utf8');
    const loginScript = fs.readFileSync(path.resolve(__dirname, '../../bootstrap/gateway-device-login.sh'), 'utf8');
    workstation.userData.addCommands(
      `export AWS_REGION='${cfg.region}'`,
      `export TLS_SECRET_ARN='${tlsSecret.secretArn}'`,
      `export GATEWAY_HOSTNAME='${cfg.gatewayHostname}'`,
      `export DEX_HOSTNAME='${cfg.dexHostname}'`,
      `echo '${Buffer.from(loginScript).toString('base64')}' | base64 -d > /usr/local/bin/gateway-device-login`,
      `chmod 755 /usr/local/bin/gateway-device-login`,
      `echo '${Buffer.from(wsBootstrap).toString('base64')}' | base64 -d > /tmp/workstation-bootstrap.sh`,
      `bash /tmp/workstation-bootstrap.sh`,
    );
    new cdk.CfnOutput(this, 'DexInstanceId', { value: dex.instanceId });
    new cdk.CfnOutput(this, 'WorkstationInstanceId', { value: workstation.instanceId });
    new cdk.CfnOutput(this, 'DexIssuer', { value: `https://${cfg.dexHostname}` });
    new cdk.CfnOutput(this, 'OidcClientId', { value: cfg.oidcClientId });
    new cdk.CfnOutput(this, 'OidcClientSecretArn', { value: clientSecret.secretArn });
    userSecrets.forEach((s, i) => new cdk.CfnOutput(this, `User${i + 1}PasswordSecretArn`, { value: s.secretArn }));
    new cdk.CfnOutput(this, 'WorkstationCidrForGatewayIngress', { value: `${workstation.instancePrivateIp}/32` });
  }
}
