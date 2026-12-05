import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import react from "@vitejs/plugin-react";
import type { Connect, Plugin } from "vite";
import { defineConfig } from "vite";
import { BlenderClipboardError, copyColumnsToBlender } from "./server/blenderClipboard";
import {
  GeometryPlotError,
  geometryStatus,
  plotGeometrySlice,
} from "./server/geometryPlot";
import {
  appendSimulation,
  clearWeightWindows,
  adoptRunningSimulation,
  getSimulationQueue,
  isQueuePaused,
  isSimulationRunning,
  readQueueItem,
  readRunLog,
  removeQueuedSimulation,
  reorderQueuedSimulations,
  RimagRunnerError,
  setQueuePaused,
  startSimulation,
  startSimulationRunner,
  stopSimulation,
  subscribe,
  subscribeQueue,
  updateQueuedSimulation,
  weightWindowsStatus,
} from "./server/rimagRunner";
import { powerSnapshot, startPowerSampler } from "./server/powerSampler";
import { createAuthMiddleware } from "./server/authMiddleware";
import type { AuthedRequest } from "./server/authMiddleware";
import { openAuthStore } from "./server/auth";
import { readUserSetups, writeUserSetups } from "./server/userSetups";
import {
  FavoriteError,
  listFavorites,
  removeFavorite,
  renameFavorite,
  rerunFavorite,
  summarizeFavorite,
  toggleFavorite,
} from "./server/runFavorites";

const RUN_DIR = path.resolve("..", "runs", "default");

const SAVE_DIR = path.resolve("save");

function authGate(): Plugin {
  const handle = createAuthMiddleware(openAuthStore(path.join(SAVE_DIR, "auth")));
  return {
    name: "reactor-slice-auth",
    configureServer(server) {
      server.middlewares.use(handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle);
    },
  };
}

function sessionUser(req: Connect.IncomingMessage): string {
  const name = (req as AuthedRequest).rimagUser;
  if (!name) throw new FavoriteError("unauthorized", 401);
  return name;
}

function sendFavoriteError(res: ServerResponse, error: unknown): void {
  if (res.writableEnded) return;
  let status = 400;
  let code = "invalid";
  if (error instanceof FavoriteError) {
    status = error.status;
    code = error.code;
  } else if (error instanceof RimagRunnerError) {
    status = 409;
    code = error.message;
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: code }));
}

function readJsonBody(req: Connect.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function blenderClipboard(): Plugin {
  const handle: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url?.split("?")[0];
    if (url !== "/api/blender-clipboard") {
      next();
      return;
    }
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.end();
      return;
    }
    void readJsonBody(req)
      .then(async (body) => {
        const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
        const radius = Number(record.radius);
        const height = Number(record.height);
        const centers = Array.isArray(record.centers)
          ? record.centers.map((point) => {
              const pair = point as [unknown, unknown];
              return [Number(pair[0]), Number(pair[1])] as [number, number];
            })
          : [];
        const written = await copyColumnsToBlender(radius, height, centers);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ path: written }));
      })
      .catch((error: unknown) => {
        const message = error instanceof BlenderClipboardError ? error.message : "Could not copy the 3D model.";
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: message }));
      });
  };
  return {
    name: "reactor-slice-blender-clipboard",
    configureServer(server) {
      server.middlewares.use(handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle);
    },
  };
}

function setupStore(): Plugin {
  const handle: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url?.split("?")[0];
    if (url !== "/api/setups") {
      next();
      return;
    }
    const username = (req as AuthedRequest).rimagUser;
    if (!username) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(readUserSetups(SAVE_DIR, username)));
      return;
    }
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            res.statusCode = 400;
            res.end("Expected a JSON object of setups");
            return;
          }
          writeUserSetups(SAVE_DIR, username, parsed as Record<string, unknown>);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(readUserSetups(SAVE_DIR, username)));
        } catch {
          res.statusCode = 400;
          res.end("Invalid JSON");
        }
      });
      return;
    }
    res.statusCode = 405;
    res.end();
  };
  return {
    name: "reactor-slice-setup-store",
    configureServer(server) {
      server.middlewares.use(handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle);
    },
  };
}

