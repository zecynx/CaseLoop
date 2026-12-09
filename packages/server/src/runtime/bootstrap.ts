import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createSessionStore, ensureSessionSchema } from "../adapters/sessions";
import { loadConfig, type ServerConfig } from "../config";
import { migrateDatabase, openDatabase } from "../db/sqlite";
import { createHttpApp } from "../http/app";
import { buildRuntime } from "./services";

export interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * Opens the SQLite database, applies migrations and the local session schema,
 * builds the runtime, and starts the Node HTTP server.
 *
 * `port: 0` asks the OS for an ephemeral port; the resolved port is returned
 * so tests can talk to the server without guessing.
 */
export async function startServer(
  config: ServerConfig = loadConfig(),
): Promise<RunningServer> {
  const { raw, db } = openDatabase(config.databasePath);

  try {
    migrateDatabase(db, config.migrationsDir);
    ensureSessionSchema(raw);
  } catch (err) {
    raw.close();
    throw err;
  }

  const sessions = createSessionStore(raw);
  const { services } = buildRuntime(config, db, sessions);
  const app = createHttpApp({ services, staticDir: config.staticDir });

  const server = serve({
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      server.once("error", onError);
      server.once("listening", () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (err) {
    // A startup failure must release both handles instead of hanging.
    (server as HttpServer).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    raw.close();
    throw err;
  }

  const address = server.address();
  const port =
    address !== null && typeof address === "object"
      ? (address as AddressInfo).port
      : config.port;

  let closePromise: Promise<void> | undefined;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close(): Promise<void> {
      closePromise ??= (async () => {
        // Keep-alive sockets (fetch/undici) would otherwise hold
        // `server.close()` open until their idle timeout.
        (server as HttpServer).closeAllConnections?.();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
        raw.close();
      })();
      return closePromise;
    },
  };
}
