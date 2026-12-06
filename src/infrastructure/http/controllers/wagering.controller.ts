import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  ParseUUIDPipe,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { WagerTransactionDto } from "../../../application/dto/wager-transaction.dto";
import { ProcessWagerTransactionUseCase } from "../../../application/use-cases/process-wager-transaction.use-case";
import { GetTransactionUseCase } from "../../../application/use-cases/get-transaction.use-case";
import { CorrelationContext } from "../../../shared/correlation-context";

@Controller("wagering/transactions")
export class WageringController {
  constructor(
    private readonly process: ProcessWagerTransactionUseCase,
    private readonly get: GetTransactionUseCase,
  ) {}

  @Post()
  async create(
    @Body() dto: WagerTransactionDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const correlationId = CorrelationContext.get() ?? crypto.randomUUID();
    const result = await this.process.execute(
      dto,
      correlationId,
      idempotencyKey,
    );

    // Spec §9 — status codes distinguish business rejection from transport errors
    res.status(
      result.txn.status === "REJECTED"
        ? 422
        : result.txn.status === "PENDING_REFERENCE"
          ? 202
          : 201,
    );

    return {
      transactionId: result.txn.id,
      status: result.txn.status,
      balance: {
        amount: result.balanceAfter ?? result.txn.balanceAfter ?? "0.00",
        currency: dto.money.currency,
      },
      idempotentReplay: result.replayed,
      failureCode: result.txn.failureCode ?? null,
    };
  }

  @Get(":transactionId")
  async find(@Param("transactionId", new ParseUUIDPipe()) id: string) {
    return this.get.execute(id);
  }
}