function simulationApi(): Plugin {
  const handle: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url?.split("?")[0];
    if (!url?.startsWith("/api/simulation")) {
      next();
      return;
    }

    if (url === "/api/simulation/status" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      void adoptRunningSimulation().then(() => {
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              running: isSimulationRunning(),
              queuePaused: isQueuePaused(),
              queue: getSimulationQueue(),
            }),
          );
        }
      });
      return;
    }

    if (url === "/api/simulation/queue" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      void adoptRunningSimulation().then(() => {
        if (!res.writableEnded) res.end(JSON.stringify(getSimulationQueue()));
      });
      return;
    }

    if (url === "/api/simulation/queue/reorder" && req.method === "POST") {
      void readJsonBody(req)
        .then((body) => {
          const ids = (body as { ids?: unknown }).ids;
          if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
            throw new RimagRunnerError("Body must be { ids: string[] }.");
          }
          const queue = reorderQueuedSimulations(ids);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(queue));
        })
        .catch((error: unknown) => {
          const message =
            error instanceof RimagRunnerError
              ? error.message
              : error instanceof Error
                ? error.message
                : "Could not reorder the queue.";
          res.statusCode = error instanceof RimagRunnerError ? 409 : 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        });
      return;
    }

    if (url === "/api/simulation/favorites" && req.method === "GET") {
      try {
        const favorites = listFavorites(SAVE_DIR, sessionUser(req), readQueueItem, RUN_DIR).map(summarizeFavorite);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ favorites }));
      } catch (error: unknown) {
        sendFavoriteError(res, error);
      }
      return;
    }

    if (url === "/api/simulation/favorites" && req.method === "POST") {
      void readJsonBody(req)
        .then((body) => {
          const sourceRunId = (body as { sourceRunId?: unknown }).sourceRunId;
          if (typeof sourceRunId !== "string" || !sourceRunId) throw new FavoriteError("invalid", 400);
          const result = toggleFavorite(SAVE_DIR, sessionUser(req), readQueueItem(sourceRunId), RUN_DIR);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({
            starred: result.starred,
            favorites: result.favorites.map(summarizeFavorite),
          }));
        })
        .catch((error: unknown) => sendFavoriteError(res, error));
      return;
    }

    const favoriteRerun = url?.match(/^\/api\/simulation\/favorites\/([^/]+)\/rerun$/);
    if (favoriteRerun && req.method === "POST") {
      try {
        const id = decodeURIComponent(favoriteRerun[1]);
        const payload = rerunFavorite(SAVE_DIR, sessionUser(req), id, readQueueItem, RUN_DIR);
        const item = appendSimulation(payload);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          ok: true,
          item,
          running: isSimulationRunning(),
          queue: getSimulationQueue(),
        }));
      } catch (error: unknown) {
        sendFavoriteError(res, error);
      }
      return;
    }

    const favoriteItem = url?.match(/^\/api\/simulation\/favorites\/([^/]+)$/);
    if (favoriteItem && req.method === "PATCH") {
      void readJsonBody(req)
        .then((body) => {
          const id = decodeURIComponent(favoriteItem[1]);
          const favorite = renameFavorite(
            SAVE_DIR,
            sessionUser(req),
            id,
            (body as { nickname?: unknown }).nickname,
          );
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ favorite: summarizeFavorite(favorite) }));
        })
        .catch((error: unknown) => sendFavoriteError(res, error));
      return;
    }
    if (favoriteItem && req.method === "DELETE") {
      try {
        const favorites = removeFavorite(SAVE_DIR, sessionUser(req), decodeURIComponent(favoriteItem[1]));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ favorites: favorites.map(summarizeFavorite) }));
      } catch (error: unknown) {
        sendFavoriteError(res, error);
      }
      return;
    }

    if (url === "/api/simulation/queue/pause" && req.method === "POST") {
      void readJsonBody(req)
        .then((body) => {
          const paused = Boolean((body as { paused?: unknown }).paused);
          const result = setQueuePaused(paused);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ...result, queue: getSimulationQueue() }));
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "Could not update queue pause.";
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        });
      return;
    }

    const queueLogMatch = url?.match(/^\/api\/simulation\/queue\/([^/]+)\/log$/);
    if (queueLogMatch && req.method === "GET") {
      const id = decodeURIComponent(queueLogMatch[1]);
      const log = readRunLog(id);
      res.setHeader("Content-Type", "application/json");
      if (!log) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "Bad queue item id." }));
        return;
      }
      res.end(JSON.stringify(log));
      return;
    }

    const queueItemMatch = url?.match(/^\/api\/simulation\/queue\/([^/]+)$/);
    if (queueItemMatch) {
      const id = decodeURIComponent(queueItemMatch[1]);
      if (req.method === "GET") {
        const item = readQueueItem(id);
        res.setHeader("Content-Type", "application/json");
        if (!item) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "Queue item not found." }));
          return;
        }
        res.end(JSON.stringify(item));
        return;
      }
      if (req.method === "DELETE") {
        try {
          const queue = removeQueuedSimulation(id);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(queue));
        } catch (error: unknown) {
          const message =
            error instanceof RimagRunnerError
              ? error.message
              : error instanceof Error
                ? error.message
                : "Could not remove the queued run.";
          res.statusCode = error instanceof RimagRunnerError ? 409 : 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        }
        return;
      }
      if (req.method === "PUT") {
        void readJsonBody(req)
          .then((body) => {
            const item = updateQueuedSimulation(id, body);
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true, item, queue: getSimulationQueue() }));
          })
          .catch((error: unknown) => {
            const message =
              error instanceof RimagRunnerError
                ? error.message
                : error instanceof Error
                  ? error.message
                  : "Could not update the queued run.";
            res.statusCode = error instanceof RimagRunnerError ? 409 : 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: message }));
          });
        return;
      }
    }

    if (url === "/api/simulation/stop" && req.method === "POST") {
      const stopped = stopSimulation();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ stopped, queuePaused: isQueuePaused() }));
      return;
    }

    if (url === "/api/simulation/stream" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      void adoptRunningSimulation().then(() => {
        if (res.writableEnded) return;
        res.write(
          `data: ${JSON.stringify({
            type: "ready",
            running: isSimulationRunning(),
            queuePaused: isQueuePaused(),
            queue: getSimulationQueue(),
          })}\n\n`,
        );
        const unsubscribeLog = subscribe(({ at, line }) => {
          res.write(`data: ${JSON.stringify({ type: "log", line, at })}\n\n`);
          if (line.startsWith("[runner] done exit=")) {
            const code = Number(line.slice("[runner] done exit=".length));
            res.write(
              `data: ${JSON.stringify({
                type: "done",
                code: Number.isFinite(code) ? code : 1,
                queue: getSimulationQueue(),
              })}\n\n`,
            );
          }
        });
        const unsubscribeQueue = subscribeQueue((queue) => {
          res.write(`data: ${JSON.stringify({ type: "queue", queue })}\n\n`);
        });
        req.on("close", () => {
          unsubscribeLog();
          unsubscribeQueue();
        });
      });
      return;
    }

    if (url === "/api/simulation/start" && req.method === "POST") {
      void readJsonBody(req)
        .then((body) => {
          startSimulation(body);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: true, running: true, queue: getSimulationQueue() }));
        })
        .catch((error: unknown) => {
          const message =
            error instanceof RimagRunnerError
              ? error.message
              : error instanceof Error
                ? error.message
                : "Could not start the simulation.";
          res.statusCode = error instanceof RimagRunnerError ? 409 : 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        });
      return;
    }

    if (url === "/api/simulation/append" && req.method === "POST") {
      void readJsonBody(req)
        .then((body) => {
          const item = appendSimulation(body);
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              ok: true,
              item,
              running: isSimulationRunning(),
              queue: getSimulationQueue(),
            }),
          );
        })
        .catch((error: unknown) => {
          const message =
            error instanceof RimagRunnerError
              ? error.message
              : error instanceof Error
                ? error.message
                : "Could not append the simulation.";
          res.statusCode = error instanceof RimagRunnerError ? 409 : 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        });
      return;
    }

    if (url === "/api/simulation/weight-windows" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(weightWindowsStatus()));
      return;
    }

    if (url === "/api/simulation/weight-windows" && req.method === "DELETE") {
      try {
        const removed = clearWeightWindows();
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, removed, ...weightWindowsStatus() }));
      } catch (error: unknown) {
        const message =
          error instanceof RimagRunnerError
            ? error.message
            : error instanceof Error
              ? error.message
              : "Could not clear weight windows.";
        res.statusCode = error instanceof RimagRunnerError ? 409 : 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    res.statusCode = 405;
    res.end();
  };

  return {
    name: "reactor-slice-simulation",
    configureServer(server) {
      startSimulationRunner();
      server.middlewares.use(handle);
    },
    configurePreviewServer(server) {
      startSimulationRunner();
      server.middlewares.use(handle);
    },
  };
}

