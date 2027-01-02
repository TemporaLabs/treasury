/**
 * The invest page: the owner's own wallet signs or sends each step a `treasury invest` command puts here, one at a
 * time. The command decides the steps and checks each one before it reaches this page; this page shows the step as the
 * command described it and hands it to the wallet. It asks the command for the current step every two seconds.
 */
import React, { useCallback, useEffect, useState } from "react";
import { useLogin, usePrivy, useWallets } from "@privy-io/react-auth";
import { AlreadyAsked, askAnswered, cancelledText, DEALT_WITH, sayDealtWith, ButtonIcon, CheckMark, type Earlier, EarlierAsk, errText, giveBackAsk, GONE, Page, post, reject, rejected, sayNotSent, secret, Status, takeAsk, WalletMark, type Phase } from "./shared";

type View = { title: string; description: string; facts: { label: string; value: string }[]; warning?: string; terms?: string[] };
type Ask =
  | { kind: "sign_text"; message: string }
  | { kind: "sign_bytes"; bytes: string }
  | { kind: "sign_typed"; typedData: Record<string, unknown> }
  | { kind: "send"; to: string; data: string; value: "0" };
export type InvestInfo = {
  mode: "invest";
  appId: string;
  title: string;
  owner: string;
  chainId: number;
  chainName: string;
  step?: { index: number; view: View; ask: Ask };
  ending?: { ok: boolean; text: string };
  /** The wallet was already asked for the waiting transfer. */
  asked?: boolean;
  earlier?: Earlier;
  /** How long the page's flow has left (the server adds it to every /info answer). */
  msLeft?: number;
};

const POLL_MS = 2_000;
/** A send needs this long left on the page: the wallet's own prompt takes time, as on the confirm and plan views. */
const MIN_MS_LEFT = 60_000;

/** What the process holds now, or nothing when it cannot be read. */
const readLive = () => fetch(`/info?s=${secret}`).then((r) => (r.ok ? (r.json() as Promise<InvestInfo>) : undefined), () => undefined);

