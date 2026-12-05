#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import { InfrastructureStack } from '../lib/infrastructure-stack';
import { DexSandboxStack } from '../lib/dex-sandbox-stack';

const cfg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../config/sandbox.json'), 'utf8'));
const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: cfg.region };
const infra = new InfrastructureStack(app, 'GatewayInfrastructureStack', { env, cfg });
const dex = new DexSandboxStack(app, 'DexSandboxStack', { env, cfg, vpc: infra.vpc, zone: infra.zone });
dex.addDependency(infra);
for (const [key, value] of Object.entries(cfg.tags as Record<string, string>)) cdk.Tags.of(app).add(key, value);
app.synth();
