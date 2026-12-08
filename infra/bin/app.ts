import * as cdk from "aws-cdk-lib";
import { DropQueueStack } from "../lib/dropqueue-stack";

const app = new cdk.App();
new DropQueueStack(app, "DropQueue", {
  // Uses whatever account/region your AWS CLI profile points at.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
