import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { Observable } from "rxjs";
import { CorrelationContext } from "../../../shared/correlation-context";

@Injectable()
export class CorrelationIdInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest();
    const id = req.headers["x-correlation-id"] ?? crypto.randomUUID();
    req.correlationId = id;
    return new Observable((sub) => {
      CorrelationContext.run(id, () => next.handle().subscribe(sub));
    });
  }
}
