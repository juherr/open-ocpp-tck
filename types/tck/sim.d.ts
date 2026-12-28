/**
 * Derived from shiv3/ocpp-cp-simulator scripts/steve-verify/runner/sim.ts @ 604054adb0d7d7129a26a5f1ad2d5fdc290d1ca1 (Apache-2.0). Modified: the hardcoded docker argv is now built from SimConfig; the `-v <repoRoot>:/app -w /app` bind mount and `repoRoot` are gone (the published image ships the CLI); the image is pinned by digest; `--network` left the default path; outgoing WS Basic auth and an optional cpId-in-path WS URL were added; every trace of the command redacts the password; the line pump, the waiter list, `send` and an id-correlated `call()` live in `attachSimStreams` over a `SimIo` so a guard can drive them without a process, waitForLine is a predicate wait applied to a RegExp and takes a `fromIndex` past which the existing lines are scanned, and stdout's EOF rejects every pending wait with the exit code instead of leaving it to its timeout. stop(), container cleanup and signal handlers are byte-for-byte upstream.
 *
 * sim.ts -- docker-spawned simulator process: launches the ocpp-cp-simulator
 * CLI in JSON Lines mode inside a container (port of lib.sh's sim_start),
 * feeds it JSON commands directly over the child's stdin (no intermediate
 * feeder shell script -- lib.sh needed one only because its `docker run -d`
 * detaches immediately; spawning attached via Bun.spawn lets this driver
 * write commands with real timing control instead), and streams stdout back
 * as lines for the caller to parse (ocpp.ts) or wait on.
 *
 * Upstream ran `oven/bun:1.3-alpine` with the checkout bind-mounted at /app.
 * Here the published image `ghcr.io/shiv3/ocpp-cp-simulator` carries the CLI
 * itself (a bundle, `dist-cli/main.js`, since 0.10.0), so there is no repo to
 * mount, and the container runs on the image's OWN entrypoint: from 0.10.0
 * (upstream #688) `docker/entrypoint.sh` hands an argv that contains `--json`
 * to the CLI as it is, with none of the daemon flags it otherwise composes.
 * `buildDockerArgs` always emits `--json`, so that is the whole contract.
 *
 * Images before 0.10.0 have no such detection: their entrypoint always
 * appends `--http-host 0.0.0.0 --unsafe-remote --web-console $HTTP_PORT`,
 * which puts the CLI in daemon mode -- `[server] …` lines and no JSON Lines
 * event stream -- and a scenario then waits out its whole budget. Every run
 * up to 0.7.12 therefore overrode the entrypoint with `bun src/cli/main.ts`,
 * and that is still how to run such a `SIM_IMAGE`:
 * `SIM_ENTRYPOINT=bun SIM_COMMAND=src/cli/main.ts`. The 0.10.x images keep a
 * shim at that path for this repository's sake (upstream #346), which nothing
 * here relies on any more.
 */
import type { ScenarioOcppVersion } from "./spec-types";
/**
 * Default simulator image, PINNED BY DIGEST (repo convention: never
 * `latest`, never a bare tag). This is the multi-arch index digest of
 * `ghcr.io/shiv3/ocpp-cp-simulator:0.10.1`, resolved 2026-11-10 with
 * `docker buildx imagetools inspect`; it therefore still selects the right
 * per-platform manifest on amd64 and arm64. Override with `SIM_IMAGE`.
 *
 * THE ONLY DECLARATION OF THIS DIGEST. A shell caller that needs to `docker
 * pull` or smoke-test the image before a campaign must read it back with
 * `ocpp-tck print-sim-image` rather than repeat the literal: a second copy in
 * a wrapper script lets the preflight validate one image while the run uses
 * another, and once the wrapper lives in a different repository from this
 * file, nothing can ever make the two agree again.
 */
export declare const DEFAULT_SIM_IMAGE = "ghcr.io/shiv3/ocpp-cp-simulator@sha256:1324a3b71615164940cdf36f269b4d5848741f6dff7a5379b6531aa2fb923209";
/** What the CLI writes back for a command that carried an `id`
 *  (`toJsonResponse` in upstream's `apps/cli/src/output.ts` at the pinned tag). */
