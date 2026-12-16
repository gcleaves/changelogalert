// A stand-in "customer app" on a different origin (default http://localhost:5174)
// with a strict CSP, to exercise the widget the way a real host page would.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";

const PORT = Number(process.env.DEMO_PORT ?? 5174);
const SERVICE = (process.env.PUBLIC_URL ?? "http://localhost:4000").replace(/\/+$/, "");
const SECRET = process.env.DEMO_IDENTITY_SECRET ?? "";

const CSP = [
  "default-src 'self'",
  `script-src 'self' ${SERVICE}`,
  `connect-src 'self' ${SERVICE}`,
  "img-src 'self' https:",
  "style-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (url.pathname === "/") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // Tells demo.js which server to load the widget from (PUBLIC_URL).
    const page = String(await readFile(new URL("../demo/index.html", import.meta.url)));
    return res.end(page.replace('<html lang="en">', `<html lang="en" data-service="${SERVICE.replace(/[^A-Za-z0-9:/._-]/g, "")}">`));
  }
  if (url.pathname === "/demo.js" || url.pathname === "/demo.css") {
    res.setHeader("Content-Type", url.pathname.endsWith(".js") ? "text/javascript" : "text/css");
    return res.end(await readFile(new URL(`../demo${url.pathname}`, import.meta.url)));
  }
  // Mimics *your* backend signing the logged-in user's id.
  if (url.pathname === "/user-hash") {
    const id = url.searchParams.get("id") ?? "";
    res.setHeader("Content-Type", "application/json");
    if (!SECRET || !id) return res.end(JSON.stringify({ id, hash: null }));
    return res.end(JSON.stringify({ id, hash: createHmac("sha256", SECRET).update(id).digest("hex") }));
  }
  res.statusCode = 404;
  res.end("not found");
}).listen(PORT, () => {
  console.log(`Demo host app on http://localhost:${PORT}/?key=pk_...&variant=launcher (service: ${SERVICE})`);
});
