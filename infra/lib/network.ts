import { RemovalPolicy } from "aws-cdk-lib";
import { IpAddresses, SecurityGroup, SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";
import type { AppResourceNames } from "./naming.ts";

// ネットワーク: VPC・出口の無い 2 つのサブネット・進行表の DB の SG。
// NAT・インターネットゲートウェイ・エンドポイントは置かない。DB へは Data API で打ち、VPC の中から接続する者はいない

// 4 つのサブネット（2 つの AZ に公開と出口の無いものを 1 つずつ）を VPC の範囲で等しく切る接頭辞の長さ。
// 公開のサブネットは作らないが、その範囲を取っておき、出口の無いサブネットの範囲を前の設置と同じに保つ
export function subnetMask(cidr: string): number {
  const length = Number(cidr.split("/")[1]);
  if (!Number.isInteger(length)) throw new Error(`CIDR の接頭辞の長さが読めない: ${JSON.stringify(cidr)}`);
  return length + 2;
}

export type NetworkProps = { cidr: string; names: AppResourceNames };

export class Network extends Construct {
  readonly vpc: Vpc;
  // 進行表の DB の SG。受け入れの規則を持たない
  readonly dbSecurityGroup: SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkProps) {
    super(scope, id);
    const mask = subnetMask(props.cidr);

    // AZ はスタックの availabilityZones（Fn::GetAZs の先頭の 2 つ）から受け、合成で lookup しない
    this.vpc = new Vpc(this, "Vpc", {
      vpcName: props.names.vpc,
      ipAddresses: IpAddresses.cidr(props.cidr),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        // 範囲だけを取っておき、資源は作らない。外すと出口の無いサブネットの範囲がずれ、DB の残るサブネットの置き換えになる
        { name: "public", subnetType: SubnetType.PUBLIC, cidrMask: mask, reserved: true },
        { name: "isolated", subnetType: SubnetType.PRIVATE_ISOLATED, cidrMask: mask },
      ],
      // 既定の SG の規則を外し、だれも使わない SG に通り道を残さない
      restrictDefaultSecurityGroup: true,
    });

    // SG の説明は EC2 が ASCII の一部の文字だけを受ける。説明を変えると SG の置き換えになり、名前を固定した残す SG の更新が失敗するため、前の文のまま保つ
    this.dbSecurityGroup = new SecurityGroup(this, "DbSecurityGroup", {
      vpc: this.vpc,
      securityGroupName: props.names.dbSecurityGroup,
      description: "Progress DB: ingress 5432 from runner tasks only",
      allowAllOutbound: false,
    });

    // 進行表の DB はスタックを消しても残す。DB の ENI が残る出口の無いサブネット・DB の SG・VPC は、
    // 消そうとすると EC2 が使用中として拒み、スタックの削除が DELETE_FAILED になるため、同じく残す
    this.vpc.applyRemovalPolicy(RemovalPolicy.RETAIN);
    for (const subnet of this.vpc.isolatedSubnets) subnet.applyRemovalPolicy(RemovalPolicy.RETAIN);
    this.dbSecurityGroup.applyRemovalPolicy(RemovalPolicy.RETAIN);
  }
}
