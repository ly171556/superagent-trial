#!/usr/bin/env node
/**
 * A tiny, dependency-free static file server for the Hello World demo.
 *
 *   PORT=8080 HOST=0.0.0.0 npm start
 *
 * The document root is ./site. Only GET and HEAD are supported.
 */
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("./site/", import.meta.url));
const PORT = Number.parseInt(process.env.PORT ?? "8080", 10);
const HOST = process.env.HOST ?? "0.0.0.0";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; " +
    "base-uri 'none'; form-action 'none'",
};

const startedAt = Date.now();

function send(res, statusCode, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": payload.byteLength,
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(payload);
}

function notFound(res) {
  send(
    res,
    404,
    "<!doctype html><meta charset=\"utf-8\"><title>404</title>" +
      "<body style=\"font:16px/1.6 -apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#05060d;color:#f5f7ff\">" +
      "<div style=\"text-align:center\"><p style=\"font-size:3rem;margin:0\">404</p><p style=\"opacity:.6;margin:8px 0 0\">Not Found</p></div></body>",
    { "Content-Type": "text/html; charset=utf-8" }
  );
}

function resolvePath(pathname) {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded.replace(/^[/\\]+/, "");
  if (relative.split(/[\\/]+/).some((part) => part === "..")) return null;
  const filePath = resolve(ROOT, relative || "index.html");
  const rootPrefix = ROOT.endsWith(sep) ? ROOT : ROOT + sep;
  if (filePath !== ROOT.slice(0, -1) && !filePath.startsWith(rootPrefix)) return null;
  return filePath;
}

async function handle(req, res) {
  const started = process.hrtime.bigint();
  const method = req.method ?? "GET";

  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(
      `${new Date().toISOString()} ${method} ${req.url} ${res.statusCode} ${ms.toFixed(1)}ms`
    );
  });

  if (method !== "GET" && method !== "HEAD") {
    send(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    send(res, 400, "Bad Request");
    return;
  }

  if (pathname === "/healthz") {
    const body = JSON.stringify({ ok: true, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) });
    const payload = Buffer.from(body);
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": payload.byteLength,
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    });
    res.end(method === "HEAD" ? undefined : payload);
    return;
  }

  if (pathname === "/") pathname = "/index.html";

  const filePath = resolvePath(pathname);
  if (!filePath) {
    send(res, 403, "Forbidden");
    return;
  }

  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      notFound(res);
      return;
    }
    console.error("stat failed:", error);
    send(res, 500, "Internal Server Error");
    return;
  }

  if (!fileStat.isFile()) {
    notFound(res);
    return;
  }

  const extension = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[extension] ?? "application/octet-stream";
  const etag = `W/"${fileStat.size.toString(16)}-${Math.round(fileStat.mtimeMs).toString(16)}"`;
  const lastModified = fileStat.mtime.toUTCString();
  const cacheControl = extension === ".html" ? "no-cache" : "public, max-age=300";

  const ifNoneMatch = req.headers["if-none-match"];
  if (ifNoneMatch && ifNoneMatch.split(/\s*,\s*/).includes(etag)) {
    res.writeHead(304, { ETag: etag, "Cache-Control": cacheControl, ...SECURITY_HEADERS });
    res.end();
    return;
  }

  const headers = {
    "Content-Type": contentType,
    "Content-Length": fileStat.size,
    "Cache-Control": cacheControl,
    ETag: etag,
    "Last-Modified": lastModified,
    ...SECURITY_HEADERS,
  };

  if (method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return;
  }

  res.writeHead(200, headers);
  const stream = createReadStream(filePath);
  stream.on("error", (error) => {
    console.error("stream failed:", error);
    res.destroy();
  });
  stream.pipe(res);
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error("request failed:", error);
    if (!res.headersSent) send(res, 500, "Internal Server Error");
    else res.destroy();
  });
});

server.on("error", (error) => {
  if (error && error.code === "EADDRINUSE") {
    const who = process.platform === "darwin" ? `lsof -nP -iTCP:${PORT} -sTCP:LISTEN` : `ss -ltnp 'sport = :${PORT}'`;
    console.error(
      `\nPort ${PORT} is already in use on ${HOST}.\n` +
        `Find the listener with:  ${who}\n` +
        `Or start this demo with another port:  PORT=8090 npm start\n`
    );
    process.exit(1);
  }
  console.error("server error:", error);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const addresses = new Set(["http://localhost:" + PORT]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        addresses.add(`http://${entry.address}:${PORT}`);
      }
    }
  }
  console.log("\n  Hello, World! demo is running");
  for (const address of addresses) console.log(`  → ${address}`);
  console.log(`\n  Serving ${ROOT}\n  Press Ctrl+C to stop.\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
