import { Injectable } from "@nestjs/common";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";

export interface PublishInput {
  body: unknown;
  groupId: string; // FIFO MessageGroupId
  deduplicationId?: string; // FIFO MessageDeduplicationId
}

@Injectable()
export class SqsPublisher {
  private readonly client = new SQSClient({
    region: process.env.AWS_REGION,
    endpoint: process.env.SQS_ENDPOINT,
  });

  private readonly queueUrl = process.env.SQS_QUEUE_URL!;

  async publish({
    body,
    groupId,
    deduplicationId,
  }: PublishInput): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(body),
        MessageGroupId: groupId,
        ...(deduplicationId ? { MessageDeduplicationId: deduplicationId } : {}),
      }),
    );
  }
}