export type SimResponse = {
    ok: true;
    data: unknown;
} | {
    ok: false;
    error: string;
};
/**
 * The response to the call whose id is `id`, or undefined when `line` is
 * anything else -- an event, another call's response, a frame log line.
 *
 * ATTRIBUTED BY THE `id` MEMBER AND NOTHING ELSE. Not by position in the
 * stream (events interleave with responses on the same stdout), and not by
 * where `id` sits in the line: the CLI happens to serialise it first, and a
 * pattern anchored on that would be a fact about upstream's key order wearing
 * the shape of a protocol. The line is parsed, then asked.
 */
export declare function parseResponse(line: string, id: string): SimResponse | undefined;
/**
 * The OCPP versions the pinned image's CLI accepts, spelled as it spells them.
 *
 * TYPED ON WHAT THE CLI TAKES, NOT ON WHAT THIS SUITE TESTS. The list is read
 * off `--help` at {@link DEFAULT_SIM_IMAGE} (issue #57), and it is wider than
 * the versions any scenario here drives -- narrowing it to those would make the
 * type a statement about our scenarios wearing the shape of a statement about
 * the simulator, and the first `OCPP-1.6S` question would be a type error
 * instead of an experiment.
 */
export declare const SIM_OCPP_VERSIONS: readonly ["OCPP-1.2", "OCPP-1.5", "OCPP-1.6J", "OCPP-1.6S", "OCPP-2.0.1", "OCPP-2.1"];
export type SimOcppVersion = (typeof SIM_OCPP_VERSIONS)[number];
/** What the CLI itself defaults to when `--ocpp-version` is absent, so the 47
 *  `cert16-` scenarios keep running exactly what they have always run. */
export declare const DEFAULT_SIM_OCPP_VERSION: SimOcppVersion;
export interface SimConfig {
    /** Simulator container image. Pinned by digest by default
     *  ({@link DEFAULT_SIM_IMAGE}); `SIM_IMAGE` overrides. */
    image: string;
    /** CSMS WebSocket base URL the charge point dials out to. */
    wsUrl: string;
    /** docker network for the container. Undefined (the default) means the
     *  stock bridge network, which is what a PUBLIC CSMS needs: the container
     *  must reach the internet. `SIM_NETWORK` is the escape hatch for a CSMS
     *  reachable only on a user-defined docker network -- a CSMS addressed by
     *  container name rather than by public hostname. */
    network?: string;
    /** Whether the charge point id is appended as a path segment to
     *  {@link wsUrl} (`ws://host/path/<cpId>`) or passed only via `--cp-id`.
     *  OCPP 1.6-J convention is to append it, and every CSMS this harness has
     *  driven so far does -- but the target CSMS's exact URL shape is not
     *  settled, so `SIM_WS_APPEND_CP_ID=0` turns it off. */
    appendCpIdToWsPath: boolean;
    /** Basic auth username for the OUTGOING CP -> CSMS WebSocket. Undefined
     *  when `SIM_WS_BASIC_USER` is unset: no auth flags are passed at all. */
    basicAuthUser?: string;
    /** Basic auth password for the OUTGOING CP -> CSMS WebSocket
     *  (`SIM_WS_BASIC_PASS`). NEVER rendered in a trace -- see
     *  {@link renderDockerArgs}. */
    basicAuthPass?: string;
    /** Container entrypoint override (`SIM_ENTRYPOINT`). Undefined by default:
     *  the image's own entrypoint is the one that knows how to run its CLI, see
     *  this module's header. An empty string means the same as unset. */
    entrypoint?: string;
    /** Argv placed after the image, ahead of the connection flags
     *  (`SIM_COMMAND`, split on whitespace). Empty by default. */
    command: string[];
    /** OCPP version the charge point speaks (`SIM_OCPP_VERSION` or the explicit
     *  diagnostic `SIM_FORCE_OCPP_VERSION`). A PROPERTY OF THE SCENARIO, not of the CSMS -- and deliberately not on the driver's
     *  {@link https://github.com/juherr/open-ocpp-tck/issues/57 transport
     *  defaults}, see the note beside `SimTransportDefaults` in driver.ts. */
    ocppVersion: SimOcppVersion;
    /**
     * HOST path of the JSONL wire trace this container appends to, or undefined
     * for no trace at all -- in which case the argv carries neither a mount nor
     * the flag.
     *
     * A host path, not the container's, because the mount is this function's
     * business: the file has to outlive `docker rm -f` (see {@link SimProcess} and
     * `stop()`), and a `--trace-output` pointing anywhere else writes into a
     * container that is deleted seconds later. That is exactly how the format was
     * unreachable through this runner until now.
     *
     * Set per scenario by the runner. `startSim` itself leaves it undefined, so a
     * library caller gets today's argv unless it asks for a trace.
     */
    tracePath?: string;
    /**
     * Extra CLI flags appended verbatim, whitespace-split from `SIM_EXTRA_ARGS`
     * (e.g. `--connectors 2`).
     *
     * THE LAST WORD ON THE TWO FLAGS THIS MODULE PASSES AS A PREFERENCE --
     * `--ocpp-version` and `--trace-output`, see {@link buildDockerArgs}. It is
     * NOT the last word on the connection flags: `--ws-url`, `--cp-id` and
     * `--json` are how this runner finds, names and parses the charge point at
     * all, and a scenario whose container answered on another id would report
     * another station's wire. Overriding those is `SIM_WS_URL` and
     * `OCPP_CP_IDS`, which change the run rather than one container's argv.
     */
    extraArgs: string[];
}
/** Whether `extraArgs` already carries `flag`, in either spelling the CLI's
 *  parser accepts. What makes {@link SimConfig.extraArgs} the last word on the
 *  two flags that consult it, without depending on how upstream resolves a
 *  repeated option.
 *
 *  EXPORTED for the runner, which is the only place that can see both this and
 *  a scenario's declared protocol: being the last word is right for an operator
 *  overriding a default, and wrong -- silently -- when what it overrides is a
 *  certification case's own version. See the refusal in main.ts. */
