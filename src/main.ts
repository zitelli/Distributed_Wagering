import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { Logger } from "nestjs-pino";
import { AppModule } from "./app.module";
import { CorrelationIdInterceptor } from "./infrastructure/http/interceptors/correlation-id.interceptor";
import { DomainExceptionFilter } from "./infrastructure/http/filters/domain-exception.filter";
import { ValidationPipe } from "@nestjs/common";

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.useGlobalInterceptors(new CorrelationIdInterceptor());
  app.useGlobalFilters(new DomainExceptionFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip fields not declared in the DTO
      forbidNonWhitelisted: true, // 400 on unknown fields
      transform: true, // enable @Type() coercion
    }),
  );
  app.enableShutdownHooks(); // critical for SIGTERM handling of SQS consumer
  await app.listen(Number(process.env.HTTP_PORT ?? 3000));
}
bootstrap();
