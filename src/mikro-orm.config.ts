import { defineConfig } from "@mikro-orm/postgresql";
import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { ReflectMetadataProvider } from "@mikro-orm/decorators/legacy";

export default defineConfig({
  driver: PostgreSqlDriver,
  metadataProvider: ReflectMetadataProvider,
  host: process.env.DATABASE_HOST ?? "localhost",
  port: Number(process.env.DATABASE_PORT ?? 5432),
  user: process.env.DATABASE_USER ?? "wager",
  password: process.env.DATABASE_PASSWORD ?? "wager",
  dbName: process.env.DATABASE_NAME ?? "wager_db",
  entities: ["./dist/**/*.entity.js"],
  entitiesTs: ["./src/**/*.entity.ts"],
  migrations: {
    path: "./dist/migrations",
    pathTs: "./src/infrastructure/persistence/migrations",
  },
  allowGlobalContext: false, // enforce per-request EM — required for correctness
});
