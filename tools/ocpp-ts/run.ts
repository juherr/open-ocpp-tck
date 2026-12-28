// Copyright 2026 Julien Herr
// SPDX-License-Identifier: Apache-2.0
/**
 * run.ts -- runs one scenario with a station of this directory, through the
 * runner's own `runScenario`: `bun tools/ocpp-ts/run.ts <template-id> <cpId>`.
 * `lab16-refused-calls` and `lab201-refused-calls` are the negative ones.
 *
 * Exits 0 on PASS and PARTIAL, 1 on FAIL, 2 when nothing was judged: a scenario
 * no station here can act out, or one the driver cannot run.
 */
import { runScenario, verdictForRecorder } from "../../tck/main";
import * as specs from "../../tck/specs";
import type { ScenarioSpec } from "../../tck/spec-types";
import { startLabStation } from "./lab";
import { negativeSpec } from "./negative";
import { SDK_SCENARIOS, startSdkStation } from "./station";

const NOT_JUDGED = 2;

const negative = [negativeSpec("OCPP-1.6J"), negativeSpec("OCPP-2.0.1")];
const registered = Object.values(specs).flat() as ScenarioSpec<unknown>[];
const supported = registered.filter(({ templateId }) => SDK_SCENARIOS.includes(templateId));

/** The exit code of one run. `run` is the runner, which a guard replaces. */
export async function main(argv: readonly string[], run = runScenario): Promise<number> {
  const [id = "", cpId = "CERTCP1"] = argv;
  const lab = negative.find((spec) => spec.templateId === id);
  const spec = lab ?? supported.find((one) => one.templateId === id);
  if (spec === undefined) {
    const known = [...supported, ...negative].map(({ templateId }) => `  ${templateId}`);
    console.error(`no ocpp-ts station acts out "${id}"; the scenarios are:\n${known.join("\n")}`);
    return NOT_JUDGED;
  }
  const result = await run(spec as ScenarioSpec<unknown>, {
    cpId,
    // Its own artifacts, so that a sweep's log and trace of the scenario stay.
    attempt: ".ocpp-ts",
    startStation: lab ? startLabStation : startSdkStation,
  });
  if (result.kind === "not-applicable") {
    console.log(`VERDICT ${id} NOT_APPLICABLE: ${result.reason}`);
    return NOT_JUDGED;
  }
  const verdict = verdictForRecorder(result.rec);
  console.log(`VERDICT ${id} ${verdict}`);
  return verdict === "FAIL" ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
