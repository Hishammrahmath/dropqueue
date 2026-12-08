import { randomUUID } from "crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { json } from "./http";

// Clients are created outside the handler so warm Lambda invocations reuse connections.
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const SIZES = ["XS", "S", "M", "L", "XL", "XXL"];

/**
 * POST /orders  { dropId, buyer }
 * Does NOT touch inventory. It records the order as PENDING and queues it, then returns 202
 * right away. That keeps this endpoint fast during a rush: the slow, careful part
 * (reserving stock) happens later in Step Functions, at whatever pace the queue allows.
 */
export const handler = async (event: APIGatewayProxyEventV2) => {
  let body: { dropId?: string; buyer?: string; size?: string };
  try {
    body = JSON.parse(event.body ?? "{}");
  } catch {
    return json(400, { error: "Body must be JSON" });
  }
  const dropId = body.dropId?.trim();
  const buyer = (body.buyer ?? "").trim().slice(0, 40) || "anonymous";
  if (!dropId) return json(400, { error: "dropId is required" });
  const size = (body.size ?? "M").toUpperCase();
  if (!SIZES.includes(size)) return json(400, { error: `size must be one of ${SIZES.join(", ")}` });

  const drop = await ddb.send(new GetCommand({ TableName: process.env.DROPS_TABLE, Key: { dropId } }));
  if (!drop.Item) return json(404, { error: "Drop not found" });
  // Cheap early exit. Not the real guard against overselling (that's the Go reserve step),
  // but it saves work once the drop is clearly gone.
  if (drop.Item.stock <= 0) return json(409, { error: "Sold out" });

  const orderId = randomUUID();
  const now = new Date();
  await ddb.send(new PutCommand({
    TableName: process.env.ORDERS_TABLE,
    Item: {
      orderId, dropId, buyer, size, status: "PENDING",
      createdAt: now.toISOString(),
      expiresAt: Math.floor(now.getTime() / 1000) + 3 * 24 * 3600, // DynamoDB TTL: auto-delete in 3 days
    },
  }));
  await sqs.send(new SendMessageCommand({
    QueueUrl: process.env.QUEUE_URL,
    MessageBody: JSON.stringify({ orderId, dropId }),
  }));

  return json(202, { orderId, status: "PENDING" });
};
