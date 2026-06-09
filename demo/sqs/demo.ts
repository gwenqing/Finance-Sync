/**
 * SQS atomic demo — full message lifecycle against a real AWS account.
 *
 * Mirrors how the parent CampfireFinance project uses SQS: a main work queue
 * with a dead-letter queue (DLQ) behind it. Producers send messages; a consumer
 * long-polls, processes, then deletes (acks) each message. Messages that fail
 * repeatedly are moved to the DLQ instead of looping forever.
 *
 * Flow:
 *   1. Create a dead-letter queue (DLQ).
 *   2. Create a main queue with a redrive policy pointing at the DLQ
 *      (maxReceiveCount = 3 → after 3 failed receives, message goes to DLQ).
 *   3. Send a couple of messages (JSON bodies, like ProjectionMessage).
 *   4. Long-poll receive (WaitTimeSeconds) to avoid empty busy-polling.
 *   5. Delete (ack) each message after "processing" it.
 *   6. Clean up: delete both queues.
 *
 * Run:  npm run sqs
 *
 * Safe to re-run: queue names are derived from the demo prefix; the script
 * deletes what it creates. If it crashes mid-way, see "Cleanup" in sqs/README.md.
 */
import {
  SQSClient,
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SendMessageCommand,
  SendMessageBatchCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
} from "@aws-sdk/client-sqs";
import { REGION, resourceName, step } from "../shared/env.ts";

const client = new SQSClient({ region: REGION });

const mainQueueName = resourceName("projection");
const dlqName = resourceName("projection-dlq");

async function main(): Promise<void> {
  step(`Create dead-letter queue: ${dlqName}`);
  const dlq = await client.send(
    new CreateQueueCommand({ QueueName: dlqName }),
  );
  const dlqUrl = dlq.QueueUrl!;
  // We need the DLQ's ARN to reference it from the main queue's redrive policy.
  const dlqAttrs = await client.send(
    new GetQueueAttributesCommand({
      QueueUrl: dlqUrl,
      AttributeNames: ["QueueArn"],
    }),
  );
  const dlqArn = dlqAttrs.Attributes!.QueueArn;
  console.log(`DLQ ready: ${dlqArn}`);

  step(`Create main queue: ${mainQueueName}`);
  const main = await client.send(
    new CreateQueueCommand({
      QueueName: mainQueueName,
      Attributes: {
        // After 3 failed receives, SQS moves the message to the DLQ.
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn,
          maxReceiveCount: 3,
        }),
        // How long a message stays invisible after a receive (seconds).
        VisibilityTimeout: "30",
      },
    }),
  );
  const queueUrl = main.QueueUrl!;
  console.log(`main queue ready: ${queueUrl}`);

  step("Send messages");
  // One single send...
  await client.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify({ page: 1, kind: "raw-page" }),
    }),
  );
  // ...and a batch send (cheaper: up to 10 messages per call).
  await client.send(
    new SendMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: [
        { Id: "m2", MessageBody: JSON.stringify({ page: 2, kind: "raw-page" }) },
        { Id: "m3", MessageBody: JSON.stringify({ page: 3, kind: "raw-page" }) },
      ],
    }),
  );
  console.log("sent 3 messages");

  step("Receive (long poll) and process");
  let processed = 0;
  // Loop until the queue drains. Long polling waits up to 5s for messages
  // instead of returning instantly with nothing.
  while (processed < 3) {
    const res = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 5, // long poll
      }),
    );
    const messages = res.Messages ?? [];
    if (messages.length === 0) break; // nothing left within the wait window

    for (const m of messages) {
      console.log(`- processing: ${m.Body}`);
      // "Processing" succeeded → delete (ack) so it isn't redelivered.
      await client.send(
        new DeleteMessageCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: m.ReceiptHandle!,
        }),
      );
      processed++;
    }
  }
  console.log(`processed + deleted ${processed} messages`);

  step("Cleanup");
  await client.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
  await client.send(new DeleteQueueCommand({ QueueUrl: dlqUrl }));
  console.log("deleted main queue + DLQ");
}

main().catch((err) => {
  console.error("\nDemo failed:", err);
  console.error(
    `\nIf the queues were created, delete them manually:\n` +
      `  aws sqs delete-queue --queue-url $(aws sqs get-queue-url --queue-name ${mainQueueName} --query QueueUrl --output text --region ${REGION}) --region ${REGION}\n` +
      `  aws sqs delete-queue --queue-url $(aws sqs get-queue-url --queue-name ${dlqName} --query QueueUrl --output text --region ${REGION}) --region ${REGION}`,
  );
  process.exit(1);
});
