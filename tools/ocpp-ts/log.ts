// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * log.ts -- what a station built on ocpp-ts hands the runner in place of the
 * simulator container's two outputs: the stdout lines, and the JSONL wire
 * trace. The runner then reads both exactly as it reads the container's, so no
 * verdict rule knows which station it is looking at.
 *
 * The line pump is `attachSimStreams` itself, over in-memory streams: the
 * waits, the call/response matching and the exit rejection are the real ones.
 */
import { appendFileSync } from "node:fs";

import { readFrameParts } from "@open-ocpp-stack/ocpp-ts/wire";
import { SCHEMA_VERSION, type TraceRecord } from "@open-ocpp-trace/core";
import { serializeRecord } from "@open-ocpp-trace/jsonl/writer";

import { attachSimStreams, type SimConfig, type SimProcess } from "../../tck/sim";
import type { Direction } from "../../tck/ocpp";
import { MESSAGE_TYPE_OF_ID } from "../../tck/trace";

export interface WireRecord {
  direction: Direction;
  raw: string;
  /** ISO 8601. */
  at: string;
}

export interface StationLog {
  readonly sim: SimProcess;
  wire(record: WireRecord): void;
  event(event: Record<string, unknown>): void;
}

type Commands = Record<string, (params: Record<string, unknown>) => unknown>;

/** The runner's name of a protocol, as ocpp-ts spells it. */
export function sdkVersion(ocppVersion: string): "1.6" | "2.0.1" {
  if (ocppVersion === "OCPP-1.6J") return "1.6";
  if (ocppVersion === "OCPP-2.0.1") return "2.0.1";
  throw new Error(`no ocpp-ts station for ${ocppVersion}`);
}

/** The handshake headers the simulator container would send: Basic auth, or none. */
export function handshakeHeaders(cfg: SimConfig): Record<string, string> {
  const { basicAuthUser: user, basicAuthPass: pass } = cfg;
  if (!user || !pass) return {};
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` };
}

/** Builds the `SimProcess` of a station that lives in this process. */
export function stationLog(
  cpId: string,
  cfg: SimConfig,
  argv: string,
  commands: Commands,
  stop: () => Promise<void>,
): StationLog {
  const ocppVersion = sdkVersion(cfg.ocppVersion);
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  const encoder = new TextEncoder();
  let open = true;
  const print = (line: string) => {
    if (open) out.enqueue(encoder.encode(`${line}\n`));
  };
  const streams = attachSimStreams({
    container: `ocpp-ts-${cpId}`,
    stdout: new ReadableStream({ start: (c) => void (out = c) }),
    stderr: new ReadableStream({ start: (c) => void (err = c) }),
    exited: new Promise((resolve) => (exit = resolve)),
    async write(text) {
      const { id, command, params = {} } = JSON.parse(text) as {
        id?: string;
        command: string;
        params?: Record<string, unknown>;
      };
      const run = commands[command];
      let answer: Record<string, unknown>;
      try {
        if (run === undefined) throw new Error(`unknown command ${command}`);
        answer = { ok: true, data: (await run(params)) ?? null };
      } catch (error) {
        answer = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (id !== undefined) print(JSON.stringify({ id, ...answer }));
      else if (answer.ok === false) print(JSON.stringify(answer));
    },
  });

  let stopped = false;
  const sim: SimProcess = {
    cpId,
    container: `ocpp-ts-${cpId}`,
    argv,
    get lines() {
      return streams.lines;
    },
    send: streams.send,
    call: streams.call,
    waitForLine: streams.waitForLine,
    async stop() {
      if (stopped) return;
      stopped = true;
      await stop();
      open = false;
      out.close();
      err.close();
      exit(0);
      await streams.drained;
    },
  };

  return {
    sim,
    wire({ direction, raw, at }) {
      print(`[${at}] [INFO] [WebSocket] ${direction === "sent" ? "Sent" : "Received"}: ${raw}`);
      if (cfg.tracePath === undefined) return;
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        // Not a frame: a trace record cannot carry it, the log line does.
        return;
      }
      const parts = readFrameParts(value);
      const messageType = MESSAGE_TYPE_OF_ID[parts.messageType ?? 0];
      if (messageType === undefined) return;
      // A member a malformed frame lacks stays absent, and is not validated
      // here: `readTrace` is what refuses such a record.
      const record = {
        schemaVersion: SCHEMA_VERSION,
        timestamp: at,
        transport: "json",
        ocppVersion,
        direction: direction === "sent" ? "cp-to-csms" : "csms-to-cp",
        messageType,
        messageId: parts.messageId,
        ...(messageType === "CALL" ? { action: parts.action } : {}),
        ...(messageType === "CALLERROR"
          ? { error: { code: parts.errorCode, description: parts.errorDescription, details: parts.errorDetails } }
          : {}),
        chargePointId: cpId,
        raw,
      } as TraceRecord;
      appendFileSync(cfg.tracePath, serializeRecord(record, { validate: false }));
    },
    event: (event) => print(JSON.stringify(event)),
  };
}
