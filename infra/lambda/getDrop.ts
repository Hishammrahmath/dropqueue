import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { json } from "./http";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** GET /drops/{dropId}: name, price, and live stock count. */
export const handler = async (event: APIGatewayProxyEventV2) => {
  const dropId = event.pathParameters?.dropId;
  // Strongly consistent read: the stock shown is never older than the last reservation.
  const res = await ddb.send(new GetCommand({ TableName: process.env.DROPS_TABLE, Key: { dropId }, ConsistentRead: true }));
  if (!res.Item) return json(404, { error: "Drop not found" });
  return json(200, res.Item);
};
