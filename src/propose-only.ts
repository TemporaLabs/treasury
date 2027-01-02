/**
 * The propose-only setting, `TREASURY_PROPOSE_ONLY=1`: Treasury reads, quotes and prepares unsigned steps, and refuses
 * every command that connects a wallet, opens a page, reports a transaction or cancels a request.
 *
 * It is held in two places. `run` (`src/cli.ts`) refuses a command by its class before the command starts, and
 * `serveOnce` (`src/connect/http.ts`), where every page starts, refuses to start one: a read can need the owner's
 * sign-in partway through, and that sign-in is a page with a signature.
 *
 * `registry/propose-only.json` is the one list of what each command and each of its flags does:
 *   `read`      reads or quotes
 *   `prepare`   returns unsigned steps; nothing is signed or sent
 *   `refused`   not run while the setting is on
 * A command or flag the list does not name is refused too, and a unit test holds the list equal to `--help`.
 *
 * The setting guides whoever runs these commands; it is not a sandbox. A program that can change its own environment
 * can turn it off.
 */
import listJson from "../registry/propose-only.json" with { type: "json" };

type Class = "read" | "prepare" | "refused";
const COMMANDS = listJson.commands as unknown as Record<string, { class: Class; flags: Record<string, Class> }>;

/** Whether the setting is on. Anything but `1`, `0` or nothing throws: a value nobody can read is never taken for "off". */
export function proposeOnly(): boolean {
  const v = (process.env["TREASURY_PROPOSE_ONLY"] ?? "").trim();
  if (v === "" || v === "0") return false;
  if (v === "1") return true;
  throw new Error("TREASURY_PROPOSE_ONLY must be 1 (on) or 0 (off), or left unset (off). It holds something else, so no command runs until it is fixed");
}

const runs = (c: Class | undefined): boolean => c === "read" || c === "prepare";

/** Why the setting refuses this command with these flags (its argument names), or undefined when it may run. */
export function proposeOnlyRefusal(tool: string, flags: readonly string[]): string | undefined {
  if (!proposeOnly()) return undefined;
  const why = "TREASURY_PROPOSE_ONLY is on, so Treasury only reads, quotes and prepares unsigned steps. Nothing was opened, sent or changed";
  const entry = Object.hasOwn(COMMANDS, tool) ? COMMANDS[tool] : undefined;
  if (!entry || !runs(entry.class)) return `refused: ${tool.replace("_", " ")} does not run: ${why}`;
  const flag = flags.find((f) => !Object.hasOwn(entry.flags, `--${f}`) || !runs(entry.flags[`--${f}`]));
  return flag === undefined ? undefined : `refused: ${tool.replace("_", " ")} does not take --${flag}: ${why}`;
}

/** What to add after naming a command the setting refuses, while it is on: who runs it instead. Empty when it is off. */
export const ownerRunsIt = (): string => (proposeOnly() ? " (the owner runs that one, with TREASURY_PROPOSE_ONLY off)" : "");

/** A page refused by the setting. Its text is fixed, so a handler passes it on as it is, and `run` marks the answer. */
export class PageRefused extends Error {}

/** Throws while the setting is on. Called before any page is served. */
export function assertPagesAllowed(): void {
  if (proposeOnly()) throw new PageRefused("refused: this needs a page for the wallet's owner to sign in or confirm, and TREASURY_PROPOSE_ONLY is on, so no page was opened and nothing was signed");
}
