import { IsDefined, IsString, Matches, ValidateNested } from "class-validator";
import { Type } from "class-transformer";

export class MoneyDto {
  @Matches(/^\d+(\.\d{1,2})?$/, {
    message: "amount must be a decimal string with up to 2 decimal places",
  })
  amount!: string;

  @Matches(/^[A-Z]{3}$/, { message: "currency must be a 3-letter ISO code" })
  currency!: string;
}

export class CreateWalletDto {
  @IsDefined()
  @IsString()
  playerId!: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => MoneyDto)
  initialBalance!: MoneyDto;
}
