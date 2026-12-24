import { createApp } from "./app.js";
import { env } from "./env.js";

import {
  startCleanupJob,
  startSimulatorTicker,
} from "./services/simulator.service.js";

const stopSimulator = startSimulatorTicker(5_000);
const stopCleanup = startCleanupJob(3_600_000);

const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(`Twiggy API listening on http://localhost:${env.PORT}`);
});

/**
 * @desc Gracefully stops the HTTP listener on process termination signals.
 * @input signal - Operating system termination signal name.
 * @response Void.
 */
function shutdown(signal: string): void {
  console.log(`Received ${signal}, shutting down Twiggy API...`);
  stopSimulator();
  stopCleanup();
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
