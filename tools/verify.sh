#!/usr/bin/env bash
# Everything CI checks before it starts a container, in one command.
#
# WHY THIS EXISTS. The gate was nine steps in .github/workflows/ci.yml and
# nothing reproduced it locally: `bun test` covers three of them, so anyone
# wanting the real answer chained the rest by hand. That is how a `| tail -1`
# ends up in the chain and reports a FAILING guard as passing -- `tail` exits
# 0, and the `&&` after it happily continues. It happened here, and the guard
# stayed red for two rounds.
#
# So: pipefail, an explicit status per step, and one exit code.
#
# EVERY STEP RUNS even after one fails. CI stops at the first, which is right
# for a signal; locally the useful thing is the whole list, because a rename
# usually breaks the typecheck AND the declarations AND a guard, and fixing
# them one round trip at a time is the slow way.
#
# Offline and deterministic, like `bun test`: no CSMS, no docker, no network.
# The live counterparts are `ocpp-tck driver selftest` (seconds, needs a CSMS)
# and `bun run e2e` (a sweep, needs docker).
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

failed=""
run() {
  label=$1
  shift
  printf '\n=== %s\n' "$label"
  if "$@"; then
    printf '    ok\n'
  else
    printf '    FAILED\n'
    failed="$failed$label"$'\n'
  fi
}

