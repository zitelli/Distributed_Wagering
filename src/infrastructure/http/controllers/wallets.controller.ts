import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  ParseUUIDPipe,
} from "@nestjs/common";
import { CreateWalletUseCase } from "../../../application/use-cases/create-wallet.use-case";
import { GetWalletUseCase } from "../../../application/use-cases/get-wallet.use-case";
import { GetWalletLedgerUseCase } from "../../../application/use-cases/get-wallet-ledger.use-case";
import { ReconcileWalletUseCase } from "../../../application/use-cases/reconcile-wallet.use-case";
import { CreateWalletDto } from "../../../application/dto/create-wallet.dto";
import { Money } from "../../../domain/money/money";

@Controller("wallets")
export class WalletsController {
  constructor(
    private readonly create: CreateWalletUseCase,
    private readonly get: GetWalletUseCase,
    private readonly ledger: GetWalletLedgerUseCase,
    private readonly reconcile: ReconcileWalletUseCase,
  ) {}

  @Post()
  async createWallet(@Body() dto: CreateWalletDto) {
    const wallet = await this.create.execute({
      playerId: dto.playerId,
      initialBalance: Money.from(dto.initialBalance),
    });
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balanceValue.toJSON(),
      version: wallet.version,
    };
  }

  @Get(":walletId")
  async findOne(@Param("walletId", new ParseUUIDPipe()) id: string) {
    const wallet = await this.get.execute(id);
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: { amount: wallet.balance, currency: wallet.currency },
      version: wallet.version,
    };
  }

  @Get(":walletId/ledger")
  async listLedger(
    @Param("walletId", new ParseUUIDPipe()) id: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit = "50",
  ) {
    return this.ledger.execute(id, cursor, Number(limit));
  }

  @Post(":walletId/reconciliation")
  async reconcileWallet(@Param("walletId", new ParseUUIDPipe()) id: string) {
    return this.reconcile.execute(id);
  }
}
