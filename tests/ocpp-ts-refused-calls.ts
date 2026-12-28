// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * tools/ocpp-ts/negative.ts tells a CSMS that refuses an invalid CALL from one
 * that accepts it, ignores it, refuses it badly, or is gone.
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
import { defaultSimConfig } from "../tck/sim";
import type { AssertContext, DriveContext } from "../tck/spec-types";
import { sleep } from "../tck/util";
import { startLabStation } from "../tools/ocpp-ts/lab";
import { negativeSpec, type Probed } from "../tools/ocpp-ts/negative";

/** Returns true to answer nothing from there on, the connection still open. */
type Answer = (lab: LabConnection, messageId: string, action?: string) => unknown;

/** How long the station waits for a reply. */
const REPLY_MS = 500;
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
  ["stops answering", "S S S", /nothing after it: timeout/, () => true],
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
    for (;;) {
      const received = await lab.next({ timeoutMs: 10_000, after });
      if (!received.ok) return;
      after = received.value.sequence;
      const { message } = received.value;
      if (message?.messageType !== 2 || message.messageId === undefined) continue;
      if (isProbe(message.action, message.value[3])) {
        if ((await answer(lab, message.messageId, message.action)) === true) return;
      } else {
        lab.sendCallResult(message.messageId, {
          status: "Accepted",
          currentTime: new Date().toISOString(),
          interval: 300,
        });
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
for (const { name, ok, got, why } of results) {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} a CSMS that ${name}: ${got} ${why}`);
}
process.exit(failed === 0 ? 0 : 1);
