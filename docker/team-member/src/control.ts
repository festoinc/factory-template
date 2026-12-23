import fs from "node:fs";
import net from "node:net";
import { DEFAULT_LIFECYCLE_SOCKET } from "./lifecycle.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function requestSocket(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on("connect", () => {
      socket.write(payload);
      socket.end();
    });
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        socket.destroy();
        reject(new Error("lifecycle response too large"));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

async function main(): Promise<void> {
  const socketPath = process.env.FACTORY_LIFECYCLE_SOCKET || DEFAULT_LIFECYCLE_SOCKET;
  const raw = (await readStdin()).trim();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, status: 400, body: { error: "invalid lifecycle request" } }) + "\n");
    process.exitCode = 1;
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    process.stdout.write(JSON.stringify({ ok: false, status: 400, body: { error: "invalid lifecycle request" } }) + "\n");
    process.exitCode = 1;
    return;
  }
  try {
    const response = (await requestSocket(socketPath, JSON.stringify(parsed))).trim();
    const line = response.split(/\r?\n/).find((entry) => entry.length > 0) ?? "";
    const decoded = JSON.parse(line);
    process.stdout.write(`${JSON.stringify(decoded)}\n`);
    process.exitCode = decoded && decoded.ok === true ? 0 : 1;
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        status: 503,
        body: { error: `lifecycle control unavailable: ${(error as Error).message}` },
      }) + "\n",
    );
    process.exitCode = 1;
  }
}

void main().catch((error) => {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
});
