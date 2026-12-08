import type { SQSEvent, SQSBatchResponse } from "aws-lambda";
import { SFNClient, StartExecutionCommand, ExecutionAlreadyExists } from "@aws-sdk/client-sfn";

const sfn = new SFNClient({});

/**
 * Triggered by SQS with up to 10 messages at a time. Starts one Step Functions run per order.
 *
 * Two reliability details worth knowing:
 *  - The execution is NAMED after the orderId. SQS delivers "at least once", so the same message
 *    can arrive twice; Step Functions refuses a duplicate name, which makes this step idempotent.
 *  - We return only the failed messages (batchItemFailures), so SQS retries just those.
 */
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const failures: SQSBatchResponse["batchItemFailures"] = [];

  await Promise.all(event.Records.map(async (record) => {
    const { orderId, dropId } = JSON.parse(record.body);
    try {
      await sfn.send(new StartExecutionCommand({
        stateMachineArn: process.env.STATE_MACHINE_ARN,
        name: orderId,
        input: JSON.stringify({ orderId, dropId }),
      }));
    } catch (err) {
      if (err instanceof ExecutionAlreadyExists) return; // duplicate delivery: already handled
      console.error("Failed to start workflow", orderId, err);
      failures.push({ itemIdentifier: record.messageId });
    }
  }));

  return { batchItemFailures: failures };
};
