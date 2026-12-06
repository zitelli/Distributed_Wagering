import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from "@nestjs/common";

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  catch(exception: any, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    const map: Record<string, [number, string]> = {
      WALLET_NOT_FOUND: [HttpStatus.NOT_FOUND, "WALLET_NOT_FOUND"],
      CURRENCY_MISMATCH: [HttpStatus.UNPROCESSABLE_ENTITY, "CURRENCY_MISMATCH"],
      BALANCE_INSUFFICIENT: [
        HttpStatus.UNPROCESSABLE_ENTITY,
        "BALANCE_INSUFFICIENT",
      ],
      INVALID_STATE: [HttpStatus.CONFLICT, "INVALID_STATE"],
    };
    const key = Object.keys(map).find((k) => exception.message?.includes(k));
    const [status, code] = key
      ? map[key]
      : [HttpStatus.INTERNAL_SERVER_ERROR, "INTERNAL_ERROR"];
    res.status(status).json({ failureCode: code, message: exception.message });
  }

  map: Record<string, [number, string]> = {
    WALLET_NOT_FOUND: [HttpStatus.NOT_FOUND, "WALLET_NOT_FOUND"],
    TRANSACTION_NOT_FOUND: [HttpStatus.NOT_FOUND, "TRANSACTION_NOT_FOUND"],
    INVALID_CURSOR: [HttpStatus.BAD_REQUEST, "INVALID_CURSOR"],
    INVALID_MONEY: [HttpStatus.BAD_REQUEST, "INVALID_MONEY"],
    INVALID_CURRENCY: [HttpStatus.BAD_REQUEST, "INVALID_CURRENCY"],
    CURRENCY_MISMATCH: [HttpStatus.UNPROCESSABLE_ENTITY, "CURRENCY_MISMATCH"],
    BALANCE_INSUFFICIENT: [
      HttpStatus.UNPROCESSABLE_ENTITY,
      "BALANCE_INSUFFICIENT",
    ],
    REFERENCE_NOT_FOUND: [
      HttpStatus.UNPROCESSABLE_ENTITY,
      "REFERENCE_NOT_FOUND",
    ],
    REVERSAL_WOULD_BE_NEGATIVE: [
      HttpStatus.UNPROCESSABLE_ENTITY,
      "REVERSAL_WOULD_BE_NEGATIVE",
    ],
    ALREADY_REVERSED: [HttpStatus.CONFLICT, "ALREADY_REVERSED"],
    INVALID_STATE: [HttpStatus.CONFLICT, "INVALID_STATE"],
    IDEMPOTENCY_KEY_REUSED: [HttpStatus.CONFLICT, "IDEMPOTENCY_KEY_REUSED"],
  };
}
