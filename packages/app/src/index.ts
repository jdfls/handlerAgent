import { loadEnv } from "@handler/shared";
import { startServer } from "./server.js";
import { startPollCanvasWorker } from "./jobs/poll-canvas.js";
import { startIngestCourseWorker } from "./jobs/ingest-course.js";
import { closeQueues, registerPollCanvasCron } from "./queues.js";

async function main(): Promise<void> {
  const env = loadEnv();

  // Boot workers first so they can pick up any jobs queued before HTTP opens.
  const workers = [startPollCanvasWorker(env), startIngestCourseWorker(env)];

  // Register the 4-hour poll-canvas cron (idempotent).
  await registerPollCanvasCron(env);

  const server = await startServer(env);

  const shutdown = async (signal: string) => {
    console.log(`[handler] received ${signal}, shutting down`);
    try {
      await Promise.all(workers.map((w) => w.close()));
      await closeQueues();
    } catch (err) {
      console.warn("[handler] shutdown error:", err);
    }
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.log(`[handler] started on port ${env.PORT}`);
}

main().catch((err) => {
  console.error("[handler] fatal:", err);
  process.exit(1);
});
