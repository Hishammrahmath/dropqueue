import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { json } from "./http";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** GET /orders/{orderId}: the front end polls this until the status is final. */
export const handler = async (event: APIGatewayProxyEventV2) => {
  const orderId = event.pathParameters?.orderId;
  const res = await ddb.send(new GetCommand({ TableName: process.env.ORDERS_TABLE, Key: { orderId } }));
  if (!res.Item) return json(404, { error: "Order not found" });
  const { buyer, size, status, createdAt, updatedAt, dropId } = res.Item;
  return json(200, { orderId, dropId, buyer, size, status, createdAt, updatedAt });
};
