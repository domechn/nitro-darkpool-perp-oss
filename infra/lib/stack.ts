import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as targets from 'aws-cdk-lib/aws-elasticloadbalancingv2-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as waf from 'aws-cdk-lib/aws-wafv2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export interface Props extends cdk.StackProps {
  appDir: string;
  allowedCidr: string;
  relayerSecretArn: string;
  bpaExclusion: boolean;
  certificateArn: string;
  domainName: string;
  pcr0Allow: string[];
  replaceNonce: string;
  chain: Record<string, string>;
}

export class NitroDarkpoolStack extends cdk.Stack {
  constructor(scope: Construct, id: string, p: Props) {
    super(scope, id, p);

    // allowedCidr: one or more comma-separated IPv4 CIDRs (the owner's egress segment(s)); never 0.0.0.0/0.
    const cidrs = p.allowedCidr.split(',').map((c) => c.trim()).filter(Boolean);
    if (!cidrs.length || cidrs.some((c) => !/^\d+\.\d+\.\d+\.\d+\/(1[6-9]|2\d|3[0-2])$/.test(c)))
      throw new Error('context allowedCidr must be comma-separated IPv4 CIDRs with prefix /16../32; use deploy.sh');
    if (p.certificateArn && !/^arn:aws[\w-]*:acm:[\w-]+:\d{12}:certificate\/[\w-]+$/.test(p.certificateArn)) throw new Error('context certificateArn is not an ACM certificate ARN');
    if (p.domainName && !/^[a-z0-9.-]+$/.test(p.domainName)) throw new Error('context domainName is not a hostname');
    if (p.pcr0Allow.some((x) => !/^[0-9a-f]{96}$/.test(x))) throw new Error('context pcr0Allow must be comma-separated 96-hex PCR0 values');
    if (!/^[\w-]*$/.test(p.replaceNonce)) throw new Error('context replaceNonce must be [A-Za-z0-9_-]');
    for (const [k, v] of Object.entries(p.chain)) if (/[\s"'$`\\]/.test(v)) throw new Error(`bad characters in ${k}`);

    const appDir = path.resolve(process.cwd(), p.appDir);
    if (!fs.existsSync(path.join(appDir, 'enclave', 'Dockerfile')) || !fs.existsSync(path.join(appDir, 'host', 'package.json')))
      throw new Error(`${appDir} must contain enclave/Dockerfile and host/package.json`);

    const asset = new s3assets.Asset(this, 'AppSource', {
      path: appDir,
      exclude: ['node_modules', '**/node_modules', 'target', '**/target', '.git', '**/.git', '*.key', '**/*.key', '*.pem', '.env', '**/.env', 'cdk.out', 'out', 'cache', 'broadcast', '.run', '**/.run', '*.mnemonic', '**/*.mnemonic', 'enclave/darkpool-enclave'],
    });

    const relayer = p.relayerSecretArn
      ? secrets.Secret.fromSecretCompleteArn(this, 'Relayer', p.relayerSecretArn)
      : new secrets.Secret(this, 'Relayer', {
          description: 'Darkpool relayer private key (hex, 64 chars)',
          generateSecretString: { passwordLength: 64, excludePunctuation: true, excludeUppercase: true, excludeCharacters: 'ghijklmnopqrstuvwxyz' },
        });

    const mmKey = new secrets.Secret(this, 'MmKey', {
      description: 'Darkpool market-maker private key (hex, 64 chars)',
      generateSecretString: { passwordLength: 64, excludePunctuation: true, excludeUppercase: true, excludeCharacters: 'ghijklmnopqrstuvwxyz' },
    });

    const pcrParam = new ssm.StringParameter(this, 'Pcr', {
      parameterName: '/nitro-darkpool/pcr',
      stringValue: 'pending',
      description: 'Enclave PCR0/1/2 recorded by the instance at boot',
    });

    // Dedicated public-only VPC (no NAT; the instance gets a public IP for outbound only, nothing can reach it directly).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    // Only for regions where VPC Block Public Access is on; default off (context bpaExclusion=true).
    const bpa = p.bpaExclusion
      ? new ec2.CfnVPCBlockPublicAccessExclusion(this, 'BpaExclusion', { vpcId: vpc.vpcId, internetGatewayExclusionMode: 'allow-bidirectional' })
      : undefined;

    const albSg = new ec2.SecurityGroup(this, 'AlbSg', { vpc, description: 'ALB: 80 from allowedCidr only', allowAllOutbound: false });
    // The SG description is immutable (changing it replaces the SG), so it still says 80 when 443 is open too.
    for (const c of cidrs) albSg.addIngressRule(ec2.Peer.ipv4(c), ec2.Port.tcp(80), 'owner segment');
    if (p.certificateArn) for (const c of cidrs) albSg.addIngressRule(ec2.Peer.ipv4(c), ec2.Port.tcp(443), 'owner segment https');
    const sg = new ec2.SecurityGroup(this, 'Sg', { vpc, description: 'Darkpool host: 8080 from ALB SG only', allowAllOutbound: true });
    sg.addIngressRule(albSg, ec2.Port.tcp(8080), 'from ALB');
    albSg.addEgressRule(sg, ec2.Port.tcp(8080), 'to host');

    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    asset.grantRead(role);
    relayer.grantRead(role);
    mmKey.grantRead(role);
    pcrParam.grantWrite(role);

    // Sealed enclave state snapshots (AES-GCM under a key only the allowlisted enclave can derive), one object per batch.
    // Private, encrypted at rest, TLS only; only the instance role can read or write. Survives instance replacement.
    const snapBucket = new s3.Bucket(this, 'Snapshots', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    cdk.Tags.of(snapBucket).add('Project', 'NitroDarkpool');
    // Instance role: read/write objects and list, nothing else (no delete, no policy changes).
    role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject', 's3:PutObject'], resources: [snapBucket.arnForObjects('*')] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [snapBucket.bucketArn] }));

    // Master secret sealing key. Only an enclave whose image (PCR0) is allowlisted can unseal; the parent instance,
    // its role and account admins cannot get the plaintext, and ReEncrypt is closed as an export path.
    const enclaveUse = p.pcr0Allow.length
      ? [new iam.PolicyStatement({
          sid: 'EnclaveWithAllowlistedImage',
          principals: [role],
          actions: ['kms:GenerateDataKey', 'kms:Decrypt'],
          resources: ['*'],
          conditions: { StringEqualsIgnoreCase: { 'kms:RecipientAttestation:ImageSha384': p.pcr0Allow } },
        })]
      : [];
    const msKey = new kms.Key(this, 'MasterSecretKey', {
      description: 'Seals the darkpool enclave master secret (Nitro attestation required)',
      enableKeyRotation: true, // old key material stays available, so the stored CiphertextBlob still decrypts
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      policy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({ sid: 'AccountAdministration', principals: [new iam.AccountRootPrincipal()], actions: ['kms:*'], resources: ['*'] }),
          ...enclaveUse,
          new iam.PolicyStatement({
            sid: 'DenyDecryptWithoutAttestation', effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()],
            actions: ['kms:Decrypt'], resources: ['*'],
            conditions: { Null: { 'kms:RecipientAttestation:ImageSha384': 'true' } },
          }),
          new iam.PolicyStatement({ sid: 'DenyReEncrypt', effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()], actions: ['kms:ReEncrypt*'], resources: ['*'] }),
        ],
      }),
    });
    cdk.Tags.of(msKey).add('Project', 'NitroDarkpool');
    const msParam = `/nitro-darkpool/ms-ciphertext`;
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:PutParameter'],
      resources: [cdk.Arn.format({ service: 'ssm', resource: 'parameter', resourceName: msParam.slice(1) }, this)],
    }));

    // User data only runs on first boot, so a new app source or env must give a fresh instance (new enclave keys).
    // The construct id carries a hash of everything user data depends on; a changed id replaces the instance and
    // keeps getLogicalId() (used by cfn-signal) correct. (userDataCausesReplacement renames the resource after
    // the token is resolved, so cfn-signal would target the old name.)
    const script = fs.readFileSync(path.join(__dirname, 'bootstrap.sh'), 'utf8');
    const bootHash = crypto.createHash('sha256').update(script).update(asset.assetHash).update(p.replaceNonce).update(JSON.stringify(p.chain)).digest('hex').slice(0, 8);
    const instance = new ec2.Instance(this, `Host${bootHash}`, {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: true,
      instanceType: new ec2.InstanceType('m6i.xlarge'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.X86_64 }),
      securityGroup: sg,
      role,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(40, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }],
    });
    if (bpa) instance.node.addDependency(bpa);
    const cfn = instance.node.defaultChild as ec2.CfnInstance;
    cfn.enclaveOptions = { enabled: true };
    // Hop limit 1: containers on the instance (the docker build of the enclave image) cannot reach the role credentials.
    cfn.addPropertyOverride('MetadataOptions', { HttpTokens: 'required', HttpPutResponseHopLimit: 1, HttpEndpoint: 'enabled' });
    cfn.cfnOptions.creationPolicy = { resourceSignal: { count: 1, timeout: 'PT40M' } };

    const vars: Record<string, string> = {
      STACK: this.stackName,
      REGION: this.region,
      LOGICAL_ID: this.getLogicalId(cfn),
      ASSET_URL: asset.s3ObjectUrl,
      PCR_PARAM: pcrParam.parameterName,
      SECRET_ID: relayer.secretArn,
      MM_SECRET_ID: mmKey.secretArn,
      RPC_URL: p.chain.RPC_URL,
      CHAIN_ID: p.chain.CHAIN_ID,
      VAULT_ADDRESS: p.chain.VAULT_ADDRESS,
      REGISTRY_ADDRESS: p.chain.REGISTRY_ADDRESS,
      USDT_ADDRESS: p.chain.USDT_ADDRESS,
      START_BLOCK: p.chain.START_BLOCK,
      INDEX_MODE: p.chain.INDEX_MODE,
      KMS_KEY_ID: msKey.keyArn,
      MS_PARAM: msParam,
      SNAPSHOT_BUCKET: snapBucket.bucketName,
      INSURANCE_ADDRESS: p.chain.INSURANCE_ADDRESS,
    };
    let rendered = script;
    for (const [k, v] of Object.entries(vars)) rendered = rendered.split(`__${k}__`).join(v);
    instance.userData.addCommands(rendered);

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', { vpc, internetFacing: true, securityGroup: albSg, dropInvalidHeaderFields: true });
    const targetProps: elbv2.AddApplicationTargetsProps = {
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [new targets.InstanceTarget(instance, 8080)],
      healthCheck: { path: '/health', healthyHttpCodes: '200', interval: cdk.Duration.seconds(15), healthyThresholdCount: 2 },
    };
    if (p.certificateArn) {
      alb.addListener('Https', {
        port: 443, open: false,
        certificates: [acm.Certificate.fromCertificateArn(this, 'Cert', p.certificateArn)],
        sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      }).addTargets('Host', targetProps);
      alb.addListener('Http', {
        port: 80, open: false,
        defaultAction: elbv2.ListenerAction.redirect({ protocol: 'HTTPS', port: '443', permanent: true }),
      });
    } else {
      alb.addListener('Http', { port: 80, open: false }).addTargets('Host', targetProps);
    }
    // WAF: default Block, single Allow rule = allowedCidr.
    const ipSet = new waf.CfnIPSet(this, 'AllowedIps', { scope: 'REGIONAL', ipAddressVersion: 'IPV4', addresses: cidrs });
    const acl = new waf.CfnWebACL(this, 'Acl', {
      scope: 'REGIONAL',
      defaultAction: { block: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: 'NitroDarkpoolAcl', sampledRequestsEnabled: true },
      rules: [{
        name: 'AllowOwnerSegment', priority: 0, action: { allow: {} },
        statement: { ipSetReferenceStatement: { arn: ipSet.attrArn } },
        visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: 'AllowOwnerSegment', sampledRequestsEnabled: true },
      }],
    });
    new waf.CfnWebACLAssociation(this, 'AclAssoc', { resourceArn: alb.loadBalancerArn, webAclArn: acl.attrArn });

    new cdk.CfnOutput(this, 'Url', { value: p.certificateArn ? `https://${p.domainName || alb.loadBalancerDnsName}` : `http://${alb.loadBalancerDnsName}` });
    new cdk.CfnOutput(this, 'AlbDns', { value: alb.loadBalancerDnsName });
    new cdk.CfnOutput(this, 'SnapshotBucket', { value: snapBucket.bucketName });
    new cdk.CfnOutput(this, 'KmsKeyArn', { value: msKey.keyArn });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new cdk.CfnOutput(this, 'PcrParameter', { value: pcrParam.parameterName });
    new cdk.CfnOutput(this, 'RelayerSecretArn', { value: relayer.secretArn });
  }
}
