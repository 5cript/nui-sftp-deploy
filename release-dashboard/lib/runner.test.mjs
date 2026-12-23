import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allStepIds } from "./pipeline.mjs";
import { Runner } from "./runner.mjs";
import { StateStore } from "./state.mjs";
import { runFailure, runProgress } from "./steps/ci.mjs";

const temporaryRoot = fileURLToPath(new URL("../../build/release-dashboard-test", import.meta.url));

/**
 * The real pipeline with steps that do nothing until finish(id) ends them, on a state directory of its own.
 */
class ScriptedRunner extends Runner {
    loadSteps() {
        this.pending ??= new Map();
        this.started ??= [];
        super.loadSteps();
        const action = ({ step, signal }) =>
            new Promise((resolve, reject) => {
                this.started.push(step.id);
                this.pending.set(step.id, { resolve, reject });
                signal.addEventListener("abort", () => reject(new Error("stopped")));
            });
        this.steps = this.steps.map((step) => ({ ...step, command: undefined, run: action, check: action }));
        this.stepById = new Map(this.steps.map((step) => [step.id, step]));
    }

    async finish(id, error = null) {
        const { finished } = this.running.get(id);
        const { resolve, reject } = this.pending.get(id);
        error ? reject(new Error(error)) : resolve({});
        await finished;
    }

    /**
     * Ends every running step until nothing starts any more.
     */
    async finishAll() {
        while (this.running.size > 0) {
            await this.finish([...this.running.keys()][0]);
        }
    }
}

const withRunner = async (callback, defaultSource = "ci") => {
    mkdirSync(temporaryRoot, { recursive: true });
    const directory = mkdtempSync(join(temporaryRoot, "run-"));
    const config = {
        defaultSource,
        deployRoot: directory,
        logDirectory: join(directory, "logs"),
        screenshotDirectory: join(directory, "screenshots"),
        statePath: join(directory, "state.json"),
        settingsPath: join(directory, "settings.json"),
    };
    const makeRunner = () => new ScriptedRunner(config, new StateStore(config, allStepIds()));
    try {
        await callback(makeRunner(), makeRunner);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
};

const pass = (runner, ...ids) => ids.forEach((id) => runner.store.updateStep(id, { status: "passed" }));
const prepared = ["preflight", "assets", "main-pull", "branch", "prepare", "diff-sanity", "review", "push-branch"];
const heavyBuilds = ["arch-build", "flatpak-build", "appimage-build", "win-build"];

test("a target without a CI package builds locally and tests that by itself", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared, "mac-wake");
        runner.start("mac-build");
        await runner.finish("mac-build", "no runner");
        assert.equal(runner.status("mac-build"), "failed");
        runner.started.length = 0;

        await runner.setSource("mac", "local");
        await runner.finishAll();

        assert.deepEqual(runner.started.toSorted(), ["mac-build", "mac-residue", "mac-sleep", "mac-smoke", "mac-wake", "tag-checkout"]);
        assert.ok(runner.started.indexOf("mac-build") > runner.started.indexOf("tag-checkout"));
        assert.equal(runner.started.at(-1), "mac-sleep");
        assert.equal(runner.status("mac-smoke"), "passed");
    }));

test("switching stops the wait for CI and leaves the other targets alone", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared);
        runner.runAll();
        await runner.finish("arch-build");
        await runner.finish("arch-smoke");
        const waitForCi = runner.running.get("flatpak-build");
        await runner.setSource("flatpak", "local");
        assert.ok(waitForCi.controller.signal.aborted);
        assert.equal(runner.status("flatpak-build"), "running");
        assert.equal(runner.stepById.get("flatpak-build").heavy, true);
        assert.equal(runner.status("arch-smoke"), "passed");
        assert.equal(runner.status("appimage-build"), "running");
        await runner.finishAll();
    }));

