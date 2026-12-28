// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * station.ts -- a conforming charge point on ocpp-ts sessions, for the runner to
 * drive in place of the simulator container.
 *
 * On 1.6 it acts out two scenario templates: TC_023 (Authorize refused) and
 * TC_011 (remote start and stop). On 2.0.1 it boots and presents a token on the
 * `authorize` command, which is all TC_C_02 asks of it. Every frame the runner
 * judges comes from the SDK's `message-observed` events, that is from the wire,
 * never from what `call` returned.
 */
import { call, createStation, defineOffer, onCalls, onEvent } from "@open-ocpp-stack/ocpp-ts/rpc";
import type { Session } from "@open-ocpp-stack/ocpp-ts/rpc";
import { close, connectWebSocket, globalClient } from "@open-ocpp-stack/ocpp-ts/transports/websocket";
import { schemas as v16 } from "@open-ocpp-stack/ocpp-ts/validation/v16";
import { schemas as v201 } from "@open-ocpp-stack/ocpp-ts/validation/v201";

import { resolveWsUrl, type StartStation } from "../../tck/sim";
import { sleep } from "../../tck/util";
import { handshakeHeaders, sdkVersion, stationLog } from "./log";

type Station = Session<"1.6", "json", "station">;
type Station201 = Session<"2.0.1", "json", "station">;

/** The CERT023 tag of each TC_023 variant. */
const DENIED_TAGS: Record<string, string> = {
  "cert16-tc023-1-authorize-invalid": "CERT023-INV",
  "cert16-tc023-2-authorize-expired": "CERT023-EXP",
  "cert16-tc023-3-authorize-blocked": "CERT023-BLK",
};
const REMOTE_START_STOP = "cert16-tc011-remote-start-stop";

/** Every scenario this station can act out; it refuses to start for another. */
export const SDK_SCENARIOS: readonly string[] = [
  ...Object.keys(DENIED_TAGS),
  REMOTE_START_STOP,
  "cert201-tcc02-authorize-invalid",
];

