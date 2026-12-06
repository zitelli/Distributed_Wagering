import "reflect-metadata";
import { Test, TestingModule } from "@nestjs/testing";
import { MikroOrmModule } from "@mikro-orm/nestjs";
import {
  MikroORM,
  EntityManager,
  PostgreSqlDriver,
} from "@mikro-orm/postgresql";
import { ReflectMetadataProvider } from "@mikro-orm/decorators/legacy";

export interface TestContext {
  moduleRef: TestingModule;
  orm: MikroORM<any, readonly any[]>;
  em: EntityManager;
  close: () => Promise<void>;
}

export async function createTestContext(): Promise<TestContext> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      MikroOrmModule.forRoot({
        driver: PostgreSqlDriver,
        metadataProvider: ReflectMetadataProvider, // ← the fix
        dbName: process.env.TEST_DATABASE_NAME ?? "wager_test",
        host: process.env.DATABASE_HOST ?? "localhost",
        port: Number(process.env.DATABASE_PORT ?? 5432),
        user: process.env.DATABASE_USER ?? "wager",
        password: process.env.DATABASE_PASSWORD ?? "wager",
        entities: ["./dist/**/*.entity.js"],
        entitiesTs: ["./src/**/*.entity.ts"],
        allowGlobalContext: false,
        debug: false,
      }),
    ],
  }).compile();

  const orm = moduleRef.get(MikroORM);
  await orm.schema.refresh(); // MikroORM v7 API
  const em = moduleRef.get(EntityManager).fork();

  return {
    moduleRef,
    orm,
    em,
    close: async () => {
      await em.clear();
      await orm.close(true);
    },
  };
}