test("local builds of switched targets never overlap", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared);
        runner.runAll();
        await runner.finish("win-start");
        for (const target of ["windows", "appimage", "arch", "flatpak"]) {
            await runner.setSource(target, "local");
        }
        const built = new Set();
        while (runner.running.size > 0) {
            const heavy = [...runner.running.keys()].filter((id) => heavyBuilds.includes(id));
            assert.ok(heavy.length <= 1, `overlapping: ${heavy.join(", ")}`);
            heavy.forEach((id) => built.add(id));
            await runner.finish([...runner.running.keys()][0]);
        }
        assert.deepEqual([...built].toSorted(), heavyBuilds.toSorted());
        assert.ok(runner.testsDone());
    }));

test("going back to CI during the tag checkout works", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared);
        runner.start("mac-wake");
        await runner.setSource("mac", "local");
        assert.equal(runner.status("tag-checkout"), "running");
        await runner.setSource("mac", "ci");
        await runner.finishAll();
        assert.equal(runner.status("mac-smoke"), "passed");
        assert.ok(!runner.stepById.has("mac-residue"));
    }));

test("a target that has not begun only changes its source", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared);
        await runner.setSource("arch", "local");
        assert.equal(runner.running.size, 0);
        assert.equal(runner.status("arch-build"), "pending");
    }));

test("new results are needed before the merge after a switch", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared, "deploy-pr");
        runner.runAll();
        while (!runner.running.has("deploy-merge")) {
            await runner.finish([...runner.running.keys()][0]);
        }
        runner.pause();
        await runner.finish("deploy-merge", "open");
        await runner.setSource("windows", "local");
        assert.ok(!runner.testsDone());
        assert.ok(!runner.isRunnable(runner.stepById.get("deploy-merge")));
        await runner.finishAll();
        assert.ok(runner.testsDone());
    }));

test("the PR can be opened while the tests wait", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared);
        runner.runAll();
        assert.ok(runner.running.has("deploy-pr"));
        assert.ok(runner.running.has("arch-build"));
        await runner.finishAll();
    }));

test("the choice survives a restart", () =>
    withRunner(async (runner, makeRunner) => {
        await runner.setSource("mac", "local");
        const restarted = makeRunner();
        assert.ok(restarted.stepById.has("mac-residue"));
        assert.ok(!restarted.stepById.has("docker"));
    }));

test("--local-builds starts with local builds that do not need the push", () =>
    withRunner(async (runner) => {
        pass(runner, ...prepared.filter((id) => id !== "push-branch"));
        runner.runAll();
        assert.ok(runner.running.has("arch-build"));
        await runner.finish("push-branch", "not pushed");
        await runner.finishAll();
        assert.ok(runner.testsDone());
    }, "local"));

test("a job no runner picked up is told apart from a broken build", () => {
    const run = { conclusion: "failure" };
    const abandoned = { conclusion: "cancelled", runner_id: 0, steps: [], started_at: "2026-12-23T17:41:59Z", completed_at: "2026-12-23T17:57:00Z" };
    const broken = { conclusion: "failure", runner_id: 7, steps: [{ name: "Build", conclusion: "failure" }] };
    assert.deepEqual(runFailure(run, [abandoned], "macos.yml"), { summary: "GitHub had no macOS runner for 15 min, nothing was built", ciState: "no-runner" });
    assert.deepEqual(runFailure(run, [broken], "macos.yml"), { summary: 'the CI build ended with failure at "Build"', ciState: "failed" });
    assert.equal(runFailure(run, [], "macos.yml").ciState, "failed");
});

test("a long wait for a runner is pointed out", () => {
    const run = { status: "queued", run_started_at: "2026-12-23T17:41:58Z" };
    const after = (minutes) => Date.parse(run.run_started_at) + minutes * 60000;
    assert.equal(runProgress(run, "macos.yml", after(1)).ciState, null);
    assert.equal(runProgress(run, "macos.yml", after(9)).ciState, "queued");
    assert.equal(runProgress({ ...run, status: "in_progress" }, "macos.yml", after(9)).ciState, "building");
});
