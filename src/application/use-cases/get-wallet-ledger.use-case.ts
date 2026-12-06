import { Injectable } from "@nestjs/common";
import { EntityManager } from "@mikro-orm/postgresql";
import { WalletLedgerEntry } from "../../domain/ledger/wallet-ledger-entry.entity";
import { Wallet } from "../../domain/wallet/wallet.entity"; // ← add this import

export interface LedgerItem {
  id: string;
  transactionId: string;
  direction: string;
  amount: string;
  currency: string;
  balanceBefore: string;
  balanceAfter: string;
  createdAt: string;
}

export interface LedgerPage {
  items: LedgerItem[];
  nextCursor: string | null;
}

interface DecodedCursor {
  createdAt: Date;
  id: string;
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");
}

function decodeCursor(cursor: string): DecodedCursor {
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  const sep = raw.indexOf("|");
  if (sep === -1) throw new Error("INVALID_CURSOR");
  const createdAt = new Date(raw.slice(0, sep));
  const id = raw.slice(sep + 1);
  if (!id || Number.isNaN(createdAt.getTime()))
    throw new Error("INVALID_CURSOR");
  return { createdAt, id };
}

@Injectable()
export class GetWalletLedgerUseCase {
  constructor(private readonly em: EntityManager) {}

  async execute(
    walletId: string,
    cursor?: string,
    limit = 50,
  ): Promise<LedgerPage> {
    // 1. Wallet must exist — otherwise a typo'd id returns an empty 200 page.
    const walletExists = await this.em.count(Wallet, { id: walletId });
    if (!walletExists) throw new Error("WALLET_NOT_FOUND");

    // 2. Validate pagination input.
    const take = Math.min(Math.max(Number(limit) || 50, 1), 100);

    // 3. Cursor → WHERE clause (keyset pagination).
    const where: Record<string, any> = { walletId };
    if (cursor) {
      const { createdAt, id } = decodeCursor(cursor);
      where.$or = [
        { createdAt: { $lt: createdAt } },
        { createdAt, id: { $lt: id } },
      ];
    }

    // 4. Fetch one extra row to know whether a next page exists.
    const rows = await this.em.find(WalletLedgerEntry, where, {
      orderBy: { createdAt: "desc", id: "desc" },
      limit: take + 1,
    });

    const hasNext = rows.length > take;
    const page = hasNext ? rows.slice(0, take) : rows;
    const last = page[page.length - 1];

    return {
      items: page.map((r) => ({
        id: r.id,
        transactionId: r.transactionId,
        direction: r.direction,
        amount: r.amount,
        currency: r.currency,
        balanceBefore: r.balanceBefore,
        balanceAfter: r.balanceAfter,
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor:
        hasNext && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }
}
