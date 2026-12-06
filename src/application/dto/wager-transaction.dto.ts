import {
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { WagerTransactionType } from "../../domain/wager-transaction/enums";

class MoneyDto {
  @Matches(/^\d+(\.\d{1,2})?$/) amount!: string;
  @Matches(/^[A-Z]{3}$/) currency!: string;
}

export class WagerTransactionDto {
  @IsString() providerId!: string;
  @IsString() externalTransactionId!: string;
  @IsString() playerId!: string;
  @IsString() walletId!: string;
  @IsString() roundId!: string;
  @IsString() gameId!: string;
  @IsEnum(WagerTransactionType) kind!: WagerTransactionType;
  @ValidateNested() @Type(() => MoneyDto) money!: MoneyDto;
  @IsOptional() @IsString() referenceExternalTransactionId?: string;
}
