/**
 * A local port for a test's signing page, which binds it later by number.
 *
 * Asking the OS for a free port and releasing it again is a race: until the page binds it, the OS can hand the same
 * number to a test in another worker, or to an outgoing connection. These ports are below every OS's range for those
 * (Linux starts at 32768, macOS and Windows at 49152), so the OS never picks one on its own. Each worker process takes
 * from a block chosen by its process id, from a random start in it, so two test files running at once are very
 * unlikely to ask for the same one.
 */
import { createServer } from "node:net";

const FIRST = 20_000;
const BLOCK = 500;
const BLOCKS = 24; // the last port is 31999

const block = FIRST + (process.pid % BLOCKS) * BLOCK;
// A random start: two processes that share a block are unlikely to walk the same ports in step.
let next = Math.floor(Math.random() * BLOCK);

const free = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const s = createServer();
    // No such address family here: nothing can hold the port on it.
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT"));
    s.listen({ port, host, ipv6Only: host === "::1" }, () => s.close(() => resolve(true)));
  });

/** A port no other program holds on either loopback address, never one this worker has just handed out. */
export const freePort = async (): Promise<number> => {
  for (let tried = 0; tried < BLOCK; tried++) {
    const port = block + (next++ % BLOCK);
    if ((await free(port, "127.0.0.1")) && (await free(port, "::1"))) return port;
  }
  throw new Error(`no free port from ${block} to ${block + BLOCK - 1}`);
};