export declare function namesFlag(extraArgs: readonly string[], flag: string): boolean;
export declare function defaultSimConfig(env?: NodeJS.ProcessEnv): SimConfig;
/** Resolve simulator settings for one scenario. SIM_OCPP_VERSION is an
 *  assertion; SIM_FORCE_OCPP_VERSION is the explicit diagnostic escape hatch. */
export declare function simConfigForScenario(templateId: string, ocppVersion: ScenarioOcppVersion, env?: NodeJS.ProcessEnv): SimConfig;
/**
 * Whether a run should ask its container for a wire trace at all --
 * `SIM_TRACE=0` is the one thing that says no.
 *
 * HERE BECAUSE THIS MODULE OWNS THE `SIM_*` NAMESPACE. Every other variable in
 * it resolves in {@link defaultSimConfig}, and a reader auditing which of them
 * exist reads this file; one resolved in the runner instead is one they would
 * not find. It is also what puts the off switch under the same offline guard as
 * its neighbours, which a `process.env` read inside the runner cannot be.
 *
 * NOT A `SimConfig` FIELD, and that was tried: the config already carries
 * {@link SimConfig.tracePath}, whose absence IS "no trace", so a boolean beside
 * it is a second source of the same truth that can contradict it -- and the
 * path is one file per scenario attempt, which this module has no way to name.
 * The caller asks this, then decides the path.
 */
export declare function traceRequested(env?: NodeJS.ProcessEnv): boolean;
/** The WebSocket URL this charge point dials, honouring
 *  {@link SimConfig.appendCpIdToWsPath}. Exported for the scope/driver
 *  modules and tests. */
export declare function resolveWsUrl(cpId: string, cfg: SimConfig): string;
/**
 * The full `docker` argv (without the leading "docker") for one simulator
 * container. Pure -- exported so the runner and its tests can inspect what
 * would be launched without launching it.
 */
export declare function buildDockerArgs(cpId: string, container: string, cfg: SimConfig): string[];
/**
 * Human-readable rendering of {@link buildDockerArgs} with the Basic auth
 * password replaced. Everything that logs the command -- stderr traces,
 * results/*.log, error messages -- MUST go through this: the raw argv holds
 * `SIM_WS_BASIC_PASS` in clear text.
 */
