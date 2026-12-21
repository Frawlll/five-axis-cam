// Opens the browser once the server answers. The launcher starts this
// alongside the server, so the page never opens to a connection error.
// Takes the same --port option as the server.

import net from "node:net";
import { exec } from "node:child_process";

const args = process.argv.slice(2);
const at = args.indexOf("--port");
const port = Math.round(Number(at >= 0 ? args[at + 1] : process.env.FACAM_PORT) || 8080);

const triesPort = () =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.setTimeout(700);
    socket.on("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });

let up = false;
for (let attempt = 0; attempt < 120 && !up; attempt += 1) {
  up = await triesPort();
  if (!up) await new Promise((done) => setTimeout(done, 250));
}
if (!up) process.exit(1);
// A moment for the first requests to be answerable.
await new Promise((done) => setTimeout(done, 300));
const url = `http://localhost:${port}`;
if (process.env.FACAM_NO_OPEN) {
  console.log(`Server answering; the browser would open ${url}`);
  process.exit(0);
}
const command = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
exec(command, () => process.exit(0));
