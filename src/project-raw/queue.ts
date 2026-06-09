import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

import type { ProjectionMessage, ProjectionQueue } from "./types.js";

export class SqsProjectionQueue implements ProjectionQueue {
  private readonly client: SQSClient;
  private readonly queueUrl: string;

  constructor(queueUrl = process.env.PROJECTION_QUEUE_URL ?? "", client?: SQSClient) {
    this.queueUrl = queueUrl;
    this.client = client ?? new SQSClient({});
  }

  async send(message: ProjectionMessage): Promise<void> {
    if (!this.queueUrl) {
      throw new Error("PROJECTION_QUEUE_URL is required");
    }
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
      }),
    );
  }
}
