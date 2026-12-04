import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export class InfrastructureStack extends cdk.Stack {
  readonly vpc: ec2.Vpc;
  readonly zone: route53.PrivateHostedZone;
  constructor(scope: Construct, id: string, props: cdk.StackProps & { cfg: any }) {
    super(scope, id, props);
    const cfg = props.cfg;
    this.vpc = new ec2.Vpc(this, 'SandboxVpc', {
      vpcName: 'claude-gateway-test-vpc',
      ipAddresses: ec2.IpAddresses.cidr(cfg.vpcCidr),
      maxAzs: 2, natGateways: 1,
      enableDnsHostnames: true, enableDnsSupport: true,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
    });
    const sg = new ec2.SecurityGroup(this, 'SharedEndpointSg', { vpc: this.vpc });
    // Independent of the Gateway task SG, which does not exist until deploy.sh pass 2.
    sg.addIngressRule(ec2.Peer.ipv4(cfg.vpcCidr), ec2.Port.tcp(443), 'VPC workload HTTPS');
    const services: Record<string, ec2.InterfaceVpcEndpointAwsService> = {
      BedrockRuntime: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      SecretsManager: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      EcrApi: ec2.InterfaceVpcEndpointAwsService.ECR,
      EcrDocker: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
      CloudWatchLogs: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      CloudWatchMonitoring: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING,
      Ssm: ec2.InterfaceVpcEndpointAwsService.SSM,
      SsmMessages: ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
      Ec2Messages: ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES,
    };
    for (const [name, service] of Object.entries(services)) {
      this.vpc.addInterfaceEndpoint(name + 'Endpoint', {
        service, privateDnsEnabled: true, securityGroups: [sg],
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      });
    }
    this.vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    this.zone = new route53.PrivateHostedZone(this, 'PrivateZone', { zoneName: cfg.zone, vpc: this.vpc });
    new cdk.CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
    new cdk.CfnOutput(this, 'VpcCidr', { value: cfg.vpcCidr });
    new cdk.CfnOutput(this, 'HostedZoneId', { value: this.zone.hostedZoneId });
    new cdk.CfnOutput(this, 'HostedZoneName', { value: this.zone.zoneName });
    new cdk.CfnOutput(this, 'EndpointSecurityGroupId', { value: sg.securityGroupId });
  }
}
