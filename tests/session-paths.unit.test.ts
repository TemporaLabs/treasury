import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  claimPageLock,
  connectDir,
  pageLockPath,
  pendingAckPath,
  planPath,
  sessionPath,
  solanaSessionPath,
  writePendingAck,
  writePlan,
  writeSession,
  writeSolanaSession,
} from "../src/connect/session.js";

/** Every file the connect session keeps, by its exact path, under the one directory they share. */
const FILES = (d: string) => ({
  session: join(d, "connect-session.json"),
  solana: join(d, "connect-session-solana.json"),
  ack: join(d, "connect-ack.json"),
  plan: join(d, "connect-plan.json"),
  lock: join(d, "connect-page.lock"),
});

const paths = () => ({
  session: sessionPath(),
  solana: solanaSessionPath(),
  ack: pendingAckPath(),
  plan: planPath(),
  lock: pageLockPath(),
});

describe("connect session files: where each one lives", () => {
  // The setup file gives every test an empty connect directory; this test works in a fresh one inside it.
  let saved: string;
  let home: string;
  beforeEach(() => {
    saved = process.env["TREASURY_CONNECT_HOME"]!;
    home = mkdtempSync(join(saved, "paths-"));
  });
  afterEach(() => {
    process.env["TREASURY_CONNECT_HOME"] = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it("TREASURY_CONNECT_HOME moves every file, read at each call", () => {
    process.env["TREASURY_CONNECT_HOME"] = home;
    expect(connectDir()).toBe(home);
    expect(paths()).toEqual(FILES(home));
    const other = join(home, "other");
    process.env["TREASURY_CONNECT_HOME"] = other;
    expect(connectDir()).toBe(other);
    expect(paths()).toEqual(FILES(other));
  });

  it("each writer creates the directory it writes into", async () => {
    const at = (name: string) => {
      const d = join(home, name);
      process.env["TREASURY_CONNECT_HOME"] = d;
      expect(existsSync(d)).toBe(false);
      return d;
    };
    const s = { address: "0x0000000000000000000000000000000000000001", expiresAtIso: new Date(Date.now() + 60_000).toISOString() };
    let d = at("evm");
    writeSession(s as never);
    expect(existsSync(FILES(d).session)).toBe(true);
    d = at("sol");
    writeSolanaSession(s as never);
    expect(existsSync(FILES(d).solana)).toBe(true);
    d = at("ack");
    writePendingAck({ code: "x" } as never);
    expect(existsSync(FILES(d).ack)).toBe(true);
    d = at("plan");
    writePlan({ legs: [] } as never);
    expect(existsSync(FILES(d).plan)).toBe(true);
    d = at("lock");
    const lock = await claimPageLock(60_000);
    expect(existsSync(FILES(d).lock)).toBe(true);
    lock.release();
  });
});
