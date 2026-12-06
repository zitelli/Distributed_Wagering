import { Controller, Get } from "@nestjs/common";
import { EntityManager } from "@mikro-orm/postgresql";
import { SQSClient, GetQueueAttributesCommand } from "@aws-sdk/client-sqs";

@Controller("health")
export class HealthController {
  private readonly sqs = new SQSClient({
    region: process.env.AWS_REGION,
    endpoint: process.env.SQS_ENDPOINT,
  });

  constructor(private readonly em: EntityManager) {}

  @Get("live") live() {
    return { status: "ok" };
  }

  @Get("ready")
  async ready() {
    await this.em.getConnection().execute("SELECT 1");
    await this.sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: process.env.SQS_QUEUE_URL!,
        AttributeNames: ["QueueArn"],
      }),
    );
    return { status: "ok", checks: ["postgres", "sqs"] };
  }
}
