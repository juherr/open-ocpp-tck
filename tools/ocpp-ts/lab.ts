// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * lab.ts -- a charge point on `/lab`, for scenarios that send what a conforming
 * one never would.
 *
 * The runner sees it as any station: it boots, answers the CSMS and logs every
 * frame. A negative scenario gets the raw connection through `labOf`.
 */
import { connectLab, type LabConnection } from "@open-ocpp-stack/ocpp-ts/lab";
import { globalClient } from "@open-ocpp-stack/ocpp-ts/transports/websocket";
import { subprotocolOf } from "@open-ocpp-stack/ocpp-ts/wire";

import { resolveWsUrl, type SimConfig, type SimProcess } from "../../tck/sim";
import { handshakeHeaders, sdkVersion, stationLog } from "./log";

const connections = new WeakMap<SimProcess, LabConnection>();

/** The Lab connection behind a station of this module. */
export function labOf(sim: SimProcess): LabConnection {
  const lab = connections.get(sim);
  if (lab === undefined) throw new Error("this station has no Lab connection");
  return lab;
}

/** What the station sends to be a station: per protocol version. */
const BOOT = {
  "1.6": { chargePointVendor: "Open OCPP TCK", chargePointModel: "ocpp-ts Lab" },
  "2.0.1": {
    reason: "PowerUp",
    chargingStation: { vendorName: "Open OCPP TCK", model: "ocpp-ts Lab" },
  },
} as const;

export async function startLabStation(
  cpId: string,
  _templateId: string,
  cfg: SimConfig,
): Promise<SimProcess> {
  const version = sdkVersion(cfg.ocppVersion);
  let lab: LabConnection | undefined;

  const log = stationLog(
    cpId,
    cfg,
    `ocpp-ts Lab ${resolveWsUrl(cpId, cfg)} ${version}`,
    { connect: () => connect() },
    async () => {
      await lab?.close();
    },
  );

  /** Answers each CALL of the CSMS, so that it is not the station that stalls it. */
  async function pump(open: LabConnection): Promise<void> {
    let after = 0;
    for (;;) {
      const received = await open.next({ timeoutMs: 60_000, after });
      if (!received.ok) {
        if (received.error.kind === "timeout") continue;
        log.event({ event: "lab_ended", ...received.error });
        return;
      }
      after = received.value.sequence;
      const { message } = received.value;
      if (message?.messageType === 2) open.sendCallError(message.messageId, "NotSupported");
    }
  }

  async function connect(): Promise<void> {
    const connected = await connectLab({
      url: resolveWsUrl(cpId, cfg),
      client: globalClient(),
      open: { headers: handshakeHeaders(cfg) },
      protocols: [subprotocolOf(version)],
      onFrame: ({ direction, text, timestamp }) => {
        if (text !== undefined) log.wire({ direction, raw: text, at: timestamp });
      },
    });
    if (!connected.ok) {
      const { error } = connected;
      const reason = error.kind === "network" ? (error.reason ?? "no reason given") : "";
      throw new Error(`the Lab could not connect: ${error.kind} ${reason}`.trimEnd());
    }
    lab = connected.value;
    connections.set(log.sim, lab);
    void pump(lab);
    lab.sendCall("BootNotification", BOOT[version]);
  }

  return log.sim;
}
