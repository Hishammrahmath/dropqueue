/**
 * Put every product back to full stock so you can run the demo or load test again.
 * Uses your own AWS credentials (it is NOT exposed through the public API).
 *
 *   npx tsx scripts/reset.ts <DropsTableName> [stock=50]
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const PRODUCTS = ["ummati-knit-sweater", "patchwork-zip-hoodie"];
const [table, stockArg = "50"] = process.argv.slice(2);
if (!table) { console.error("usage: tsx scripts/reset.ts <DropsTableName> [stock]"); process.exit(1); }
const stock = Number(stockArg);
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

Promise.all(PRODUCTS.map((dropId) => ddb.send(new UpdateCommand({
  TableName: table, Key: { dropId },
  UpdateExpression: "SET stock = :s, initialStock = :s", ExpressionAttributeValues: { ":s": stock },
})).then(() => console.log(`Reset ${dropId} to ${stock} in stock.`))))
  .catch((err) => { console.error(err.message); process.exit(1); });
