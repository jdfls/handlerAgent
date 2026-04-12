import { loadEnv } from "@handler/shared";
import { startServer } from "./server.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const server = await startServer(env);

  const shutdown = (signal: string) => {
    console.log(`[handler] received ${signal}, shutting down`);
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  console.log(`[handler] started on port ${env.PORT}`);
}

main().catch((err) => {
  console.error("[handler] fatal:", err);
  process.exit(1);
});
