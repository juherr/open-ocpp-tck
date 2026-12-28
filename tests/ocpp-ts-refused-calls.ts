// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * tools/ocpp-ts/negative.ts tells a CSMS that refuses an invalid CALL from one
 * that accepts it, ignores it, refuses it badly, or is gone; and
 * tools/ocpp-ts/run.ts exits 0 only for a scenario that was judged.
 *
 * In-process because each row is a CSMS answering a chosen wrong way, which no
 * bundled one can be asked for. The CSMS here is the SDK's `listenLab` on
 * loopback, so the frames cross a real socket and the station is the one a live
 * run uses. The first row is the control; every other one differs from it by its
 * answer to the probes, and has to be judged so for its own reason.
 */
import { listenLab, type LabConnection } from "@open-ocpp-stack/ocpp-ts/lab";
import { bunServerAdapter } from "@open-ocpp-stack/ocpp-ts/transports/websocket";

import { AssertRecorder } from "../tck/assert";
import type { runScenario } from "../tck/main";
import { defaultSimConfig } from "../tck/sim";
import type { AssertContext, DriveContext } from "../tck/spec-types";
import { sleep } from "../tck/util";
import { startLabStation } from "../tools/ocpp-ts/lab";
import { negativeSpec, probeAll, type Probed } from "../tools/ocpp-ts/negative";
import { main } from "../tools/ocpp-ts/run";

/**
 * What it returns, if anything, is how every other CALL is answered from there
 * on: `silence`, the connection still open, or another answer.
 */
type Answer = (lab: LabConnection, messageId: string, action?: string) => unknown;

/** How long the station waits for a reply. */
const REPLY_MS = 500;
const silence: Answer = () => {};
const refuse: Answer = (lab, id) => lab.sendCallError(id, "FormationViolation");
const ignored = /never answered, while a CALL sent after it was/;

/**
 * `checks` is every check of the three probes in order, by initial: a refused
 * probe has two, the CALLERROR and its code, any other outcome has one. Each
 * check that is no PASS has to give `reason`.
 */
const rows: [name: string, checks: string, reason: RegExp | undefined, answer: Answer][] = [
  ["refuses", "PP PP PP", undefined, refuse],
  ["accepts", "F F F", /as if it were valid/, (lab, id) => lab.sendCallResult(id, {})],
  ["ignores", "F F F", ignored, () => {}],
  ["uses a code of 2.0.1", "PF PF PF", /^got FormatViolation/, (lab, id) => lab.sendCallError(id, "FormatViolation")],
  ["answers four elements", "F F F", /invalid-arity/, (lab, id) => lab.sendText(`[4,"${id}","GenericError",""]`)],
  ["answers another id", "F F F", ignored, (lab) => lab.sendCallError("-1", "FormationViolation")],
  ["ignores the first probe only", "F PP PP", ignored, (lab, id, action) =>
    action === "TckUnknownAction" ? undefined : refuse(lab, id)],
  ["refuses after the wait", "PP PP PP", undefined, async (lab, id) => {
    await sleep(REPLY_MS + 20);
    refuse(lab, id);
  }],
  ["closes the connection", "S S S", /nothing after it: .*closed/, (lab) => void lab.close(1002)],
  ["stops answering", "S S S", /nothing after it: timeout/, () => silence],
  ["answers in no JSON", "F F F", /no OCPP-J frame \(.*oops/, (lab) => lab.sendText("oops")],
  ["answers a text message type", "F F F", /no OCPP-J frame/, (lab, id) => lab.sendText(`["4","${id}","GenericError","",{}]`)],
  ["ignores the probes, then answers the Heartbeat with two elements", "F F F", ignored, () =>
    (lab: LabConnection, id: string) => lab.sendText(`[3,"${id}"]`)],
  ["ignores the probes, then answers the Heartbeat in no JSON", "F F F", /no OCPP-J frame \(.*oops/, () =>
    (lab: LabConnection) => lab.sendText("oops")],
];

const isProbe = (action: string | undefined, payload: unknown) =>
  action === "TckUnknownAction" || action === "Authorize" || payload === "now";

const adapter = bunServerAdapter();
const stop = listenLab({
  server: adapter,
  upgrade: ({ protocols }) => ({ accept: true, protocol: protocols[0] }),
  onError: (error) => console.error(error),
  onConnection: async (lab, { path }) => {
    const answer = rows[Number(/(\d+)$/.exec(path)?.[1])]![3];
    let after = 0;
    let ordinary: Answer = (open, id) =>
      open.sendCallResult(id, {
        status: "Accepted",
        currentTime: new Date().toISOString(),
        interval: 300,
      });
    for (;;) {
      const received = await lab.next({ timeoutMs: 10_000, after });
      if (!received.ok) return;
      after = received.value.sequence;
      const { message } = received.value;
      if (message?.messageType !== 2 || message.messageId === undefined) continue;
      if (isProbe(message.action, message.value[3])) {
        const next = await answer(lab, message.messageId, message.action);
        if (typeof next === "function") ordinary = next as Answer;
      } else {
        ordinary(lab, message.messageId);
      }
    }
  },
});
const http = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: adapter.fetch,
  websocket: adapter.websocket,
});

