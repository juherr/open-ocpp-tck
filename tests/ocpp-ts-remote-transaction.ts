// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * tools/ocpp-ts/station.ts acts out a remote transaction only as far as the CSMS
 * takes it: a connection that closes on the way ends the run with a
 * `station_error`, at once and with no further CALL, and a remote command
 * outside its moment, or for another transaction, is Rejected.
 *
 * In-process because each row is a CSMS that closes, or commands, at a chosen
 * moment, which no bundled one can be asked for. The CSMS is the SDK's
 * `listenLab` on loopback, and the first row, the whole transaction, is the
 * control.
 */
import { listenLab, type LabConnection } from "@open-ocpp-stack/ocpp-ts/lab";
import { bunServerAdapter } from "@open-ocpp-stack/ocpp-ts/transports/websocket";

import { defaultSimConfig } from "../tck/sim";
import { startSdkStation } from "../tools/ocpp-ts/station";

const TRANSACTION = 7;
/** Far below the ten seconds of a CALL: a run that ends later was not ended by the close. */
const END_MS = 3_000;

/** What the CSMS does once it has answered a step of the station. */
type React = (lab: LabConnection) => unknown;

const start: React = (lab) =>
  lab.sendCall("RemoteStartTransaction", { idTag: "TAG", connectorId: 1 });
const stopOf =
  (transactionId: number): React =>
  (lab) =>
    lab.sendCall("RemoteStopTransaction", { transactionId });
const close: React = (lab) => lab.close(1001);

/** The steps of the control: every CALL of the station, by action or by status. */
const BOOT = ["BootNotification", "Available", "Available"];
const STARTED = [...BOOT, "Preparing", "StartTransaction", "Charging"];
const WHOLE = [...STARTED, "StopTransaction", "Finishing", "Available"];
const CLOSED = /the connection closed during the transaction/;

/**
 * `on` maps the number of steps seen so far to what the CSMS does then.
 * `replies` is the status the station gave each remote command, in order.
 */
interface Row {
  name: string;
  on: Record<number, React[]>;
  /** The step the CSMS leaves unanswered. */
  unanswered?: number;
  steps: string[];
  replies: string[];
  error?: RegExp;
}

const rows: Row[] = [
  {
    name: "a whole transaction",
    on: { 3: [start], 6: [stopOf(TRANSACTION)] },
    steps: WHOLE,
    replies: ["Accepted", "Accepted"],
  },
  { name: "closed before the remote start", on: { 3: [close] }, steps: BOOT, replies: [], error: CLOSED },
  {
    name: "closed instead of an answer to StartTransaction",
    on: { 3: [start], 5: [close] },
    unanswered: 5,
    steps: STARTED.slice(0, 5),
    replies: ["Accepted"],
    error: /no transaction started: /,
  },
  {
    name: "closed before the remote stop",
    on: { 3: [start], 6: [close] },
    steps: STARTED,
    replies: ["Accepted"],
    error: CLOSED,
  },
  {
    name: "a stop before any transaction",
    on: { 3: [stopOf(TRANSACTION), start], 6: [stopOf(TRANSACTION)] },
    steps: WHOLE,
    replies: ["Rejected", "Accepted", "Accepted"],
  },
  {
    name: "a stop of another transaction",
    on: { 3: [start], 6: [stopOf(TRANSACTION + 1), stopOf(TRANSACTION)] },
    steps: WHOLE,
    replies: ["Accepted", "Rejected", "Accepted"],
  },
  {
    name: "a second start, during the transaction",
    on: { 3: [start], 6: [start, stopOf(TRANSACTION)] },
    steps: WHOLE,
    replies: ["Accepted", "Rejected", "Accepted"],
  },
  {
    name: "a second stop, once stopping",
    on: { 3: [start], 6: [stopOf(TRANSACTION)], 7: [stopOf(TRANSACTION)] },
    steps: WHOLE,
    replies: ["Accepted", "Accepted", "Rejected"],
  },
];

const seen = rows.map(() => ({ steps: [] as string[], replies: [] as string[] }));

const adapter = bunServerAdapter();
const stop = listenLab({
  server: adapter,
  upgrade: ({ protocols }) => ({ accept: true, protocol: protocols[0] }),
  onError: (error) => console.error(error),
  onConnection: async (lab, { path }) => {
    const index = Number(/(\d+)$/.exec(path)?.[1]);
    const { steps, replies } = seen[index]!;
    let after = 0;
    for (;;) {
      const received = await lab.next({ timeoutMs: 10_000, after });
      if (!received.ok) return;
      after = received.value.sequence;
      const { message } = received.value;
      if (message?.messageType === 3) replies.push((message.value[2] as { status: string }).status);
      if (message?.messageType !== 2) continue;
      steps.push((message.value[3] as { status?: string }).status ?? String(message.action));
      if (steps.length !== rows[index]!.unanswered) {
        lab.sendCallResult(message.messageId!, ANSWERS[String(message.action)] ?? {});
      }
      for (const react of rows[index]!.on[steps.length] ?? []) react(lab);
    }
  },
});
const ANSWERS: Record<string, unknown> = {
  BootNotification: { status: "Accepted", currentTime: new Date().toISOString(), interval: 300 },
  StartTransaction: { transactionId: TRANSACTION, idTagInfo: { status: "Accepted" } },
};
const http = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: adapter.fetch,
  websocket: adapter.websocket,
});

const results = await Promise.all(
  rows.map(async (row, index) => {
    const cfg = defaultSimConfig({ SIM_WS_URL: `ws://127.0.0.1:${http.port}` });
    const sim = await startSdkStation(String(index), "cert16-tc011-remote-start-stop", cfg);
    // Waiting for the start before the CSMS can send one, as the runner has it.
    await sim.send({ command: "run_scenario", params: { scenarioId: "any" } });
    await sim.send({ command: "connect" });
    const end = await sim
      .waitForLine(/"event":"(scenario_completed|station_error)"/, END_MS)
      .catch((error: Error) => `no end: ${error.message}`);
    await sim.stop();
    const { steps, replies } = seen[index]!;
    const ok =
      steps.join() === row.steps.join() &&
      replies.join() === row.replies.join() &&
      (row.error ?? /"scenario_completed"/).test(end);
    return { ok, line: `${row.name}: ${steps.slice(3).join(" ")} | ${replies.join(" ")} | ${end}` };
  }),
);
stop();
for (const { ok, line } of results) console.log(`${ok ? "ok  " : "FAIL"} ${line}`);
// `http` is left to `process.exit`: on Bun 1.3.14 `stop(true)` never resolves
// once the server itself has closed a WebSocket, as three rows do.
process.exit(results.every(({ ok }) => ok) ? 0 : 1);
