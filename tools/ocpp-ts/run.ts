// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * run.ts -- runs one scenario with a station of this directory, through the
 * runner's own `runScenario`: `bun tools/ocpp-ts/run.ts <template-id> <cpId>`.
 * `lab16-refused-calls` and `lab201-refused-calls` are the negative ones.
 */
import { runScenario, verdictForRecorder } from "../../tck/main";
import * as specs from "../../tck/specs";
import type { ScenarioSpec } from "../../tck/spec-types";
import { startLabStation } from "./lab";
import { negativeSpec } from "./negative";
import { startSdkStation } from "./station";

const [id = "", cpId = "CERTCP1"] = process.argv.slice(2);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const registered = Object.values(specs).flat() as ScenarioSpec<any>[];
const negative = [negativeSpec("OCPP-1.6J"), negativeSpec("OCPP-2.0.1")];
const lab = negative.find((spec) => spec.templateId === id);
const spec = lab ?? registered.find((one) => one.templateId === id);
if (spec === undefined) throw new Error(`no scenario ${id}`);

const run = await runScenario<unknown>(spec as ScenarioSpec<unknown>, {
  cpId,
  // Its own artifacts, so that a sweep's log and trace of the scenario stay.
  attempt: ".ocpp-ts",
  startStation: lab ? startLabStation : startSdkStation,
});
const verdict = run.kind === "checked" ? verdictForRecorder(run.rec) : "NOT_APPLICABLE";
console.log(`VERDICT ${id} ${verdict}`);
process.exit(verdict === "FAIL" ? 1 : 0);