const spec = negativeSpec("OCPP-1.6J", REPLY_MS);
const results = await Promise.all(
  rows.map(async ([name, checks, reason], index) => {
    const cfg = { ...defaultSimConfig({ SIM_WS_URL: `ws://127.0.0.1:${http.port}` }) };
    const sim = await startLabStation(String(index), spec.templateId, cfg);
    await sim.send({ command: "connect" });
    await sim.waitForLine(/Received: \[3,/, 2_000);
    const driveState = await spec.drive!({ sim } as DriveContext);
    await sim.stop();
    const rec = new AssertRecorder();
    await spec.assert({ rec, driveState } as unknown as AssertContext<Probed[]>);
    const got = rec.results.map(({ status }) => status[0]).join("");
    const why = rec.results.filter(({ status }) => status !== "PASS").map(({ detail }) => detail ?? "");
    const ok = got === checks.replaceAll(" ", "") && why.every((one) => reason?.test(one));
    return { name, ok, got, why: why[0] ?? "" };
  }),
);
stop();
// `http` is left to `process.exit`: on Bun 1.3.14 `stop(true)` never resolves
// once the server itself has closed a WebSocket, as one row does.

let failed = 0;
const report = (ok: boolean, line: string) => {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${line}`);
};
for (const { name, ok, got, why } of results) report(ok, `a CSMS that ${name}: ${got} ${why}`);

// A CALL the station could not send is an error of the run, never a verdict:
// at once, or once the connection ended before any probe.
for (const kind of ["not-sent", "closed"] as const) {
  const lab = { sendCall: () => ({ ok: false, error: { kind } }), frames: () => [] };
  const outcome = await probeAll(lab as unknown as LabConnection, "OCPP-1.6J", REPLY_MS).then(
    () => "a verdict",
    (error: Error) => error.message,
  );
  report(outcome.includes(`could not send TckUnknownAction (${kind})`), `a probe that is ${kind}: ${outcome}`);
}

// The command line: what it refuses before any station starts, and its exit codes.
const judged = (verdict: "pass" | "fail" | "skip"): typeof runScenario => async () => {
  const rec = new AssertRecorder();
  rec[verdict]("a check", "a detail");
  return { kind: "checked", rec } as Awaited<ReturnType<typeof runScenario>>;
};
const TC023 = "cert16-tc023-1-authorize-invalid";
const commands: [name: string, id: string, code: number, run: typeof runScenario][] = [
  ["a scenario no station acts out", "cert16-tc003-charging-plugin-first", 2, judged("pass")],
  ["an unregistered scenario", "nothing", 2, judged("pass")],
  ["NOT_APPLICABLE", TC023, 2, async () => ({ kind: "not-applicable", reason: "no such operation" })],
  ["FAIL", TC023, 1, judged("fail")],
  ["PARTIAL", TC023, 0, judged("skip")],
  ["PASS", "cert201-tcc02-authorize-invalid", 0, judged("pass")],
  ["PASS on the Lab", "lab201-refused-calls", 0, judged("pass")],
];
for (const [name, id, expected, run] of commands) {
  const code = await main([id], run);
  report(code === expected, `${name} exits ${code}`);
}
process.exit(failed === 0 ? 0 : 1);