function geometryApi(): Plugin {
  const handle: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url?.split("?")[0];
    if (!url?.startsWith("/api/geometry")) {
      next();
      return;
    }

    if (url === "/api/geometry/status" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(geometryStatus()));
      return;
    }

    if (url === "/api/geometry/plot" && req.method === "POST") {
      void readJsonBody(req)
        .then(async (body) => {
          const pngPath = await plotGeometrySlice(body);
          const data = fs.readFileSync(pngPath);
          res.statusCode = 200;
          res.setHeader("Content-Type", "image/png");
          res.setHeader("Cache-Control", "no-store");
          res.end(data);
        })
        .catch((error: unknown) => {
          const message =
            error instanceof GeometryPlotError
              ? error.message
              : error instanceof Error
                ? error.message
                : "Could not plot geometry.";
          const status = error instanceof GeometryPlotError ? error.status : 400;
          res.statusCode = status;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        });
      return;
    }

    res.statusCode = 405;
    res.end();
  };

  return {
    name: "reactor-slice-geometry-plot",
    configureServer(server) {
      server.middlewares.use(handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle);
    },
  };
}

function computeApi(): Plugin {
  // Sampling continues while this tab is closed, and each local day is written to save/power-daily.json.
  startPowerSampler();
  const handle: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url?.split("?")[0];
    if (url !== "/api/compute/power") {
      next();
      return;
    }
    if (req.method !== "GET") {
      res.statusCode = 405;
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(powerSnapshot()));
  };
  return {
    name: "reactor-slice-compute",
    configureServer(server) {
      server.middlewares.use(handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle);
    },
  };
}

export default defineConfig({
  plugins: [react(), authGate(), setupStore(), blenderClipboard(), simulationApi(), geometryApi(), computeApi()],
  server: {
    // Bound locally; Caddy terminates HTTPS on theca.fr and proxies here.
    host: "127.0.0.1",
    port: 8080,
    strictPort: true,
    allowedHosts: ["theca.fr"],
    hmr: {
      protocol: "wss",
      host: "theca.fr",
      clientPort: 443,
    },
  },
  build: {
    outDir: "build",
  },
});
