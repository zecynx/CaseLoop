import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { startScheduler, type Scheduler } from "../adapters/scheduler";
import { createSessionStore, ensureSessionSchema } from "../adapters/sessions";
import { loadConfig, type ServerConfig } from "../config";
import { migrateDatabase, openDatabase } from "../db/sqlite";
import { createHttpApp } from "../http/app";
import { buildRuntime, type ServerRuntime } from "./services";

export interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

export interface StartServerDeps {
  /** Injected outbound fetch; production keeps the global `fetch`. */
  fetchFn?: typeof fetch;
}

/**
 * Opens the SQLite database, applies migrations and the local session schema,
 * builds the runtime, recovers interrupted queue work, starts the scheduler,
 * and starts the Node HTTP server.
 *
 * `port: 0` asks the OS for an ephemeral port; the resolved port is returned
 * so tests can talk to the server without guessing.
 */
export async function startServer(
  config: ServerConfig = loadConfig(),
  deps: StartServerDeps = {},
): Promise<RunningServer> {
  const { raw, db } = openDatabase(config.databasePath);

  let runtime: ServerRuntime;
  let scheduler: Scheduler;
  try {
    migrateDatabase(db, config.migrationsDir);
    ensureSessionSchema(raw);

    const sessions = createSessionStore(raw);
    runtime = buildRuntime(
      config,
      db,
      sessions,
      deps.fetchFn ?? fetch,
    );

    // Interrupted `running` rows from a previous process become pending again
    // before the HTTP server or scheduler can start new work.
    await Promise.all(
      Object.values(runtime.queues).map((queue) => queue.recover()),
    );

    // Resume the recovered work immediately; without this kick a pending row
    // would wait for an unrelated future `send`. Live jobs are tracked by
    // `idle`, so shutdown still drains them.
    for (const queue of Object.values(runtime.queues)) {
      void queue.dispatch().catch((error: unknown) => {
        console.error("queue: startup dispatch failed", error);
      });
    }

    scheduler = startScheduler({ db, queues: runtime.services.queues });
  } catch (err) {
    raw.close();
    throw err;
  }

  const app = createHttpApp({
    services: runtime.services,
    staticDir: config.staticDir,
  });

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
    // A startup failure must release every handle instead of hanging.
    scheduler.stop();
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
        // Stop new ticks and HTTP work first, then let claimed jobs settle
        // before the database goes away.
        scheduler.stop();

        // Keep-alive sockets (fetch/undici) would otherwise hold
        // `server.close()` open until their idle timeout.
        (server as HttpServer).closeAllConnections?.();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });

        await Promise.all(
          Object.values(runtime.queues).map((queue) => queue.idle()),
        );
        raw.close();
      })();
      return closePromise;
    },
  };
}