export function Invest({ info: first }: { info: InvestInfo }) {
  const { ready, authenticated, logout } = usePrivy();
  const { wallets } = useWallets();
  const { login } = useLogin();
  const [info, setInfo] = useState<InvestInfo>(first);
  const [phase, setPhase] = useState<Phase>({ text: "" });
  const [handled, setHandled] = useState<number>(-1);
  // The transfer this tab itself asked the wallet for: any other one marked `asked` was asked for by another tab, or before a reload.
  const [mine, setMine] = useState<number>(-1);
  const wallet = wallets.find((w) => w.address.toLowerCase() === info.owner.toLowerCase());
  const step = info.step && info.step.index > handled ? info.step : undefined;

  // The command puts the next step here when it is ready: ask for it until the page ends.
  useEffect(() => {
    if (phase.done) return;
    const t = setInterval(() => {
      void fetch(`/info?s=${secret}`)
        .then((r) => (r.ok ? (r.json() as Promise<InvestInfo>) : undefined))
        .then((v) => {
          if (!v) return setPhase((p) => (p.done ? p : { text: "This page has ended. Go back to your agent.", done: true }));
          setInfo(v);
          if (v.ending) setPhase({ text: v.ending.text, tone: v.ending.ok ? "ok" : "bad", done: true });
        }, () => undefined);
    }, POLL_MS);
    return () => clearInterval(t);
  }, [phase.done]);

  const act = useCallback(async () => {
    if (!wallet || !step) return;
    const { ask, index } = step;
    let hash: string | undefined;
    // Set just before the wallet is asked to send: from then on, an error without a hash does not mean nothing was sent.
    let sending = false;
    try {
      setPhase({ text: "Check your wallet.", busy: true });
      const provider = await wallet.getEthereumProvider();
      let value: string;
      if (ask.kind === "sign_text") {
        value = (await provider.request({ method: "personal_sign", params: [ask.message, wallet.address] })) as string;
      } else if (ask.kind === "sign_bytes") {
        // Hex, so the wallet signs these exact bytes, never their text.
        value = (await provider.request({ method: "personal_sign", params: [ask.bytes, wallet.address] })) as string;
      } else if (ask.kind === "sign_typed") {
        // A wallet signs typed data only for the chain it is on, and the authorization names BNB Chain.
        await wallet.switchChain(info.chainId);
        value = (await provider.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(ask.typedData)] })) as string;
      } else {
        // The step is read again from the process just before the wallet is asked, as the confirm view does: what is
        // sent is what the process holds now, checked, never a copy this tab polled earlier. The page may also have
        // sat open past the flow's time limit; leave a minute for the wallet's own prompt.
        const live = await readLive();
        if (!live) throw new Error(GONE);
        // Another tab may have handled this step already: only this tab is stale, so it stops without reporting a
        // rejection, which would end the whole flow.
        if (live.step?.index !== index) return setPhase({ text: "This step was already handled, perhaps in another tab. Close this tab and use the other one.", tone: "bad", done: true });
        if ((live.msLeft ?? 0) < MIN_MS_LEFT) throw new Error("less than a minute is left on this page; run the command again");
        const now = live.step.ask;
        if (now.kind !== "send") throw new Error("the step changed; run the command again");
        await wallet.switchChain(info.chainId);
        const tx = { from: wallet.address, to: now.to, data: now.data, value: "0x0" };
        const est = BigInt((await provider.request({ method: "eth_estimateGas", params: [tx] })) as string);
        // The wallet's network switch and gas estimate can sit open: read the time left again just before the send.
        const left = await readLive();
        if (!left || (left.msLeft ?? 0) < MIN_MS_LEFT) throw new Error("less than a minute is left on this page; run the command again");
        // Before the ask is taken, so a look at the process in between never reads this tab's own ask as another's.
        setMine(index);
        if (!(await takeAsk(index))) return setMine(-1), setInfo({ ...left, asked: true }), setPhase({ text: "" });
        sending = true;
        hash = (await provider.request({ method: "eth_sendTransaction", params: [{ ...tx, chainId: `0x${info.chainId.toString(16)}`, gas: `0x${((est * 3n) / 2n).toString(16)}` }] })) as string;
        value = hash;
      }
      const r = await post("/result", { index, value });
      if (!r.ok) throw new Error(r.reason ?? "refused");
      askAnswered();
      setHandled(index);
      setPhase({ text: ask.kind === "send" ? "Sent. Waiting for the next step." : "Signed. Waiting for the next step.", busy: true });
    } catch (e) {
      const text = errText(e);
      if (hash) {
        setPhase({ text: `Sent, but not recorded here. Do not send it again: look it up first. (${text})`, tone: "bad", done: true });
        return void (await reject(text, { hash, index }));
      }
      if (rejected(e) && sending) await giveBackAsk(index);
      if (rejected(e)) return setPhase({ text: "You declined this step in your wallet, so it was not signed or sent. Try again, or cancel.", tone: "bad" });
      if (sending) {
        // The wallet may have broadcast it before failing: never say it was not sent.
        const why = `not confirmed sent: ${text}. Check your wallet's activity on ${info.chainName} before trying again`;
        setPhase({ text: `Not confirmed sent. Check your wallet's activity on ${info.chainName} before trying again, or starting any other deposit, withdrawal or plan. (${text})`, tone: "bad", done: true });
        return void (await reject(why, { index }));
      }
      setPhase({ text: `Not done: ${text}`, tone: "bad", done: true });
      await reject(text);
    }
  }, [wallet, step, info.chainId, info.chainName]);

  const cancel = async () => {
    setPhase({ text: cancelledText("Nothing more will be signed or sent."), tone: "bad", done: true });
    await reject("cancelled by the owner on the invest page");
  };
  const asked = info.asked === true && step !== undefined && step.index !== mine;
  const earlier = step?.ask.kind === "send" ? info.earlier : undefined;
  const notSent = async (e: Earlier) => {
    const r = await sayNotSent(e).catch(() => undefined);
    if (r?.ok) return setInfo((v) => ({ ...v, earlier: undefined }));
    setPhase({ text: "This page could not go on. Reload it.", tone: "bad" });
  };
  const dealtWith = async (e: Earlier) => {
    const r = await sayDealtWith(e).catch(() => undefined);
    setPhase(r?.ok ? { text: DEALT_WITH, done: true } : { text: "This page could not go on. Reload it.", tone: "bad" });
  };
  const endAsked = async () => {
    setPhase({ text: "Ended. Check your wallet's activity and tell your agent what it shows. Do not start another deposit, withdrawal or plan until you have.", tone: "bad", done: true });
    await reject("ended by the owner on the invest page");
  };

  const shown = step?.view;
  return (
    <Page mark={phase.tone === "ok" ? <CheckMark /> : <WalletMark />} title={shown?.title ?? info.title} lede={shown?.description ?? "Waiting for the next step from your agent."}>
      <p className="oat-fine">
        Wallet: <span className="oat-mono">{info.owner}</span> on {info.chainName}
      </p>
      {shown && !phase.done && (
        <section className="oat-panel">
          <dl className="oat-dl">
            {shown.facts.map((f) => (
              <React.Fragment key={f.label}>
                <dt>{f.label}</dt>
                <dd className="oat-mono">{f.value}</dd>
              </React.Fragment>
            ))}
          </dl>
        </section>
      )}
      {shown?.terms && !phase.done && (
        <section className="oat-panel" aria-labelledby="terms-title">
          <h2 className="oat-terms-title" id="terms-title">
            Before you sign
          </h2>
          <ul className="oat-terms">
            {shown.terms.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        </section>
      )}
      {shown?.warning && !phase.done && (
        <p className="oat-status" data-tone="bad">
          {shown.warning}
        </p>
      )}
      {!phase.done &&
        (asked ? (
          <AlreadyAsked onEnd={() => void endAsked()} />
        ) : earlier ? (
          <EarlierAsk earlier={earlier} onNotSent={() => void notSent(earlier)} onDealtWith={() => void dealtWith(earlier)} onEnd={() => void endAsked()} />
        ) : !ready ? (
          <p className="oat-status">Loading.</p>
        ) : !authenticated || !wallet ? (
          <>
            <button className="oat-btn" onClick={() => void (authenticated ? logout().then(() => login(), () => undefined) : login())}>
              <ButtonIcon />
              {authenticated ? "Sign out and sign in again" : "Sign in with Privy"}
            </button>
            <p className="oat-fine">Sign in with the wallet {info.owner}. No other wallet can act on this page.</p>
            <button className="oat-text" onClick={() => void cancel()}>
              Cancel
            </button>
          </>
        ) : step ? (
          <>
            <button className="oat-btn" disabled={phase.busy} onClick={() => void act()}>
              {step.ask.kind === "send" ? "Send in wallet" : "Sign in wallet"}
            </button>
            <button className="oat-text" disabled={phase.busy} onClick={() => void cancel()}>
              Cancel
            </button>
          </>
        ) : (
          <button className="oat-text" onClick={() => void cancel()}>
            Cancel
          </button>
        ))}
      <Status phase={phase} />
    </Page>
  );
}
