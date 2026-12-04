import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect } from "vite";
import {
  clearSessionCookie,
  readCookie,
  sessionCookie,
  SESSION_COOKIE,
  type AuthStore,
} from "./auth";

export type AuthedRequest = IncomingMessage & { rimagUser?: string };

type AuthBody = {
  username?: unknown;
  password?: unknown;
  currentPassword?: unknown;
  newPassword?: unknown;
};

function requestIsSecure(req: IncomingMessage): boolean {
  const socket = req.socket as { encrypted?: boolean };
  if (socket.encrypted) return true;
  const forwarded = req.headers["x-forwarded-proto"];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return value?.split(",")[0]?.trim() === "https";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<AuthBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        resolve(parsed && typeof parsed === "object" ? (parsed as AuthBody) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function tokenFrom(req: IncomingMessage): string | null {
  return readCookie(req.headers.cookie, SESSION_COOKIE);
}

export function createAuthMiddleware(store: AuthStore): Connect.NextHandleFunction {
  return (req, res, next) => {
    const url = req.url?.split("?")[0] ?? "";
    if (!url.startsWith("/api/")) {
      next();
      return;
    }

    if (url === "/api/auth/login" && req.method === "POST") {
      void readBody(req)
        .then((body) => {
          const result = store.login(String(body.username ?? ""), String(body.password ?? ""));
          if (!result.ok) {
            sendJson(res, result.reason === "limited" ? 429 : 401, { error: result.reason });
            return;
          }
          res.setHeader("Set-Cookie", sessionCookie(result.token, requestIsSecure(req)));
          sendJson(res, 200, { username: result.username });
        })
        .catch(() => sendJson(res, 400, { error: "invalid" }));
      return;
    }

    if (url === "/api/auth/logout" && req.method === "POST") {
      const token = tokenFrom(req);
      if (token) store.logout(token);
      res.setHeader("Set-Cookie", clearSessionCookie(requestIsSecure(req)));
      sendJson(res, 200, { ok: true });
      return;
    }

    const username = store.sessionUser(tokenFrom(req));

    if (url === "/api/auth/session" && req.method === "GET") {
      if (!username) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      sendJson(res, 200, { username });
      return;
    }

    if (url === "/api/auth/password" && req.method === "POST") {
      if (!username) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      void readBody(req)
        .then((body) => {
          const result = store.changePassword(
            username,
            String(body.currentPassword ?? ""),
            String(body.newPassword ?? ""),
          );
          if (result !== "ok") {
            sendJson(res, result === "wrong" ? 403 : 400, { error: result });
            return;
          }
          const fresh = store.login(username, String(body.newPassword ?? ""));
          if (!fresh.ok) {
            sendJson(res, 500, { error: "invalid" });
            return;
          }
          res.setHeader("Set-Cookie", sessionCookie(fresh.token, requestIsSecure(req)));
          sendJson(res, 200, { ok: true });
        })
        .catch(() => sendJson(res, 400, { error: "invalid" }));
      return;
    }

    if (!username) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    (req as AuthedRequest).rimagUser = username;
    next();
  };
}
