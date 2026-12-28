// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * negative.ts -- what a CSMS answers to a CALL it cannot accept.
 *
 * Each probe is a CALL whose refusal the specification settles, followed by a
 * Heartbeat: the Heartbeat is what tells a CSMS that ignored the probe from one
 * that is gone.
 *
 *   - the reply is a CALLERROR: PASS, and its code has to be in the table of the
 *     version (OCPP-J 1.6 4.2.3 Table 7, OCPP 2.0.1 Part 4 4.3 Table 8);
 *   - the reply is a CALLRESULT: FAIL, the CSMS accepted it;
 *   - no reply, and the Heartbeat was answered: FAIL, it was ignored;
 *   - no reply, and nothing after it: SKIPPED, the evidence stops there, as
 *     `assertAllAnswered` reads an outstanding CALL.
 */
import type { LabFrame } from "@open-ocpp-stack/ocpp-ts/lab";
import { decodeFrame, isRpcErrorCode } from "@open-ocpp-stack/ocpp-ts/wire";

import type { AssertRecorder } from "../../tck/assert";
import type { ScenarioOcppVersion, ScenarioSpec } from "../../tck/spec-types";
import { labOf } from "./lab";
import { sdkVersion } from "./log";

interface Probe {
  name: string;
  action: string;
  payload: unknown;
}

/** Both editions name these actions, and both refuse each of these payloads. */
const PROBES: readonly Probe[] = [
  { name: "an action that does not exist", action: "TckUnknownAction", payload: {} },
  { name: "an Authorize without its required member", action: "Authorize", payload: {} },
  { name: "a Heartbeat whose payload is a string", action: "Heartbeat", payload: "now" },
];

type Outcome =
  | { kind: "reply"; frame: LabFrame }
  | { kind: "ignored" }
  | { kind: "cut"; reason: string };

export interface Probed {
  probe: Probe;
  outcome: Outcome;
}

export function negativeSpec(
  ocppVersion: ScenarioOcppVersion,
  replyMs = 5_000,
): ScenarioSpec<Probed[]> {
  return {
    templateId: ocppVersion === "OCPP-1.6J" ? "lab16-refused-calls" : "lab201-refused-calls",
    description: "CALLs a CSMS cannot accept are answered with a CALLERROR",
    ocppVersion,
    tags: ["authorization"],
    runsSimTemplate: false,
    bootWaitSecs: 1,
    holdSecs: 1,
    async drive({ sim }) {
      const lab = labOf(sim);
      const probed: Probed[] = [];
      for (const probe of PROBES) {
        probed.push({ probe, outcome: await run(probe) });
      }
      return probed;

      async function run(probe: Probe): Promise<Outcome> {
        const sent = lab.sendCall(probe.action, probe.payload);
        if (!sent.ok) return { kind: "cut", reason: `the probe was not sent (${sent.error.kind})` };
        const { sequence, message } = sent.value;
        const wait = { timeoutMs: replyMs, after: sequence };
        const reply = await lab.awaitReply(message.messageId!, wait);
        if (reply.ok) return { kind: "reply", frame: reply.value };
        const beat = lab.sendCall("Heartbeat", {});
        if (!beat.ok) return { kind: "cut", reason: describe(reply.error) };
        const alive = await lab.awaitReply(beat.value.message.messageId!, wait);
        return alive.ok ? { kind: "ignored" } : { kind: "cut", reason: describe(alive.error) };
      }
    },
    assert({ rec, driveState }) {
      for (const { probe, outcome } of driveState) judge(rec, probe, outcome, ocppVersion);
    },
  };
}

const describe = (error: { kind: string; code?: number }) =>
  error.code === undefined ? error.kind : `${error.kind} ${error.code}`;

function judge(
  rec: AssertRecorder,
  probe: Probe,
  outcome: Outcome,
  ocppVersion: ScenarioOcppVersion,
): void {
  const refused = `${probe.name} is answered with a CALLERROR`;
  const coded = `${probe.name}: the error code is in the table of the version`;
  if (outcome.kind === "cut") {
    rec.skip(refused, `no reply, and nothing after it: ${outcome.reason}`);
    return;
  }
  if (outcome.kind === "ignored") {
    rec.fail(refused, "never answered, while the Heartbeat sent after it was");
    return;
  }
  const { text = "" } = outcome.frame;
  const version = sdkVersion(ocppVersion);
  const decoded = decodeFrame(text, { version });
  if (!decoded.ok) {
    rec.fail(refused, `the reply is no OCPP-J frame (${decoded.diagnostic.reason}): ${text}`);
    return;
  }
  const { frame } = decoded;
  if (frame[0] !== 4) {
    rec.fail(refused, `answered as if it were valid: ${text}`);
    return;
  }
  rec.pass(refused);
  // Membership only: neither edition says which code a given fault takes, so
  // "a better one exists" would fail a CSMS on our reading of the table.
  if (isRpcErrorCode(version, frame[2])) rec.pass(`${coded} (got ${frame[2]})`);
  else rec.fail(coded, `got ${frame[2]}`);
}
