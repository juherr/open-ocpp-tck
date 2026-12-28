// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * negative.ts -- what a CSMS answers to a CALL it cannot accept.
 *
 * Each probe is a CALL whose refusal the specification settles. A Heartbeat
 * follows them when one went unanswered: a CSMS that answers any CALL sent after
 * a probe ignored that probe, one that answers none is gone.
 *
 *   - the reply is a CALLERROR: PASS, and its code has to be in the table of the
 *     version (OCPP-J 1.6 4.2.3 Table 7, OCPP 2.0.1 Part 4 4.3 Table 8);
 *   - the reply is a CALLRESULT: FAIL, the CSMS accepted it;
 *   - no reply, and a CALL sent after it was answered: FAIL, it was ignored;
 *   - no reply, and a later frame is no OCPP-J: FAIL, it may be the reply;
 *   - no reply, and nothing after it: SKIPPED, the evidence stops there, as
 *     `assertAllAnswered` reads an outstanding CALL.
 */
import type { LabConnection, LabFrame } from "@open-ocpp-stack/ocpp-ts/lab";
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
  | { kind: "unreadable"; reason: string }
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
      return probeAll(labOf(sim), ocppVersion, replyMs);
    },
    assert({ rec, driveState }) {
      for (const { probe, outcome } of driveState) judge(rec, probe, outcome, ocppVersion);
    },
  };
}

/** A CALL, and why the wait for its reply ended without one. */
interface Sent {
  id?: string;
  /** Of its frame; past every frame when the connection had ended before it. */
  sequence: number;
  unanswered: string | undefined;
}

/**
 * Sends every probe and reads what came of each. Throws when a CALL could not be
 * sent for a reason of our own: that says nothing of the CSMS. A connection that
 * ended after a first probe does, and leaves the later ones without evidence.
 */
export async function probeAll(
  lab: LabConnection,
  ocppVersion: ScenarioOcppVersion,
  replyMs: number,
): Promise<Probed[]> {
  const sent: (Sent & { probe: Probe })[] = [];
  for (const probe of PROBES) sent.push({ probe, ...(await send(probe.action, probe.payload)) });
  if (sent.some(({ unanswered }) => unanswered !== undefined)) await send("Heartbeat", {});
  // Read once all is over: a reply may come after the wait for it.
  const frames = lab.frames();
  return sent.map(({ probe, ...one }) => ({ probe, outcome: outcomeOf(one, frames, ocppVersion) }));

  async function send(action: string, payload: unknown): Promise<Sent> {
    const call = lab.sendCall(action, payload);
    if (!call.ok) {
      if (call.error.kind === "closed" && sent.length > 0) {
        return { sequence: Infinity, unanswered: "the connection had closed before it was sent" };
      }
      throw new Error(`the station could not send ${action} (${call.error.kind})`);
    }
    const { sequence, message } = call.value;
    const id = message.messageId!;
    const reply = await lab.awaitReply(id, { timeoutMs: replyMs, after: sequence });
    return { id, sequence, unanswered: reply.ok ? undefined : describe(reply.error) };
  }
}

function outcomeOf(
  { id, sequence, unanswered }: Sent,
  frames: readonly LabFrame[],
  ocppVersion: ScenarioOcppVersion,
): Outcome {
  const later = frames.filter((frame) => frame.sequence > sequence);
  // Any frame of the CSMS but a CALL, however malformed: `value[1]` is where an id is.
  const replies = later.filter(
    ({ direction, message }) => direction === "received" && message?.messageType !== 2,
  );
  const idOf = ({ message }: LabFrame) => message?.value[1];
  const frame = replies.find((reply) => id !== undefined && idOf(reply) === id);
  if (frame !== undefined) return { kind: "reply", frame };
  const calls = later.filter(({ direction, message }) => direction === "sent" && message?.messageType === 2);
  const ids = new Set(calls.map(idOf));
  for (const reply of replies) {
    // One that carries the id of a later CALL is the reply to that CALL.
    if (ids.has(idOf(reply))) continue;
    const { text = "" } = reply;
    const decoded = decodeFrame(text, { version: sdkVersion(ocppVersion) });
    if (!decoded.ok) return { kind: "unreadable", reason: `${decoded.diagnostic.reason}: ${text}` };
  }
  if (replies.some((reply) => ids.has(idOf(reply)))) return { kind: "ignored" };
  return { kind: "cut", reason: unanswered ?? "no reason" };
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
    rec.fail(refused, "never answered, while a CALL sent after it was");
    return;
  }
  if (outcome.kind === "unreadable") {
    rec.fail(refused, `no reply with its id, and a frame after it is no OCPP-J frame (${outcome.reason})`);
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
