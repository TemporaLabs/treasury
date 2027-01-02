import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { PAGE_CSP } from "../src/connect/page.js";
import { CHAIN_INFO } from "../src/client.js";
import { rejected } from "../connect-page/src/declined.js";
import { BNB_INFO } from "../src/invest/chain.js";

/**
 * The confirm page runs in the operator's browser next to their wallet. These checks read its source
 * as text and pin what it may ask a wallet for, where it may talk to, and the Content-Security-Policy
 * (that the server sends exactly this one is in connect.unit.test.ts).
 *
 * They are tripwires for the literal forms in our own source, not a proof: a text scan cannot follow
 * every computed name, and the bundled Privy library is not scanned. They make the ordinary way of
 * adding a wallet method, a network destination or a policy host fail here, so it gets a reviewer's
 * eyes on purpose.
 */

const dir = join(import.meta.dirname, "..", "connect-page", "src");
// Every file the bundler could resolve, at any depth.
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const files = walk(dir).filter((f) => /\.(m|c)?[jt]sx?$/.test(f));
const source = files.map((f) => readFileSync(f, "utf8")).join("\n");
/**
 * The invest view (Smart Growth) is the one file allowed more: it also signs a portfolio withdrawal's typed data and
 * an enrolment's 32 bytes, each checked by the command before it reaches the page. Every other file is held to the
 * earn and connect rules below, unchanged.
 */
const INVEST_FILE = join(dir, "invest.tsx");
const rest = files.filter((f) => f !== INVEST_FILE).map((f) => readFileSync(f, "utf8")).join("\n");
const invest = readFileSync(INVEST_FILE, "utf8");
const main = readFileSync(join(dir, "main.tsx"), "utf8");
// The same files with every comment removed by the TypeScript parser itself, so a `//` inside a string is not taken
// for one: what a comment names is not held to the checks that read this.
const code = files
  .map((f) => ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, false, /x$/.test(f) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)))
  .join("\n");

