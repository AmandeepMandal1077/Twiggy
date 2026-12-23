import { createApp } from "./app.js";
import { env } from "./env.js";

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
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
