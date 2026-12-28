#!/usr/bin/env bun
/**
 * Derived from shiv3/ocpp-cp-simulator scripts/steve-verify/runner/main.ts @ 604054adb0d7d7129a26a5f1ad2d5fdc290d1ca1 (Apache-2.0). Modified: the STEVE_DRIVER=api|ui selection is replaced by a CSMS driver loaded through ./driver-registry; a per-driver scope table (./scope) is consulted BEFORE any container starts and yields the NOT APPLICABLE verdict; UnsupportedOperationError (./driver) thrown out of drive() degrades to NOT APPLICABLE with a stderr WARNING; the PARTIAL verdict and the `skipped` summary column were added; the exit code is non-zero only for FAIL/ERROR; parallel lanes derive from the resolved station list instead of the fixed CERTCP1..3 trio; the SteVe capability probe is dropped; a scenario's declared OCPP 2.0.1 Reusable States (./states-201) are planned and established between the boot gate and the scenario template; after the boot gate's settle, a scenario's first CSMS dispatch is held until every CALL the station sent at boot has been answered (./boot-quiet).
 *
 * main.ts -- TypeScript OCPP conformance runner CLI.
 *
 * Usage: ocpp-tck run [--version 1.6|2.0.1] [--tag <name>] [--parallel]
 *        ocpp-tck run <template-id> [--version 1.6|2.0.1] [--tag <name>] [--cp CP1] [--timeout N] [--connector N]
 *        ocpp-tck run --group core|authlist-reservation|remotetrigger-smartcharging|firmware|authorize|all [--version 1.6|2.0.1] [--tag <name>] [--parallel]
 *        ocpp-tck run-all [--group <name>] [--version 1.6|2.0.1] [--tag <name>] [--parallel] [--shard k/n]
 *
 * Brings its own simulator container up (sim.ts), drives it over the JSON
 * Lines stdin protocol, captures its full stdout, parses OCPP-J frames
 * (ocpp.ts) and runs the named spec's drive()/assert() against a live CSMS
 * through the loaded CSMS driver.
 *
 * Two verdicts beyond the upstream PASS/FAIL/ERROR trio:
 *   - NOT APPLICABLE -- the scope table (scope.ts) marks the scenario
 *     NOT_APPLICABLE for this CSMS, or the driver threw
 *     UnsupportedOperationError out of drive(). No container is started in
 *     the first case. Exit code 0.
 *   - PARTIAL -- zero FAILs but at least one check degraded to SKIPPED,
 *     either because this driver could not evaluate it (UNVERIFIABLE) or
 *     because the scenario never makes the request the OCA case obliges the
 *     CSMS to answer (UNEXERCISED). Both are orange: neither is a defect of
 *     the CSMS under test, and neither fails the sweep. Which of the two it
 *     was is in the check's detail, printed under the SKIPPED line.
 *     Exit code 0: a check that could not be evaluated is not a defect.
 *
 * The verdict is what the CSMS did; the EXIT CODE is what that means for this
 * driver, and the two stopped being the same thing when expected.ts arrived.
 * A FAIL the driver declared expected exits 0 -- it is a finding already
 * written down, not news -- and a PASS it declared expected exits 1, because
 * a list that cannot shrink is a mute. An ERROR is never excused: a
 * declaration covers what a CSMS ANSWERS, and an ERROR is the scenario never
 * getting an answer. So:
 *
 *   exit non-zero  <=  an undeclared FAIL/ERROR, or a declared scenario that
 *                      passed, or a declared scenario that errored.
 *
 * The rule itself lives in ./standing, where it is a pure function and a guard
 * can assert the whole table without a container. A driver that declares
 * nothing keeps the original rule exactly.
 */
import { AssertRecorder } from "./assert";
import { type Verdict } from "./standing";
import { startSim } from "./sim";
import type { CsmsEnv } from "./driver";
import type { ScenarioSpec } from "./spec-types";
interface RunOptions {
    cpId: string;
    connector?: number;
    timeoutSecs?: number;
    /**
     * Distinguishes a re-run's wire log from the sweep's, as a filename suffix.
     *
     * Unset for the sweep itself, so `results/<template-id>.log` keeps meaning
     * what it has always meant: what happened in the run being reported.
     */
    attempt?: string;
    /**
     * Whether the CSMS accepted the BootNotification, written as soon as the
     * boot gate answers so a caller can read it even when the run THROWS --
     * which a run against a CSMS that stopped answering often does, and which a
     * field on the returned {@link ScenarioRun} would lose. Stays unset when the
     * run never reached the gate. The isolated retry is its reader.
     */
    witness?: BootWitness;
    /**
     * Starts the station under the scenario; the simulator container when unset.
     * Another one owes the runner the same `SimProcess`: verdicts are read off its
     * lines and its wire trace. `tools/ocpp-ts/` has two.
     */
    startStation?: typeof startSim;
}
interface BootWitness {
    bootGateOpened?: boolean;
}
/** 0 FAIL + >=1 SKIPPED is PARTIAL; anything with a FAIL is FAIL. */
export declare function verdictForRecorder(rec: AssertRecorder): Verdict;
/** Result of one scenario execution -- either it produced checks, or the
 *  driver declared the scenario undrivable partway through drive(). */
type ScenarioRun = {
    kind: "checked";
    rec: AssertRecorder;
} | {
    kind: "not-applicable";
    reason: string;
};
export declare function runScenario<D>(spec: ScenarioSpec<D>, options: RunOptions): Promise<ScenarioRun>;
/**
 * Charge points a sweep round-robins over, so adjacent scenarios don't
 * collide on the same station's transaction state. Upstream hardcoded the
 * CERTCP1..3 trio provisioned by its own SteVe bootstrap; here the list is
 * whatever the CSMS actually has registered, and the parallel lane count is
 * derived from it -- one station means one lane, i.e. sequential.
 */
export declare function resolveStations(env?: CsmsEnv): string[];
/**
 * The whole CLI, as a function of argv, RETURNING an exit code.
 *
 * The single `process.exit` for a completed run lives in bin/ocpp-tck.ts, not
 * here: this module is also imported as a library (`open-ocpp-tck/runner`),
 * and a library that can terminate its host process is not one.
 */
export declare function cli(argv: string[]): Promise<number>;
export {};