run "typecheck" bun run typecheck
# Regenerates into a temp dir and diffs against types/, so it must run after
# nothing in particular -- but before the guards, since a stale declaration is
# the cheapest failure to read.
run "declarations are current" bash tests/types-current.sh
run "driver scope: steve" bun run check:driver:steve
run "driver scope: citrineos" bun run check:driver:citrineos
# The second table the same driver declares. `scope` is a function of the
# environment, so checking only the default line would leave half of what this
# driver claims unverified -- and the v1 table is the derived one.
run "driver scope: citrineos (v1)" bun run check:driver:citrineos-v1
# And the v1 line's OTHER half, which check-driver never opens: the compose
# override that selects the v1.9.1 image has to carry the configuration that
# image reads, since the base file stopped carrying it at v2.0.0-beta4.
run "the v1 compose override configures v1.9.1" bash tests/citrineos-v1-override.sh
run "driver scope: codetics-ev-server-lite" bun run check:driver:codetics-ev-server-lite
run "driver scope: evtivity" bun run check:driver:evtivity
run "driver scope follows the env" bun tests/driver-env-scope.ts
run "scenario protocol selection and simulator compatibility" bun tests/scenario-version.ts
run "scenario tags are declared, closed and selected on" bun tests/scenario-tags.ts
# Gherkin is executable scenario source, and its specs, assertion vocabulary,
# canonical plans and registry identity all need an in-process check.
run "Gherkin scenarios compile and preserve assertion behavior" bun tests/gherkin-pilots.ts
# And beside it, because it is the other half of the same reading: that guard
# holds a declaration to the env it was resolved with, this one holds it to the
# parts create() returns for that env. check-driver cannot -- it never calls
# create(), and its one rule about the 2.0.1 vocabulary compares the
# declaration to the core's own list, which grows in the same commit.
run "a declared capability is an implemented one" bun tests/capability-parity.ts
# The exit-code rule, whole. Pure and offline because tck/standing.ts is a
# module of its own -- reaching these rows through a sweep would take a
# container per row, and engineering a CSMS that fails a chosen scenario a
# chosen way for the rows that matter.
run "exit-code rule holds" bun tests/expected-failure-standing.ts
run "a CALLERROR fails, a truncated log does not" bun tests/assert-answered.ts
# In-process for the third time, and the most literal case of it: both bundled
# drivers spell an unfiltered GetConfiguration `{"key":[]}`, so the encoding
# TC_019_1 used to reject -- an omitted member -- cannot be produced by any run
# this repository can perform, only by handing the helper the frames.
run "an unfiltered GetConfiguration is a shape, not a spelling" bun tests/get-configuration-filter.ts
# The same way in, for the hand-rolled checks of cert16-tc053, -tc054 and
# spec48: every red row needs a CSMS or a station answering a chosen wrong way.
run "the 1.6 gap checks go red for their reasons" bun tests/cert16-gap-checks.ts
# And in-process because the foreign-sweep refusal reads `docker ps`, so
# checking it from a shell would mean starting a container per row on the very
# daemon it protects.
run "the foreign-sweep refusal sees every namespace" bun tests/foreign-sweep-scope.ts
# The other preflight rule, and in-process for a longer version of the same
# reason: every row needs a CSMS engineered a chosen way -- one that accepts a
# connection and never answers, one whose driver declines a core method, one
# whose probe hangs for good. The seam is the probe and the clock.
run "the readiness gate waits on one thing only" bun tests/csms-readiness-gate.ts
# And in-process because buildDockerArgs is pure and its one caller spawns
# docker in the next statement, so the argv a scenario would run is not
# printable from a shell -- nor is a resolution from an environment that is not
# this process's.
run "the simulator argv says what the run was asked to do" bun tests/sim-docker-argv.ts
# In-process for the same reason the three above are: every refusal
# tck/trace.ts makes needs a trace no run here produces -- 94 archived
# scenarios, 1576 records, not one missing a member -- so the only way into
# those branches is handing the mapper its records.
run "the wire trace reads as the frames the log would have given" bun tests/trace-frames.ts
# And in-process because what it checks is an interleaving between lanes that
# share one driver instance. From a shell that is a whole sweep, and there the
# property is a 45%-of-the-time event -- issue #77 took 91 archived artifacts
# and a preserved wire trace to see once.
run "the manager-UI client survives concurrent lanes" bun tests/steve-ui-session-race.ts
# And in-process because every branch it classifies needs a CSMS engineered to
# refuse a request a chosen way -- a 503, a body that stalls mid-stream, a 200
# that is not JSON. The pinned image produces none of them on demand.
run "a request that never reached the CSMS says so" bun tests/citrineos-transport-classification.ts
# And in-process for the same reason, one driver over: a poll that fails once,
# a signin that 503s, a command that sits QUEUED are answers the pinned server
# gives on nobody's demand, and a refused signin spends a budget only a restart
# gives back.
run "an accepted command is not reported undispatched" bun tests/codetics-ev-server-lite-dispatch.ts
# The fourth driver's commands are the library's, and its tests hold them;
# what stays here is its own REST client's login and the prepare hook's
# warning -- a token refused mid-sweep, a login lockout, a station still
# connected are answers the pinned server gives on nobody's demand.
run "a refused login is remembered, and for how long" bun tests/evtivity-adapter.ts
# And in-process for the reason its own header gives: what it holds is a
# SEQUENCE of writes, and a CSMS answers a right fixture and a wrong one with
# the same empty StatusNotificationResponse.
run "the 2.0.1 device-model fixture keeps its shape" bun tests/citrineos-device-model-fixture.ts
# In-process for the one input it is about: a 1.5 GB CSMS log from the run where
# the server collapsed, which no offline run can make and no live run can be
# asked for -- reproducing it means breaking the server.
run "the CSMS log reader knows nothing-matched from nothing-there" bun tests/citrineos-redelivery-loops.ts
# In-process because what it protects is an ABSENCE: sharding fails by dropping
# scenarios, and reaching that from the CLI would mean one container per
# scenario per shard count to observe something not happening.
run "the shards of a sweep partition it" bun tests/shard-selection.ts
# And in-process because its subject is a PLAN. Reaching the row that matters
# -- a five-state chain re-entered from its far end -- needs eleven states this
# build has no reach for, so no sweep could ever run it; and the rule it holds
# is one `&&` away from being a visited set, which is wrong only there.
run "a Reusable State plan follows the condition" bun tests/state-plan-201.ts
# In-process because its subject is a VALUE the CSMS parses before it
# dispatches. A malformed PEM is refused with an HTTP error and no frame, so the
# five InstallCertificate cases would report ERROR against the CSMS for a defect
# in this repository -- a live run costs a container and points at the wrong
# system when it arrives. The expiry row is the one that is about the future:
# nothing checks the date, so a regeneration at openssl's default of 30 days
# would pass every other check and every run for a month.
run "the committed certificate is one a CSMS can store" bun tests/certificate-material.ts
# In-process for tests/get-configuration-filter.ts's reason: every payload it
# hands the helpers is one no CSMS in this repository sends, so the branches
# where a wrong request reads as the right one are unreachable from any sweep.
# What it holds is the GREEN direction -- an absent member read as `null`, PEM
# armour read as a certificate, a member position read as structure.
run "a 2.0.1 request assertion refuses the shape it is not about" bun tests/request-shape-201.ts
# In-process because what it pins is a SEQUENCE of JSON commands against a rule
# inside the pinned simulator -- a connect-triggered template re-arms on every
# reconnect -- and the failure is a second run a sweep reports as a CSMS finding.
run "a scenario template runs exactly once across a reconnect" bun tests/template-once.ts
# In-process because reaching it means a CSMS that answers the boot and then
# stalls the StatusNotifications -- CI produces that on 60 % of beta4 shard runs
# and never when wanted -- so the gate takes the station's stdout as its seam.
run "the boot gate holds the first dispatch until the station's boot-time CALLs are answered" bun tests/boot-quiet.ts
# In-process because the rule lives in the pump startSim builds over its spawn
# result, and reaching it from the CLI means a docker daemon and an image chosen
# to fail -- so the pump takes its streams, and the guard closes them itself.
run "a simulator that exited rejects its pending waits" bun tests/sim-exit-rejects-waits.ts
# In-process because the cases are TCP segmentations a CSMS on loopback never
# produces on demand -- a status line split across segments, a close before
# one -- so the guard plays the CSMS on a socket and writes the bytes itself.
run "the live tools' handshake probe reads a status line however it is segmented" bun tests/ocpp-handshake.ts
# In-process because every row is a CSMS that answers an invalid CALL a chosen
# wrong way -- so the guard is that CSMS, on loopback.
run "a CSMS that mishandles an invalid CALL is told from one that refuses it" bun tests/ocpp-ts-refused-calls.ts
run "a station that loses its CSMS during a remote transaction ends the run" bun tests/ocpp-ts-remote-transaction.ts
run "core is CSMS-neutral" bash tests/generic-core.sh
run "CSMS library boundary and consumer example" bash tests/csms-driver-boundary.sh
# The one reading in this repository that lives in the workflow rather than in
# a file the gate can run -- so it is a file now, and this is what runs it.
run "a red row is red whatever its namespace" bash tests/summary-red-rows.sh
# The other reader of that table, and the one that mines the archived corpus:
# an isolated-retry cell has to land in the statistic it stands for.
run "the flake record reads every retry cell the runner writes" bash tests/flake-report-retry.sh
# A layering boundary the repository declares in prose: AGENTS.md and
# everything it governs must not depend on the harness file.
run "harness layering holds" bash tests/harness-layer.sh
# This file, the workflow and `bun run test` are three copies of the list
# above. They used to be kept in step by hand, and were not.
run "every shard of the suite runs somewhere" bash tests/shard-matrix.sh
run "gate parity holds" bash tests/gate-parity.sh
# And the other thing AGENTS.md asserts about this file: the numbers it writes
# out in prose. Three of them were wrong at once.
run "doc counts hold" bash tests/doc-counts.sh
# The other documentation claim with a checkable referent: the install command
# the docs give installs the driver contract they document. Needs tags, which
# is why CI checks out with fetch-tags.
run "documented install ref resolves" bash tests/documented-install-ref.sh
# Before vendor-integrity, which reads the manifest this one proves the re-pin
# script will not corrupt. Builds a throwaway git repository; touches nothing
# here.
run "repin refuses what it promises to" bash tests/repin-refusals.sh
# The other writing script, and the one every other guard is validated with:
# a non-zero exit is its good news, so a command that never ran reads as a
# guard going red unless something tells the two apart.
run "mutate concludes nothing when nothing ran" bash tests/mutate-refusals.sh
run "vendored files match VENDOR.md" bash tests/vendor-integrity.sh
run "scenario invariants" bash tests/spec-invariants.sh
# After spec-invariants: this reads the artifact that one regenerates, so a
# stale inventory should be reported as stale, not as a coverage hole.
run "every OCA obligation has a check" bash tests/oca-obligations.sh
# BEFORE the slice, because the slice is keyed on the declared version and the
# driver lists downstream are keyed on the `cert201-` prefix. This is what makes
# those two keys one set; a scenario that carries only one of them is invisible
# to whichever guard reads the other.
run "a 2.0.1 scenario is spelled both ways" bash tests/cert201-declares-its-version.sh
# And beside it, for the same reason and off the same artifact: the OCPP 2.0.1
# scenarios are the ones a written selection rule governs, and the rule and the
# scenarios are two files that can disagree.
run "the OCPP 2.0.1 slice is the selected one" bash tests/oca-201-slice.sh
# And after that one, because it reads the same slice: what the selected cases
# ask the driver contract for. A row the slice calls implemented, whose case
# needs an operation CsmsOperation201 has not, is a claim the two files alone
# cannot contradict.
run "the OCPP 2.0.1 operations are the measured ones" bash tests/oca-201-operations.sh
# Last of the 2.0.1 group, and the only one about a DRIVER: the scope-coverage
# check a driver runs reports a missing row and a stale row, never a row that is
# present and not demoted, so a hand-kept demotion list is checked by nothing.
run "the v1 demotions cover every 2.0.1 scenario" bash tests/cert201-scope-rows.sh

# Not fatal when absent: shellcheck is a linter, and refusing to verify a
# TypeScript repository because a shell linter is missing would push people to
# skip the whole command. CI has it and enforces it.
if command -v shellcheck >/dev/null 2>&1; then
  run "shellcheck" shellcheck tests/*.sh tools/*.sh
else
  printf '\n=== shellcheck\n    skipped (not installed; CI enforces it)\n'
fi

if [ -n "$failed" ]; then
  printf '\nFAILED:\n%s' "$failed" >&2
  exit 1
fi
printf '\nAll checks passed.\n'