describe("the connect page's source", () => {
  it("imports the wallet library's main and Solana entries only", () => {
    const from = [...code.matchAll(/["'](@privy-io\/[^"']+)["']/g)].map((m) => m[1]!);
    expect([...new Set(from)].sort()).toEqual(["@privy-io/react-auth", "@privy-io/react-auth/solana"]);
  });

  it("control: the scan reads the page", () => {
    expect(files.map((f) => relative(dir, f))).toContain("main.tsx");
    expect(main).toContain("eth_sendTransaction");
  });

  const requestsIn = (text: string) => {
    const requests = [...text.matchAll(/\.request\s*\(/g)].length;
    const methods = [...text.matchAll(/\.request\s*\(\s*\{\s*method:\s*"([^"]+)"/g)].map((m) => m[1]);
    // Every request names its method as a literal, so this list is complete.
    expect(methods).toHaveLength(requests);
    return new Set(methods);
  };

  it("asks a wallet only for a sign-in signature, a gas estimate, a transaction and a chain switch", () => {
    expect(requestsIn(rest)).toEqual(new Set(["personal_sign", "eth_estimateGas", "eth_sendTransaction"]));
    // No request reached by a computed name, which the count above could not see.
    expect(source).not.toMatch(/\[\s*["'`]request["'`]\s*\]/);
    const walletCalls = new Set([...source.matchAll(/\bwallet\.(\w+)\s*\(/g)].map((m) => m[1]));
    expect(walletCalls).toEqual(new Set(["switchChain", "getEthereumProvider"]));
  });

  it("the invest view also signs typed data (a checked portfolio withdrawal), and nothing else beyond the rest", () => {
    expect(requestsIn(invest)).toEqual(new Set(["personal_sign", "eth_signTypedData_v4", "eth_estimateGas", "eth_sendTransaction"]));
    // The one form of typed-data signing it may use: the wallet's own eth_signTypedData_v4, never a hook or eth_sign.
    expect([...invest.matchAll(/signTypedData/gi)].map((m) => m[0])).toEqual(["signTypedData"]);
    expect(invest).toMatch(/method: "eth_signTypedData_v4"/);
  });

  it("the invest view acts only through the owner's own wallet, and switches to BNB Chain before typed data or a send", () => {
    // The wallet is chosen by the owner's address, never by position: a send's hash alone cannot say who sent it.
    expect(invest).toMatch(/wallets\.find\(\(w\) => w\.address\.toLowerCase\(\) === info\.owner\.toLowerCase\(\)\)/);
    expect(invest).not.toMatch(/wallets\s*\[/);
    expect([...invest.matchAll(/await wallet\.switchChain\(info\.chainId\)/g)]).toHaveLength(2);
  });

  it("the invest view sends the step the process holds now, with time left, and never the copy this tab polled", () => {
    const act = invest.slice(invest.indexOf("const act = useCallback"), invest.indexOf("} catch (e) {", invest.indexOf("const act = useCallback")));
    const send = act.slice(act.indexOf("// The step is read again from the process"));
    // The fresh read and both guards come before the wallet is asked for anything to send.
    expect(send.indexOf("const live =")).toBeGreaterThan(-1);
    expect(send.indexOf("const live =")).toBeLessThan(send.indexOf("live.msLeft"));
    expect(send.indexOf("live.msLeft")).toBeLessThan(send.indexOf("eth_estimateGas"));
    expect(send.indexOf("live.step?.index !== index")).toBeLessThan(send.indexOf("eth_estimateGas"));
    expect(send).toMatch(/\(live\.msLeft \?\? 0\) < MIN_MS_LEFT/);
    // And again after the network switch and the gas estimate, which can sit open, right before the send.
    expect(send.indexOf("const left = await readLive()")).toBeGreaterThan(send.indexOf("eth_estimateGas"));
    expect(send.indexOf("const left = await readLive()")).toBeLessThan(send.indexOf("sending = true;"));
    expect(send).toMatch(/\(left\.msLeft \?\? 0\) < MIN_MS_LEFT/);
    expect(invest).toMatch(/const MIN_MS_LEFT = 60_000;/);
    // The transaction is built from that fresh read alone: the step this tab rendered is not read for it.
    expect(send).toMatch(/const tx = \{ from: wallet\.address, to: now\.to, data: now\.data, value: "0x0" \};/);
    expect(send).not.toMatch(/\bask\.(to|data)\b/);
  });

  it("the invest view shows a step's terms, every line, above the button that asks the wallet", () => {
    expect(invest).toMatch(/\{shown\?\.terms && !phase\.done && \(/);
    const terms = invest.search(/shown\.terms\.map\(\(t, i\) => \(\s*<li key=\{i\}>\{t\}<\/li>\s*\)\)/);
    expect(terms).toBeGreaterThan(0);
    expect(terms).toBeLessThan(invest.indexOf('"Sign in wallet"'));
  });

  it("the invest view never says a transfer was not sent once the wallet was asked to send it", () => {
    // `sending` is set on the line before the send, and an error after it, with no hash, is "not confirmed sent".
    expect(invest).toMatch(/sending = true;\n\s*hash = \(await provider\.request\(\{ method: "eth_sendTransaction"/);
    const caught = invest.slice(invest.indexOf("} catch (e) {"));
    expect(caught.indexOf("if (sending)")).toBeGreaterThan(caught.indexOf("if (rejected(e))"));
    expect(caught.indexOf("if (sending)")).toBeLessThan(caught.indexOf("Not done:"));
    expect(caught).toMatch(/Not confirmed sent\. Check your wallet's activity/);
  });

  /**
   * A vault on an EVM chain is a request of the Tempora API, whose next step only exists once the one before it is
   * recorded, and which the process checks before every step. So the confirm and plan views send only the step as the
   * process holds it now (read from /info just before the wallet is asked), never a copy the tab kept, and never a step
   * with nothing to send. Their transaction is built from that fresh read alone.
   */
  const plan = readFileSync(join(dir, "plan.tsx"), "utf8");
  const sendBody = (text: string, from: string) => text.slice(text.indexOf(from), text.indexOf("} catch (e) {", text.indexOf(from)));
  it("the confirm view sends exactly the step the process holds now, and nothing for a step that is not ready", () => {
    const send = sendBody(main, "const send = useCallback(async () => {");
    expect(send).toMatch(/const now = live\.calls\?\.\[next\];/);
    expect(send).toMatch(/if \(!now \|\| !now\.to \|\| !now\.data\) \{/);
    expect(send).toMatch(/const tx = \{ from: wallet\.address, to: now\.to, data: now\.data, value: now\.value \};/);
    // The fresh read and its guard come before the wallet is asked for anything.
    expect(send.indexOf("const live =")).toBeLessThan(send.indexOf("if (!now"));
    expect(send.indexOf("if (!now")).toBeLessThan(send.indexOf("eth_estimateGas"));
    expect(send.indexOf("eth_estimateGas")).toBeLessThan(send.indexOf("eth_sendTransaction"));
    // No other source for what is sent: the step this tab rendered is not read for its destination or data.
    expect(send).not.toMatch(/\bcall\.(to|data|value)\b/);
  });

  it("the plan view sends exactly the step the process holds now, and nothing for a step that is not ready", () => {
    const send = sendBody(plan, "async (leg: LegView, _call: PlanCall, index: number, chainId: number)");
    expect(send).toMatch(/const call = live\.current\.chain === "solana" \? undefined : live\.current\.calls\[index\];/);
    expect(send).toMatch(/if \(!call \|\| !call\.to \|\| !call\.data\) throw/);
    expect(send).toMatch(/const tx = \{ from: wallet\.address, to: call\.to, data: call\.data, value: call\.value \};/);
    expect(send.indexOf("const live = await readInfo()")).toBeLessThan(send.indexOf("const call ="));
    expect(send.indexOf("const call =")).toBeLessThan(send.indexOf("eth_sendTransaction"));
    expect(send).not.toMatch(/\b_call\.(to|data|value)\b/);
  });

  it("the confirm and plan views read the time left again after the wallet's network switch, just before the send", () => {
    for (const [code, start] of [
      [main, "const send = useCallback(async () => {"],
      [plan, "async (leg: LegView, _call: PlanCall, index: number, chainId: number)"],
    ] as const) {
      const send = sendBody(code, start);
      const afterSwitch = send.slice(send.indexOf("switchChain"), send.indexOf("eth_sendTransaction"));
      expect(afterSwitch).toMatch(/msLeft \?\? 0\) < 60_000|msLeft < 60_000/);
    }
  });

  it("the plan view reads again, just before the send, that this is still the step to send", () => {
    const send = sendBody(plan, "async (leg: LegView, _call: PlanCall, index: number, chainId: number)");
    const last = send.slice(send.indexOf("eth_estimateGas"), send.indexOf('stage = "send"'));
    expect(last).toMatch(/const left = await readInfo\(\);\n\s*if \(left === "gone"\) throw [^\n]*\n\s*if \(left\.current\?\.leg !== leg\.leg \|\| left\.current\.next !== index\) throw /);
  });

  it("the plan view asks for no further step of a leg that has finished", () => {
    expect(plan).toMatch(/r = await sendCall\(leg, step\.calls\[i\]!, i, step\.chainId\);\n\s*if \(!r \|\| r\["stop"\] \|\| r\["finished"\]\) break;/);
  });

  it("the confirm and plan views never say a step was not sent once the wallet was asked: it is 'not confirmed sent'", () => {
    for (const text of [main.slice(main.indexOf("function Confirm(")), plan]) {
      expect(text).toMatch(/stage = "send";\n\s*hash = \(await provider\.request\(\{ method: "eth_sendTransaction"/);
      expect(text).toMatch(/await reject\(`not confirmed sent: the wallet returned an error without a transaction hash/);
    }
  });

  it("never signs typed data outside the invest view, signs or sends raw transactions, or reaches for key material", () => {
    expect(rest).not.toMatch(/signTypedData/i);
    for (const banned of [
      /eth_sign"/,
      /eth_signTransaction|signTransaction/,
      /eth_sendRawTransaction/,
      /useSendTransaction|useSignTypedData|useSignTransaction/,
      /exportWallet|privateKey|mnemonic|seed ?phrase/i,
    ]) {
      expect(source).not.toMatch(banned);
    }
  });

  /**
   * The Solana side signs through Privy's Solana hooks, which is why `useSignMessage` is not banned above by
   * name. Exactly these come from the Solana entry point, and none of Privy's EVM signing hooks are imported
   * from the main one, so an EVM path cannot pick up a hook that bypasses the wallet's own provider.
   */
  it("imports exactly the Solana hooks it needs, and no EVM signing hook", () => {
    const imports = (from: string) =>
      [...source.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*"${from.replace(/[/.]/g, "\\$&")}"`, "g"))]
        .flatMap((m) => m[1]!.split(","))
        .map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!)
        .filter(Boolean);
    expect(new Set(imports("@privy-io/react-auth/solana"))).toEqual(
      new Set(["defaultSolanaRpcsPlugin", "toSolanaWalletConnectors", "useSignAndSendTransaction", "useSignMessage", "useWallets", "useStandardWallets", "ConnectedStandardSolanaWallet", "SolanaStandardWallet"]),
    );
    for (const name of imports("@privy-io/react-auth")) expect(name, "an EVM signing hook from the main entry").not.toMatch(/^use(Sign|Send)/);
    // The named-import list above is the only way a Privy hook reaches the page: no namespace or default
    // import, no dynamic import or require of a Privy module, and no hook reached as a property
    // (`P.useSignMessage`), each of which would bring a signing hook in without appearing in that list.
    expect(source).not.toMatch(/import\s+(\*\s*as\s+\w+|(?!type\b)\w+\s*,?)\s*(\{[^}]*\}\s*)?from\s*["']@privy-io\//);
    expect(source).not.toMatch(/\b(import|require)\s*\(\s*["'`]@privy-io\//);
    expect(source).not.toMatch(/\.\s*use(Sign|Send)\w*/);
    // The Solana message the page signs is the sign-in challenge the local process issued, and nothing else.
    expect([...source.matchAll(/signMessage\(\{\s*message:\s*([^,]+),/g)].map((m) => m[1]!.trim())).toEqual(['new TextEncoder().encode(ch["message"])']);
  });

  /**
   * A plan with EVM and Solana legs connects the Solana account of the wallet the operator signed in with, and asks it
   * to sign and send through the Wallet Standard (`useStandardWallets`), as Privy itself does for an external Solana
   * wallet (#184). The only features the page may call are connecting an account and signing and sending a transaction:
   * never signing a message or a transaction it keeps, and never a feature named at run time.
   */
  it("calls a Solana wallet's own features only to connect it and to sign and send a transaction", () => {
    // Comments may name a feature; only code is held to this.
    const features = [...code.matchAll(/features\s*\[\s*"([^"]+)"\s*\]/g)].map((m) => m[1]);
    expect(features.length).toBeGreaterThan(0);
    expect(new Set(features)).toEqual(new Set(["standard:connect", "solana:signAndSendTransaction"]));
    // Every other way to reach the features object (`features?.[…]`, `features.x`, destructuring it, or giving it
    // another name) leaves a `features` that is not one of those lookups: outside comments, each must be one.
    const lookups = [...code.matchAll(/\bfeatures\s*\[\s*"(standard:connect|solana:signAndSendTransaction)"\s*\]/g)].length;
    expect(lookups).toBeGreaterThan(0);
    expect([...code.matchAll(/\bfeatures\b/g)].length).toBe(lookups);
  });

  it("writes no HTML from strings, evaluates no code, and stores nothing in the browser", () => {
    for (const banned of [
      /dangerouslySetInnerHTML/,
      /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write/,
      /\beval\b|new Function\b/,
      /localStorage|sessionStorage|indexedDB|document\.cookie/,
      // A global reached by a computed name ("local" + "Storage", "fetch") is how the checks above get evaded.
      /\b(window|globalThis|self|navigator|document)\s*\[/,
    ]) {
      expect(source).not.toMatch(banned);
    }
  });

  it("talks only to its own local server, by relative path", () => {
    const fetches = [...source.matchAll(/\bfetch\(\s*([^,)]+)/g)].map((m) => m[1]!.trim());
    expect(fetches.length).toBeGreaterThan(0);
    for (const target of fetches) expect(target === "path" || /^[`"']\//.test(target)).toBe(true);
    const posts = [...source.matchAll(/(?<!function )\bpost\(\s*([^,)]+)/g)].map((m) => m[1]!.trim());
    expect(posts.length).toBeGreaterThan(0);
    for (const target of posts) expect(target).toMatch(/^"\/(challenge|result)"$/);
    // fetch only ever called directly (never aliased), and no other way out: sockets, beacons, or an
    // image whose address is set from script (the policy admits images from any https host).
    expect(source).not.toMatch(/\bfetch\b(?!\s*\()/);
    expect(source).not.toMatch(/XMLHttpRequest|WebSocket|EventSource|sendBeacon|new Image\b|\.src\s*=[^=]/);
  });

  it("keeps WalletConnect off", () => {
    expect(main).toMatch(/walletConnect:\s*\{\s*enabled:\s*false\s*\}/);
  });

  it("gives the wallet only Robinhood Chain's and BNB Chain's own RPCs, not viem's lists", () => {
    // viem's Robinhood definition lists a third-party RPC beside the chain's own. The page's policy keeps the page
    // itself off it, but a wallet asked to add the chain takes the RPC list it is handed.
    const chains = /supportedChains:\s*\[([^\]]*)\]/.exec(code)?.[1]?.split(",").map((s) => s.trim());
    expect(chains).toEqual(["base", "arbitrum", "robinhoodChain", "mainnet", "monad", "bnbChain"]);
    // The same for BNB Chain (invest only): its own public RPC, the one src/invest/chain.ts names.
    const bnb = /const bnbChain\b[^;]*;/.exec(code)?.[0] ?? "";
    expect(bnb).toContain("...bsc");
    expect([...bnb.matchAll(/"((?:https?|wss?):\/\/[^"]+)"/g)].map((m) => m[1])).toEqual([BNB_INFO.publicRpc]);
    const def = /const robinhoodChain\b[^;]*;/.exec(code)?.[0] ?? "";
    expect(def).toContain("...robinhood");
    const urls = [...def.matchAll(/"((?:https?|wss?):\/\/[^"]+)"/g)].map((m) => m[1]);
    expect(urls).toEqual([CHAIN_INFO[4663].publicRpc]);
    expect(def).toMatch(/rpcUrls:\s*\{\s*default:\s*\{\s*http:\s*\[[^\]]*\]\s*\}\s*\}/);
  });
});

describe("the page's Content-Security-Policy", () => {
  const directives = new Map(PAGE_CSP.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k!, v]));

  it("admits scripts, frames and connections only from the page itself and the hosts Privy's window needs", () => {
    expect(Object.fromEntries(directives)).toEqual({
      "default-src": ["'self'"],
      "script-src": ["'self'", "https://challenges.cloudflare.com"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:", "blob:", "https:"],
      "font-src": ["'self'", "data:"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'none'"],
      "frame-ancestors": ["'none'"],
      "child-src": ["https://auth.privy.io"],
      "frame-src": ["https://auth.privy.io", "https://challenges.cloudflare.com"],
      "connect-src": ["'self'", "https://auth.privy.io", "https://*.rpc.privy.systems", "wss://*.rpc.privy.systems"],
      "worker-src": ["'self'"],
      "manifest-src": ["'self'"],
    });
    expect(directives.get("script-src")).not.toContain("'unsafe-inline'");
    expect(PAGE_CSP).not.toContain("'unsafe-eval'");
  });
});

describe("once the wallet has returned a hash", () => {
  it("every page says not to send it again", () => {
    const said = [...code.matchAll(/`[^`]*[Ss]ent, but not (?:confirmed|recorded) here[^`]*`/g)].map((m) => m[0]);
    expect(said).toHaveLength(4);
    for (const t of said) expect(t).toContain("Do not send it again: look it up first.");
  });
});

describe("a step stopped before the wallet is asked", () => {
  it("the confirm page never says to run the command again once an earlier step was sent", () => {
    const main = readFileSync(join(import.meta.dirname, "..", "connect-page", "src", "main.tsx"), "utf8");
    const at = main.indexOf("const goBack = next > 0 ?");
    const view = main.slice(at, main.indexOf("const cancel = async", at));
    expect(at).toBeGreaterThan(0);
    expect([...view.matchAll(/; \$\{goBack\}`/g)]).toHaveLength(2);
    // The words stand only where no earlier step was sent: in `goBack`, and in the "not confirmed sent" text.
    for (const m of view.matchAll(/run(?:ning)? the command again/g)) expect(view.slice(Math.max(0, m.index - 130), m.index)).toMatch(/next > 0 \?/);
  });
});

describe("a page whose command has ended, or a plan already under way", () => {
  it("never says to run the command again, or that nothing was sent", () => {
    expect([...code.matchAll(/throw new Error\(GONE\)/g)]).toHaveLength(3);
    expect(code).not.toMatch(/this page has expired; run/);
    expect(code).not.toMatch(/Run the command again from your agent/);
    const plan = readFileSync(join(import.meta.dirname, "..", "connect-page", "src", "plan.tsx"), "utf8");
    expect([...plan.matchAll(/Nothing has been sent\./g)]).toHaveLength(1);
    expect(plan).toMatch(/legs\.some\(\(l\) => l\.txs\.length > 0\) \? "What was already sent[^"]*" : legs\.some\(\(l\) => l\.status !== "pending"\) \? "How each earlier step ended[^"]*" : "Nothing has been sent\."/);
  });
});

describe("the wallet is asked for a transaction once", () => {
  it.each([
    ["main.tsx", "if (!(await takeAsk(next))) return setAsked(true)", 'method: "eth_sendTransaction"'],
    ["main.tsx", "if (!(await takeAsk(0))) return setAsked(true)", "await signAndSendTransaction("],
    ["invest.tsx", "if (!(await takeAsk(index))) return setMine(-1)", 'method: "eth_sendTransaction"'],
  ])("%s takes the ask (%s) before the wallet's one send", (file, take, send) => {
    const src = readFileSync(join(import.meta.dirname, "..", "connect-page", "src", file), "utf8");
    expect(src.split(take)).toHaveLength(2);
    expect(src.split(send)).toHaveLength(2);
    expect(src.indexOf(take)).toBeLessThan(src.indexOf(send));
  });
});

describe("only a decline frees the ask", () => {
  it("each view gives it back for a decline alone, or on Solana before the wallet was asked", () => {
    const calls = [...code.matchAll(/[^\n;{}]*(?:\n\s*)?await giveBackAsk\([^)]*\)/g)].map((m) => m[0].replace(/\s+/g, " ").trim());
    expect(calls.sort()).toEqual([
      'if (rejected(e) && sending) await giveBackAsk(index)',
      'if (stage === "send") await giveBackAsk(next)',
      'if (took && (stage === "prepare" || rejected(e))) await giveBackAsk(0)',
    ]);
    expect(code).toMatch(/if \(rejected\(e\)\) \{\s*if \(stage === "send"\)\s*await giveBackAsk\(next\)/);
  });

  it.each<[unknown, boolean]>([
    [{ code: 4001, message: "no" }, true],
    [{ code: "ACTION_REJECTED" }, true],
    [new Error("User rejected the request."), true],
    [new Error("MetaMask Tx Signature: User denied transaction signature."), true],
    [new Error("The user canceled the request"), true],
    [new Error("The node rejected the request: already known"), false],
    [new Error("request rejected by the RPC"), false],
    [new Error("superuser rejected"), false],
    [new Error("Internal error"), false],
  ])("%o reads as a decline: %s", (e, no) => expect(rejected(e)).toBe(no));

  it("a failure to note the ask is never told as the wallet's own", () => {
    expect(main).toMatch(/stage = "take";\s*if \(!\(await takeAsk\(next\)\)\)/);
    expect(main).toMatch(/if \(stage === "take"\) return setPhase\(\{ text: `Not sent: /);
  });

  it("a cancel with a request perhaps open in the wallet never says that nothing more will be sent", () => {
    expect(code).not.toMatch(/text: "Cancelled\. Nothing more/);
    expect(code.match(/cancelledText\("Nothing more/g)).toHaveLength(3);
  });
});

describe("declining in the wallet", () => {
  it("says only that this one was not sent, on every page: an earlier one may have been", () => {
    const branches = [...code.matchAll(/if \(rejected\(e\)\)(?: \{[^}]*\{[^}]*\}[^}]*\}|[^;]*;)/g)].map((m) => m[0]);
    expect(branches).toHaveLength(4);
    for (const b of branches) {
      expect(b).toMatch(/You declined this (?:step|transaction) in your wallet, so it was not (?:signed or )?sent\./);
      expect(b).not.toMatch(/nothing (?:was|is)/i);
    }
    expect(code).not.toMatch(/· nothing sent/);
  });
});

describe("the built connect page", () => {
  const built = readFileSync(join(import.meta.dirname, "..", "dist", "connect-page.js"), "utf8");

  // Text that survives minifying. The wallet library's fund sign-up is opened only by its own entry, which reports these.
  it("does not carry the opener of the wallet library's fund sign-up", () => {
    for (const mark of ["sdk_tmmf_flow_started", "Existing tMMF flow in progress"]) expect(built).not.toContain(mark);
  });

  // The page uses no zod: a change that brings it in fails here.
  it("carries no zod code", () => {
    const zod = readFileSync(join(import.meta.dirname, "..", "node_modules", "zod", "v4", "core", "errors.js"), "utf8");
    expect(zod).toContain("ZodError"); // the mark is zod's own
    for (const mark of ["ZodError", "invalid_type"]) expect(built).not.toContain(mark);
  });
});
