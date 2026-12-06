import { Controller, Get, Param } from "@nestjs/common";
import { GetTransactionByExternalIdUseCase } from "../../../application/use-cases/get-transaction-by-external-id.use-case";

@Controller("providers")
export class ProvidersController {
  constructor(
    private readonly getByExternalId: GetTransactionByExternalIdUseCase,
  ) {}

  @Get(":providerId/wagering/transactions/:externalTransactionId")
  find(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
  ) {
    return this.getByExternalId.execute(providerId, externalTransactionId);
  }
}