export const startSdkStation: StartStation = async (cpId, templateId, cfg) => {
  if (!SDK_SCENARIOS.includes(templateId)) throw new Error(`no ocpp-ts station acts out ${templateId}`);
  const endpoint = createStation({
    offers: [
      sdkVersion(cfg.ocppVersion) === "1.6"
        ? defineOffer({ version: "1.6", binding: "json", schemas: v16 })
        : defineOffer({ version: "2.0.1", binding: "json", schemas: v201 }),
    ],
    observation: "raw",
  });
  let session: Station | Station201 | undefined;
  let stop = async () => {};
  let remoteStart: ((idTag: string) => void) | undefined;
  let remoteStop: { transactionId: number; resolve: () => void } | undefined;

  const log = stationLog(
    cpId,
    cfg,
    `ocpp-ts station ${resolveWsUrl(cpId, cfg)} ${cfg.ocppVersion}`,
    {
      load_scenario_template: ({ templateId: id }) => ({ scenarioId: id }),
      get_scenario: ({ scenarioId }) => ({ id: scenarioId }),
      remove_scenario: () => null,
      load_scenario: () => null,
      connect: () => start(boot),
      run_scenario: () => start(act),
      authorize: ({ tagId }) => start(() => authorize201(String(tagId))),
    },
    () => stop(),
  );

  /** Runs what a command only starts; a failure is logged, and the run judged on its frames. */
  function start(run: () => Promise<void>): void {
    run().catch((error: unknown) => log.event({ event: "station_error", error: String(error) }));
  }

  /** Dials what the simulator container would, where the SDK builds its own URL and header. */
  const client = globalClient();
  const dial: typeof client = {
    ...client,
    open: (_url, protocols, limits, done) =>
      client.open(resolveWsUrl(cpId, cfg), protocols, limits, done, { headers: handshakeHeaders(cfg) }),
  };

  // Endpoint events, so that a frame of the opening is not missed.
  onEvent(endpoint, "message-observed", ({ direction, raw, at }) => {
    if (raw === undefined) return;
    log.wire({ direction: direction === "outgoing" ? "sent" : "received", raw, at });
  });

  const disconnected = new Promise<void>((resolve) => {
    onEvent(endpoint, "connection-closed", () => resolve());
  });
  /** Waits for a command of the CSMS, which a closed connection can no longer bring. */
  const whileConnected = <T>(command: Promise<T>): Promise<T> =>
    Promise.race([
      command,
      disconnected.then(() => Promise.reject(new Error("the connection closed during the transaction"))),
    ]);

  const current = (): Station => {
    if (session?.version !== "1.6") throw new Error("the station is not connected over 1.6");
    return session;
  };
  const status = (connectorId: number, value: "Available" | "Preparing" | "Charging" | "Finishing") =>
    call(current(), "StatusNotification", { connectorId, errorCode: "NoError", status: value });

  async function boot(): Promise<void> {
    const connected = await connectWebSocket(endpoint, {
      url: cfg.wsUrl,
      identity: cpId,
      client: dial,
      onSession: (opened) => {
        session = opened;
        if (opened.version === "2.0.1") return;
        onCalls(opened, {
          RemoteStartTransaction: ({ idTag }, { afterReply }) => {
            if (remoteStart === undefined) return { status: "Rejected" };
            afterReply(({ kind }) => kind === "result" && remoteStart?.(idTag));
            return { status: "Accepted" };
          },
          RemoteStopTransaction: ({ transactionId }, { afterReply }) => {
            const stopping = remoteStop;
            if (stopping?.transactionId !== transactionId) return { status: "Rejected" };
            afterReply(({ kind }) => kind === "result" && stopping?.resolve());
            return { status: "Accepted" };
          },
          GetConfiguration: () => ({ configurationKey: [], unknownKey: [] }),
          ChangeConfiguration: () => ({ status: "NotSupported" }),
        });
      },
    });
    if (!connected.ok) {
      log.event({ event: "connection_failed", error: connected.error });
      return;
    }
    stop = () => close(connected.value).then(() => undefined);
    const { session: opened } = connected.value;
    if (opened.version === "2.0.1") return boot201(opened);
    const booted = await call(current(), "BootNotification", {
      chargePointVendor: "Open OCPP TCK",
      chargePointModel: "ocpp-ts station",
    });
    if (!booted.ok || booted.value.status !== "Accepted") return;
    await status(0, "Available");
    await status(1, "Available");
  }

  async function boot201(opened: Station201): Promise<void> {
    const booted = await call(opened, "BootNotification", {
      reason: "PowerUp",
      chargingStation: { vendorName: "Open OCPP TCK", model: "ocpp-ts station" },
    });
    if (!booted.ok || booted.value.status !== "Accepted") return;
    await call(opened, "StatusNotification", {
      timestamp: new Date().toISOString(),
      connectorStatus: "Available",
      evseId: 1,
      connectorId: 1,
    });
  }

  async function authorize201(idToken: string): Promise<void> {
    if (session?.version !== "2.0.1") throw new Error("the station is not connected over 2.0.1");
    await call(session, "Authorize", { idToken: { idToken, type: "ISO14443" } });
  }

  async function act(): Promise<void> {
    log.event({ event: "scenario_started", templateId });
    const denied = DENIED_TAGS[templateId];
    if (denied !== undefined) await deniedAuthorize(denied);
    else if (templateId === REMOTE_START_STOP) await remoteTransaction();
    else throw new Error(`${templateId} has no simulator template to act out`);
    log.event({ event: "scenario_completed", templateId });
  }

  async function deniedAuthorize(idTag: string): Promise<void> {
    await status(1, "Preparing");
    const authorized = await call(current(), "Authorize", { idTag });
    if (authorized.ok && authorized.value.idTagInfo.status === "Accepted") {
      await call(current(), "StartTransaction", startRequest(idTag));
    }
    await sleep(2000);
    await status(1, "Available");
  }

  async function remoteTransaction(): Promise<void> {
    const requested = new Promise<string>((resolve) => (remoteStart = resolve));
    const idTag = await whileConnected(requested).finally(() => (remoteStart = undefined));
    await status(1, "Preparing");
    // No Authorize first, as the simulator: AuthorizeRemoteTxRequests is off.
    const started = await call(current(), "StartTransaction", startRequest(idTag));
    if (!started.ok) throw new Error(`no transaction started: ${started.error.kind}`);
    const { transactionId } = started.value;
    const stopped = new Promise<void>((resolve) => (remoteStop = { transactionId, resolve }));
    try {
      await status(1, "Charging");
      await whileConnected(stopped);
    } finally {
      remoteStop = undefined;
    }
    await call(current(), "StopTransaction", {
      transactionId,
      idTag,
      meterStop: 500,
      timestamp: new Date().toISOString(),
      reason: "Remote",
    });
    await status(1, "Finishing");
    await status(1, "Available");
  }

  return log.sim;
};

const startRequest = (idTag: string) => ({
  connectorId: 1,
  idTag,
  meterStart: 0,
  timestamp: new Date().toISOString(),
});
