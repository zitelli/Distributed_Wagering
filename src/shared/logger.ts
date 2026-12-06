import pino from "pino";
import { CorrelationContext } from "./correlation-context";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: null,
  mixin() {
    return { correlationId: CorrelationContext.get() };
  },
  redact: {
    paths: ["payload", "req.body.amount", "*.playerId"],
    censor: "[REDACTED]",
  },
});
