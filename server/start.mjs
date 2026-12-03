import { spawn } from "node:child_process";
import path from "node:path";
import { startMedalliaAutoScheduler } from "./medallia-auto.mjs";

startMedalliaAutoScheduler();

const cli = path.join(process.cwd(), "node_modules", "vinext", "dist", "cli.js");
const server = spawn(process.execPath, [cli, "start"], { cwd: process.cwd(), env: process.env, stdio: "inherit" });
let shuttingDown = false;

const stop = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (server.exitCode == null && !server.killed) server.kill(signal);
};

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
server.on("error", (error) => {
  console.error("Não foi possível iniciar o dashboard:", error.message);
  process.exitCode = 1;
});
server.on("exit", (code, signal) => {
  if (signal && !shuttingDown) console.error(`Servidor do dashboard encerrado por ${signal}.`);
  process.exitCode = code ?? (shuttingDown ? 0 : 1);
});
