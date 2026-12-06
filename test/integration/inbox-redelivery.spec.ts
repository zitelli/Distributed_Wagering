import "reflect-metadata";
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
} from "bun:test";
import { createTestContext, TestContext } from "./test-utils";
import { InboxMessage } from "../../src/domain/inbox/inbox-message.entity";

describe("InboxMessage deduplication (integration)", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  beforeEach(() => {
    // Discard any pending changes / managed entities left by a prior test.
    // Required because a deliberate flush() failure (test 2) leaves the
    // failed entity in the change set — MikroORM does not auto-reset it.
    ctx.em.clear();
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it("accepts the first delivery of a message id", async () => {
    const inbox = new InboxMessage();
    inbox.consumerName = "wager-sqs";
    inbox.messageId = "msg-1";

    ctx.em.persist(inbox);
    await ctx.em.flush();

    const stored = await ctx.em.findOne(InboxMessage, {
      consumerName: "wager-sqs",
      messageId: "msg-1",
    });
    expect(stored).not.toBeNull();
    expect(stored?.messageId).toBe("msg-1");
  });

  it("rejects a second insert of the same (consumer_name, message_id)", async () => {
    const duplicate = new InboxMessage();
    duplicate.consumerName = "wager-sqs";
    duplicate.messageId = "msg-1";

    ctx.em.persist(duplicate);
    await expect(ctx.em.flush()).rejects.toThrow();

    // Explicit cleanup — even with beforeEach, this makes the test
    // self-contained and readable in isolation.
    ctx.em.clear();
  });

  it("allows the same message id under a different consumer name", async () => {
    const other = new InboxMessage();
    other.consumerName = "different-consumer";
    other.messageId = "msg-1";

    ctx.em.persist(other);
    await ctx.em.flush();

    const found = await ctx.em.findOne(InboxMessage, {
      consumerName: "different-consumer",
      messageId: "msg-1",
    });
    expect(found).not.toBeNull();
  });
});
