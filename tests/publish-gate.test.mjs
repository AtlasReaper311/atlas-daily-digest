import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The production job is allowed to start only for the explicit publish step.
// Expectations below are the current workflow, not a second copy of its if.

const DEV_PUSH_IS_ALLOWED = true;
const DISPATCH_OFF_MAIN_IS_ALLOWED = true;

const source = readFileSync(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
  "utf8",
);

const CONDITIONS = {
  "github.event_name == 'workflow_dispatch' || github.ref_name != 'main'": (event, ref) =>
    event === "workflow_dispatch" || ref !== "main",
  "github.event_name == 'workflow_dispatch'": (event) => event === "workflow_dispatch",
  "github.event_name == 'workflow_dispatch' && github.ref_name == 'main'": (event, ref) =>
    event === "workflow_dispatch" && ref === "main",
  "!cancelled() && (github.ref_name != 'main' || needs['checks-passed'].result == 'success') && (github.event_name == 'workflow_dispatch' || github.ref_name != 'main')":
    (event, ref) =>
      (ref !== "main" || event === "workflow_dispatch") &&
      (event === "workflow_dispatch" || ref !== "main"),
};

const GATE_CONDITIONS = {
  "github.event_name == 'workflow_dispatch' && github.ref_name == 'main'": (event, ref) =>
    event === "workflow_dispatch" && ref === "main",
  "github.event_name == 'workflow_dispatch' || github.ref_name != 'main'": (event, ref) =>
    event === "workflow_dispatch" || ref !== "main",
};

const PUBLISH_REF = "d1b1b308301c1413788a201bbcc128e117495f8d";
const OLD_PUBLISH_REF = "c129326d68fcec0481eb475c4b101d6a3ffe7eb7";

function jobSource(text, name) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    return "";
  }
  const jobs = text.slice(jobsAt);
  const header = `\n  ${name}:\n`;
  const start = jobs.indexOf(header);
  if (start < 0) {
    return "";
  }
  const rest = jobs.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

function conditionText(block) {
  const conditionMatch = block.match(/\n {4}if: \$\{\{([^}]+)\}\}/);
  if (!conditionMatch) {
    return "";
  }
  return conditionMatch[1].replace(/\s+/g, " ").trim().replaceAll('"', "'");
}

function starts(text, event, ref) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  const trigger = text.slice(0, jobsAt);
  if (!new RegExp("^ {2}" + event + ":", "m").test(trigger)) {
    return false;
  }
  if (event === "push") {
    const start = trigger.search(/^ {2}push:/m);
    const rest = trigger.slice(start);
    const boundary = rest.slice(1).search(/\n {2}[a-z]/);
    const block = boundary < 0 ? rest : rest.slice(0, boundary + 1);
    const bracket = block.match(/branches:\s*\[([^\]]+)\]/);
    if (!bracket) {
      throw new Error("push trigger has no branch list");
    }
    const names = bracket[1].split(",").map((name) => name.trim().replace(/['"]/g, ""));
    if (!names.includes(ref)) {
      return false;
    }
  }
  const deploy = jobSource(text, "deploy");
  const condition = conditionText(deploy || text.slice(jobsAt));
  if (!condition) {
    return true;
  }
  const rule = CONDITIONS[condition];
  if (!rule) {
    throw new Error(`unrecognised publish condition: ${condition}`);
  }
  return rule(event, ref);
}

function usesPublishGate(text) {
  return (
    text.includes("require_publish_checks.py") ||
    text.includes("/.github/workflows/deploy-worker.yml@") ||
    text.includes("/.github/workflows/validate-static.yml@")
  );
}

function explicitPublish(text) {
  if (text.includes(OLD_PUBLISH_REF)) {
    return "refuse";
  }
  if (!starts(text, "workflow_dispatch", "main") || starts(text, "push", "main")) {
    return "refuse";
  }
  const gate = jobSource(text, "checks-passed");
  const deploy = jobSource(text, "deploy");
  if (!gate || !deploy) {
    return "refuse";
  }
  const gateRule = GATE_CONDITIONS[conditionText(gate)];
  if (
    !gateRule ||
    !gateRule("workflow_dispatch", "main") ||
    gateRule("push", "main") ||
    gateRule("push", "dev")
  ) {
    return "refuse";
  }
  if (!gate.includes("timeout-minutes: 35")) {
    return "refuse";
  }
  if (!gate.includes(`ref: ${PUBLISH_REF}`)) {
    return "refuse";
  }
  if (!gate.includes('ATLAS_PUBLISH_WAIT_SECONDS: "1800"')) {
    return "refuse";
  }
  if (text.replace(gate, "").includes("ATLAS_PUBLISH_WAIT_SECONDS")) {
    return "refuse";
  }
  if (!gate.includes("require_publish_checks.py")) {
    return "refuse";
  }
  if (!gate.includes("steps.decide.outputs.decision != 'publish'")) {
    return "refuse";
  }
  if (!deploy.includes(`deploy-worker.yml@${PUBLISH_REF}`)) {
    return "refuse";
  }
  if (!deploy.includes("caller_event: ${{ github.event_name }}")) {
    return "refuse";
  }
  if (!conditionText(deploy).includes("needs['checks-passed'].result == 'success'")) {
    return "refuse";
  }
  return "allow";
}

test("a valid production publish is allowed", () => {
  assert.equal(starts(source, "workflow_dispatch", "main"), true);
  assert.equal(usesPublishGate(source), true);
});

test("a valid explicit publish is allowed", () => {
  assert.equal(explicitPublish(source), "allow");
});

test("an invalid explicit publish is refused", () => {
  const oldPin = source.replaceAll(PUBLISH_REF, OLD_PUBLISH_REF);
  const noWait = source.replace('ATLAS_PUBLISH_WAIT_SECONDS: "1800"\n', "");
  const shortTimeout = source.replace("timeout-minutes: 35", "timeout-minutes: 10");
  const noBlock = source.replace(
    "steps.decide.outputs.decision != 'publish'",
    "steps.decide.outputs.decision == 'refuse'",
  );
  const waitOnPush = source.replace(
    "if: ${{ github.event_name == 'workflow_dispatch' && github.ref_name == 'main' }}",
    "if: ${{ github.event_name == 'workflow_dispatch' || github.ref_name != 'main' }}",
  );
  assert.equal(explicitPublish(oldPin), "refuse");
  assert.equal(explicitPublish(noWait), "refuse");
  assert.equal(explicitPublish(shortTimeout), "refuse");
  assert.equal(explicitPublish(noBlock), "refuse");
  assert.equal(explicitPublish(waitOnPush), "refuse");
  assert.equal(starts(source, "push", "main"), false);
});

test("a push to main is refused", () => {
  assert.equal(starts(source, "push", "main"), false);
});

test("any other main event is refused", () => {
  for (const event of ["pull_request", "workflow_run", "schedule"]) {
    assert.equal(starts(source, event, "main"), false, event);
  }
});

test("a dev push still publishes dev", () => {
  assert.equal(starts(source, "push", "dev"), DEV_PUSH_IS_ALLOWED);
});

test("a dispatch off main still starts the deploy job", () => {
  assert.equal(starts(source, "workflow_dispatch", "dev"), DISPATCH_OFF_MAIN_IS_ALLOWED);
});

test("a push-to-main workflow is detected", () => {
  const invalid = [
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  deploy:",
    "    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@example",
    "",
  ].join("\n");
  assert.equal(starts(invalid, "push", "main"), true);
  assert.equal(starts(source, "push", "main"), false);
});
