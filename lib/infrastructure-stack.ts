import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export class InfrastructureStack extends cdk.Stack {
  readonly vpc: ec2.IVpc;
  readonly zone: route53.PrivateHostedZone;

  constructor(scope: Construct, id: string, props: cdk.StackProps & { cfg: any }) {
    super(scope, id, props);
    const cfg = props.cfg;

    // VPC ownership is explicit; an existing VPC remains owned by its original stack.
    if (typeof cfg.createVpc !== 'boolean') {
      throw new Error('cfg.createVpc must be explicitly true or false');
    }

    if (cfg.createVpc) {
      if (typeof cfg.vpcCidr !== 'string' || !cfg.vpcCidr.trim()) {
        throw new Error('cfg.vpcCidr is required when createVpc is true');
      }
      this.vpc = new ec2.Vpc(this, 'SandboxVpc', {
        vpcName: 'claude-gateway-test-vpc',
        ipAddresses: ec2.IpAddresses.cidr(cfg.vpcCidr),
        maxAzs: 2,
        natGateways: 1,
        enableDnsHostnames: true,
        enableDnsSupport: true,
        subnetConfiguration: [
          { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
          { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        ],
      });
    } else {
      if (typeof cfg.vpcId !== 'string' || !cfg.vpcId.trim()) {
        throw new Error('cfg.vpcId is required when createVpc is false');
      }
      this.vpc = ec2.Vpc.fromLookup(this, 'SandboxVpc', { vpcId: cfg.vpcId });
    }

    if (this.vpc.privateSubnets.length === 0) {
      throw new Error('The selected VPC must have private-with-egress subnets for SSM endpoints');
    }

    // Sandbox-only Systems Manager endpoints. The unmodified gateway stack creates
    // Bedrock, Secrets Manager, ECR, CloudWatch and S3 endpoints separately.
    const sg = new ec2.SecurityGroup(this, 'SharedEndpointSg', {
      vpc: this.vpc,
      description: 'SSM endpoints: HTTPS from sandbox private subnets',
      allowAllOutbound: true,
    });

    // Dex and Workstation are deployed later. Permit private subnet sources now,
    // without a dependency on their security groups or on the gateway task SG.
    for (const subnet of this.vpc.privateSubnets) {
      sg.addIngressRule(
        ec2.Peer.ipv4(subnet.ipv4CidrBlock),
        ec2.Port.tcp(443),
        'Sandbox private subnet HTTPS to SSM endpoints',
      );
    }

    const services: Record<string, ec2.InterfaceVpcEndpointAwsService> = {
      Ssm: ec2.InterfaceVpcEndpointAwsService.SSM,
      SsmMessages: ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
      Ec2Messages: ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES,
    };
    for (const [name, service] of Object.entries(services)) {
      this.vpc.addInterfaceEndpoint(name + 'Endpoint', {
        service,
        privateDnsEnabled: true,
        securityGroups: [sg],
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      });
    }

    this.zone = new route53.PrivateHostedZone(this, 'PrivateZone', {
      zoneName: cfg.zone,
      vpc: this.vpc,
    });

    new cdk.CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
    new cdk.CfnOutput(this, 'VpcCidr', { value: this.vpc.vpcCidrBlock });
    new cdk.CfnOutput(this, 'HostedZoneId', { value: this.zone.hostedZoneId });
    new cdk.CfnOutput(this, 'HostedZoneName', { value: this.zone.zoneName });
    new cdk.CfnOutput(this, 'EndpointSecurityGroupId', { value: sg.securityGroupId });
  }
}