export declare function renderDockerArgs(args: readonly string[]): string;
export interface SimProcess {
    readonly cpId: string;
    readonly container: string;
    /** The docker command line this container was started with, rendered and
     *  password-redacted -- the record, not a reconstruction. It is here rather
     *  than rebuilt by callers because it is the only line that says which OCPP
     *  protocol a run spoke, and a caller re-deriving it from the same inputs
     *  can drift from what was actually spawned the moment either side gains an
     *  argument. `runScenario` writes it as the first line of `results/*.log`. */
    readonly argv: string;
    /** Every stdout line seen so far, in order (JSON events, JSON command
     *  responses, and the plain-text Logger lines ocpp.ts parses). */
    readonly lines: readonly string[];
    /** Writes one JSON command line to the CLI's stdin (JSON Lines protocol). */
    send(command: Record<string, unknown>): Promise<void>;
    /**
     * Sends one JSON command WITH an id and resolves with the `data` of the
     * response that carries that id, or rejects with the CLI's own error text
     * when it answers `ok: false` -- and after `timeoutMs` when it does not
     * answer at all.
     *
     * WHY A SECOND VERB BESIDE `send`. The commands the runner has always sent
     * are fire-and-forget by nature -- `connect` is answered by a frame on the
     * wire, `run_scenario_template` by a `scenario_started` event -- and their
     * responses were ignored, which is how a refused one (`already running`)
     * sat in every results/*.log for a year. The template-once sequence in
     * tck/template-once.ts is different in kind: its second command needs the
     * FIRST one's answer (the scenario id, then the definition), so the
     * response is the payload rather than a receipt.
     */
    call(command: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
    /** Resolves with the first line (existing or future) matching `pattern`,
     *  or rejects after `timeoutMs` -- every wait in this module is bounded.
     *  `fromIndex` (default 0) skips the existing lines before it: a caller
     *  that has already READ `lines` up to some length and found nothing it
     *  wanted waits from there, so a line it already rejected cannot resolve
     *  the wait again -- see tck/boot-quiet.ts for the loop that made this
     *  necessary. Future lines always qualify. */
    waitForLine(pattern: RegExp, timeoutMs: number, fromIndex?: number): Promise<string>;
    /** Closes stdin (lets the CLI exit on its own EOF handler), then
     *  docker-stop/rm the container unconditionally and reap the local
     *  process. Idempotent, never throws. */
    stop(): Promise<void>;
}
/**
 * Starts the station a scenario runs under. {@link startSim} is one; another
 * owes the runner a working {@link SimProcess}, since verdicts are read off its
 * lines and off the wire trace it writes to `cfg.tracePath`.
 */
export type StartStation = (cpId: string, templateId: string, cfg: SimConfig) => Promise<SimProcess>;
/** What {@link assertNoForeignSweep} decides, split from how it learns the
 *  container names so the rule can be checked without a docker daemon. */
export interface ForeignSweep {
    /** OUR charge point ids that a container we did not start is already
     *  driving. Non-empty means refuse. */
    readonly shared: string[];
    /** The other sweeps' stations, for the note: the charge point id where the
     *  container name yields one, the container name itself where it does not. */
    readonly others: string[];
}
/**
 * Which of `cpIds` a foreign container is driving, and what else is running.
 *
 * THE REFUSAL DOES NOT PARSE THE CONTAINER NAME. It asks, of each id we are
 * about to drive, whether some foreign container's name starts with that id's
 * prefix -- so it carries no scenario namespace, and a `cert201-` container (or
 * a `cert21-` one, or a namespace nobody has proposed yet) is caught by the
 * same expression that catches `cert16-`. It was `/^simts-(.+?)-cert16-/`, and
 * the moment a 2.0.1 scenario existed half the suite would have lost the
 * protection silently.
 *
 * It also settles the ambiguity that regex could not: `cpId` comes from
 * `OCPP_CP_IDS`, so it may itself contain a hyphen, and no lazy or greedy
 * quantifier can say which hyphen of `simts-cp-1-cert16-tc001` ends the station.
 * Comparing against the roster asks the question the other way round: a
 * container belongs to `cpId` when its name is that station's prefix followed by
 * something that opens like a template id. Both halves are needed --
 * `simts-cp-` alone also prefixes station `cp-1`'s containers, so without the
 * second half a sweep on `cp` would refuse to start because a different sweep
 * is driving `cp-1`.
 *
 * WHERE A HYPHEN LEAVES TWO READINGS, IT ERRS TOWARDS REFUSING. A charge point
 * id containing `cert16-` makes `simts-cp-cert16-x-cert201-y` readable as
 * station `cp` or as station `cp-cert16-x`, and nothing in the name says which.
 * A spurious refusal costs a wait and names what it saw; a missed one costs the
 * sweep that attributes another sweep's rows to the CSMS under test.
 *
 * WHY NOT A DOCKER LABEL, which is the other shape proposed and removes the
 * class of bug rather than the instance: a label only exists on containers
 * started by code that carries it. Several checkouts of this repository drive
 * one daemon here, so a label-only guard is blind to every container started by
 * a checkout that predates the label -- silently, in exactly the situation this
 * guard exists for. The container name is the only identifier every sweep,
 * including the ones already running, agrees on.
 */
export declare function classifyForeignSims(containers: readonly string[], cpIds: readonly string[]): ForeignSweep;
/**
 * Refuses to start when another sweep is already driving one of OUR charge
 * points, and says so when one is driving different ones.
 *
 * WHY. Several checkouts of this repository get worked on at once against one
 * docker daemon, and nothing warns you. Two sweeps sharing a charge point id
 * interleave their scenarios in one CSMS database, and the result is not a
 * clean failure: a scenario reads a transaction row the OTHER run created and
 * reports a conformance finding about the CSMS. That happened here -- a TC_005
 * assertion failed on `id_tag CERT018`, a tag belonging to a different
 * scenario entirely -- and it cost a full sweep to attribute.
 *
 * THE CHECK IS ON THE CHARGE POINT ID, NOT ON "IS ANYTHING RUNNING", because
 * running two sweeps at once is legitimate and is the documented way out: a
 * second CSMS on its own ports with its own OCPP_CP_IDS (see
 * drivers/citrineos/README.md). Refusing that would forbid the fix along with
 * the problem. Sharing a cp-id is the part that cannot be made safe -- the
 * container name is daemon-global, so `docker run --name` collides even when
 * the two CSMS are genuinely separate.
 *
 * CALLED ONCE PER PROCESS, FROM THE ENTRY POINTS, and that placement is the
 * point rather than tidiness: `prepareStation()` writes to the CSMS before the
 * first container starts, so a check inside startSim() would refuse only after
 * this process had already written into a database another sweep was using.
 * It also runs before any container of ours exists, so our own parallel lanes
 * never look foreign to each other.
 */
export declare function assertNoForeignSweep(cpIds: readonly string[]): Promise<void>;
/** What {@link attachSimStreams} needs from a container process: its two
 *  output streams, its exit, and a way to write to its stdin. Named so a guard
 *  can hand it in-memory streams and a resolved exit. */
export interface SimIo {
    readonly container: string;
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
    /** Resolves with the exit code once the process is gone. */
    readonly exited: Promise<number | null>;
    /** Writes one line (newline included) to the process's stdin. */
    write(text: string): Promise<void>;
    /** How long to wait for `exited` after stdout closes before rejecting the
     *  pending waits with an unknown exit code. Defaults to
     *  {@link EXIT_GRACE_MS}; a guard shortens it. */
    readonly exitGraceMs?: number;
}
/** The waiting half of a {@link SimProcess}, over a {@link SimIo}. */
export interface SimStreams {
    readonly lines: readonly string[];
    readonly stderrLines: readonly string[];
    send(command: Record<string, unknown>): Promise<void>;
    call(command: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
    waitForLine(pattern: RegExp, timeoutMs: number, fromIndex?: number): Promise<string>;
    /** Settles once both output streams have been read to their end. */
    readonly drained: Promise<void>;
}
/**
 * The line pump, the waiter list, `send` and `call` -- everything a
 * {@link SimProcess} does with its process's streams -- over a {@link SimIo}
 * rather than over the `Bun.spawn` result, so that tests/sim-exit-rejects-waits.ts
 * can drive it with streams that close when the guard says so. `startSim` is
 * its one production caller.
 */
export declare function attachSimStreams(io: SimIo): SimStreams;
/** Starts a detached-from-shell but attached-to-us simulator container for
 *  one charge point, running JSON-Lines mode. `templateId` is only used to
 *  build a readable, collision-avoiding container name (mirrors lib.sh's
 *  sim_container_name). */
export declare function startSim(cpId: string, templateId: string, cfg: SimConfig): Promise<SimProcess>;
