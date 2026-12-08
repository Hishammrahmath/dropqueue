import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as sources from "aws-cdk-lib/aws-lambda-event-sources";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cr from "aws-cdk-lib/custom-resources";

/**
 * DropQueue: a limited-stock merch drop that survives a burst of buyers.
 *
 * Request path:
 *   React app -> API Gateway -> placeOrder Lambda -> DynamoDB (PENDING) + SQS
 *   SQS -> startWorkflow Lambda -> Step Functions (one execution per order)
 *   Step Functions: reserve (Go Lambda) -> charge (Lambda) -> confirm / release
 */
export class DropQueueStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The DePaul UMMA x arkhived 2025-2026 merch drop. Each product has its own limited stock.
    const INITIAL_STOCK = 50;
    const PRODUCTS = [
      {
        dropId: "ummati-knit-sweater",
        name: "Ummati Knit Sweater",
        priceCents: 4000,
        color: "Black with grey lettering",
        description: "100% cotton, fully knit. UMMA embroidered around the collar, \"Ummati Ummati\" woven knit, 25-26 in the Hijri calendar on the sleeves.",
        image: "/images/ummati-knit-sweater.jpg",
      },
      {
        dropId: "patchwork-zip-hoodie",
        name: "Patchwork Zip Up Hoodie",
        priceCents: 4000,
        color: "Navy blue",
        description: "100% cotton heavyweight French terry, vintage washed. Patchwork applique \"What is written for you will not miss you\", embroidery and back screenprint.",
        image: "/images/patchwork-zip-hoodie.jpg",
      },
    ];

    // ---------- Data: two DynamoDB tables, on-demand billing (pay per request, free-tier friendly)
    const dropsTable = new dynamodb.Table(this, "Drops", {
      partitionKey: { name: "dropId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // demo project: `cdk destroy` cleans everything up
    });
    const ordersTable = new dynamodb.Table(this, "Orders", {
      partitionKey: { name: "orderId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: "expiresAt", // old demo orders delete themselves after a few days
    });

    // Seed one row per product on deploy (name, price, details, stock).
    new cr.AwsCustomResource(this, "SeedDrop", {
      onCreate: {
        service: "DynamoDB",
        action: "batchWriteItem",
        parameters: {
          RequestItems: {
            [dropsTable.tableName]: PRODUCTS.map((p) => ({
              PutRequest: {
                Item: {
                  dropId: { S: p.dropId },
                  name: { S: p.name },
                  priceCents: { N: String(p.priceCents) },
                  color: { S: p.color },
                  description: { S: p.description },
                  image: { S: p.image },
                  stock: { N: String(INITIAL_STOCK) },
                  initialStock: { N: String(INITIAL_STOCK) },
                },
              },
            })),
          },
        },
        physicalResourceId: cr.PhysicalResourceId.of("seed-umma-merch-2025"),
      },
      installLatestAwsSdk: false,
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: [dropsTable.tableArn] }),
    });

    // ---------- Queue: SQS buffers the burst. Messages that fail 3 times land in a dead-letter queue.
    const dlq = new sqs.Queue(this, "OrdersDLQ", { retentionPeriod: cdk.Duration.days(4) });
    const ordersQueue = new sqs.Queue(this, "OrdersQueue", {
      visibilityTimeout: cdk.Duration.seconds(60),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
    });

    // ---------- Lambdas (TypeScript, bundled by esbuild)
    const tsFn = (name: string, file: string, env: Record<string, string>) =>
      new nodejs.NodejsFunction(this, name, {
        entry: path.join(__dirname, "../lambda", file),
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: cdk.Duration.seconds(10),
        environment: env,
        bundling: { minify: true, sourceMap: true },
      });

    const placeOrderFn = tsFn("PlaceOrder", "placeOrder.ts", {
      ORDERS_TABLE: ordersTable.tableName,
      DROPS_TABLE: dropsTable.tableName,
      QUEUE_URL: ordersQueue.queueUrl,
    });
    const getOrderFn = tsFn("GetOrder", "getOrder.ts", { ORDERS_TABLE: ordersTable.tableName });
    const getDropFn = tsFn("GetDrop", "getDrop.ts", { DROPS_TABLE: dropsTable.tableName });
    const chargePaymentFn = tsFn("ChargePayment", "chargePayment.ts", { DECLINE_RATE: "0.1" });

    // Go Lambda: the inventory reservation, the one place where overselling could happen.
    // Built by `npm run build:go` into services/reserve/dist/bootstrap.
    const reserveFn = new lambda.Function(this, "ReserveInventory", {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      architecture: lambda.Architecture.ARM_64,
      handler: "bootstrap",
      code: lambda.Code.fromAsset(path.join(__dirname, "../../services/reserve/dist")),
      memorySize: 128,
      timeout: cdk.Duration.seconds(10),
      environment: { DROPS_TABLE: dropsTable.tableName, ORDERS_TABLE: ordersTable.tableName },
    });

    ordersTable.grantReadWriteData(placeOrderFn);
    dropsTable.grantReadData(placeOrderFn);
    ordersQueue.grantSendMessages(placeOrderFn);
    ordersTable.grantReadData(getOrderFn);
    dropsTable.grantReadData(getDropFn);
    dropsTable.grantReadWriteData(reserveFn);
    ordersTable.grantReadWriteData(reserveFn);

    // ---------- Step Functions: the order workflow
    // Retries use exponential backoff with FULL jitter: under a burst, hundreds of orders compete for the
    // same Drops row, and random delays spread their retries out instead of colliding again in lockstep.
    const busyRetry = { interval: cdk.Duration.seconds(1), backoffRate: 2, maxAttempts: 8,
      maxDelay: cdk.Duration.seconds(5), jitterStrategy: sfn.JitterType.FULL };
    const lambdaBusy = ["Lambda.ServiceException", "Lambda.AWSLambdaException", "Lambda.SdkClientException",
      "Lambda.TooManyRequestsException"];
    // Errors where DynamoDB guarantees the write did NOT happen, so retrying can never apply it twice.
    const dynamoBusy = ["DynamoDB.TransactionConflictException", "DynamoDB.ThrottlingException",
      "DynamoDB.ProvisionedThroughputExceededException", "DynamoDB.RequestLimitExceededException"];

    const reserve = new tasks.LambdaInvoke(this, "Reserve inventory", {
      lambdaFunction: reserveFn,
      payloadResponseOnly: true,
      resultPath: "$.reservation",
    }).addRetry(busyRetry); // safe to retry anything: the Go step is idempotent (order must still be PENDING)
    const charge = new tasks.LambdaInvoke(this, "Charge payment", {
      lambdaFunction: chargePaymentFn,
      payloadResponseOnly: true,
      resultPath: "$.payment",
    }).addRetry({ ...busyRetry, errors: lambdaBusy });

    // These steps talk to DynamoDB directly (no Lambda needed): Step Functions "SDK integrations".
    const setStatus = (id: string, status: string) =>
      new tasks.DynamoUpdateItem(this, id, {
        table: ordersTable,
        key: { orderId: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt("$.orderId")) },
        updateExpression: "SET #s = :s, updatedAt = :t",
        expressionAttributeNames: { "#s": "status" },
        expressionAttributeValues: {
          ":s": tasks.DynamoAttributeValue.fromString(status),
          ":t": tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt("$$.State.EnteredTime")),
        },
        resultPath: sfn.JsonPath.DISCARD,
      }).addRetry({ ...busyRetry, errors: dynamoBusy });

    const releaseStock = new tasks.DynamoUpdateItem(this, "Release inventory", {
      table: dropsTable,
      key: { dropId: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.stringAt("$.dropId")) },
      updateExpression: "SET stock = stock + :one",
      expressionAttributeValues: { ":one": tasks.DynamoAttributeValue.fromNumber(1) },
      resultPath: sfn.JsonPath.DISCARD,
    }).addRetry({ ...busyRetry, errors: dynamoBusy });

    const confirmed = setStatus("Mark CONFIRMED", "CONFIRMED").next(new sfn.Succeed(this, "Order confirmed"));
    const soldOut = setStatus("Mark SOLD_OUT", "SOLD_OUT").next(new sfn.Succeed(this, "Sold out"));
    const declined = releaseStock
      .next(setStatus("Mark PAYMENT_FAILED", "PAYMENT_FAILED"))
      .next(new sfn.Succeed(this, "Payment declined"));

    // Safety nets, so no order is ever left stuck and no unit is ever stranded:
    //  - charge still failing after retries: put the unit back and mark PAYMENT_FAILED (same path as a decline).
    //  - reserve still failing after retries: the transaction is all-or-nothing, so no stock was taken;
    //    just tell the buyer it failed instead of leaving the order PENDING forever.
    charge.addCatch(releaseStock, { resultPath: "$.error" });
    reserve.addCatch(setStatus("Mark FAILED", "FAILED").next(new sfn.Succeed(this, "Order failed")),
      { resultPath: "$.error" });

    const definition = reserve.next(
      new sfn.Choice(this, "Got stock?")
        .when(sfn.Condition.booleanEquals("$.reservation.reserved", true),
          charge.next(
            new sfn.Choice(this, "Paid?")
              .when(sfn.Condition.booleanEquals("$.payment.approved", true), confirmed)
              .otherwise(declined)))
        .otherwise(soldOut)
    );

    const stateMachine = new sfn.StateMachine(this, "OrderWorkflow", {
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      stateMachineType: sfn.StateMachineType.STANDARD, // shows each order's run, step by step, in the console
      timeout: cdk.Duration.minutes(2),
    });

    // SQS -> Lambda -> start one workflow run per order.
    const startWorkflowFn = tsFn("StartWorkflow", "startWorkflow.ts", {
      STATE_MACHINE_ARN: stateMachine.stateMachineArn,
    });
    stateMachine.grantStartExecution(startWorkflowFn);
    startWorkflowFn.addEventSource(new sources.SqsEventSource(ordersQueue, {
      batchSize: 10,
      reportBatchItemFailures: true, // only failed messages get retried, not the whole batch
    }));

    // ---------- HTTP API (API Gateway v2), throttled so a public demo can't run up a bill
    const api = new apigw.HttpApi(this, "Api", {
      corsPreflight: {
        allowOrigins: ["*"],
        allowMethods: [apigw.CorsHttpMethod.GET, apigw.CorsHttpMethod.POST],
        allowHeaders: ["content-type"],
      },
    });
    const stage = api.defaultStage!.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 200, throttlingRateLimit: 100 };

    api.addRoutes({ path: "/drops/{dropId}", methods: [apigw.HttpMethod.GET],
      integration: new integrations.HttpLambdaIntegration("GetDropInt", getDropFn) });
    api.addRoutes({ path: "/orders", methods: [apigw.HttpMethod.POST],
      integration: new integrations.HttpLambdaIntegration("PlaceOrderInt", placeOrderFn) });
    api.addRoutes({ path: "/orders/{orderId}", methods: [apigw.HttpMethod.GET],
      integration: new integrations.HttpLambdaIntegration("GetOrderInt", getOrderFn) });

    // ---------- Front end: private S3 bucket served through CloudFront (HTTPS, CDN)
    const siteBucket = new s3.Bucket(this, "Site", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const cdn = new cloudfront.Distribution(this, "Cdn", {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      defaultRootObject: "index.html",
    });
    new s3deploy.BucketDeployment(this, "DeploySite", {
      destinationBucket: siteBucket,
      distribution: cdn,
      sources: [
        s3deploy.Source.asset(path.join(__dirname, "../../web/dist")),
        // The React app reads its API URL from this file at runtime, so no rebuild is needed per stage.
        s3deploy.Source.jsonData("config.json", { apiUrl: api.apiEndpoint, dropIds: PRODUCTS.map((p) => p.dropId) }),
      ],
    });

    new cdk.CfnOutput(this, "SiteUrl", { value: `https://${cdn.distributionDomainName}` });
    new cdk.CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });
    new cdk.CfnOutput(this, "DropsTableName", { value: dropsTable.tableName });
    new cdk.CfnOutput(this, "OrdersTableName", { value: ordersTable.tableName });
    new cdk.CfnOutput(this, "StateMachineArn", { value: stateMachine.stateMachineArn });
  }
}
