import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPipeline, targets, targetStepIds } from "./pipeline.mjs";
import { runCommand, startProcess, shellQuote } from "./process.mjs";

const satisfiedStatuses = new Set(["passed", "warning", "skipped"]);
const finishedStatuses = new Set(["passed", "warning", "skipped", "failed"]);
const completedStatuses = new Set(["passed", "warning"]);
// Steps of these phases wait until every test ran (any result) or was skipped.
const lockedPhases = new Set(["Publish", "After merge"]);

/**
 * Thrown by ctx.require: ends the step as failed with a readable reason instead of a stack trace.
 */
class StepFailure extends Error {
    constructor(message, ciState = null) {
        super(message);
        this.ciState = ciState;
    }
}

/**
 * Executes steps, alone or as "run all", which keeps advancing whenever a step finishes or a human gate passes.
 * Steps on the same lane never overlap, heavy steps (local builds, the VM build) never overlap each other. A test
 * target (group) started on its own runs in parallel: its steps advance by themselves and ignore the heavy lock and
 * the ordering behind other targets, but still follow each other and still need their dependencies. A target whose
 * package source was switched also advances by itself, but its heavy build waits for the others.
 */
class Runner {
    constructor(config, store) {
        this.config = config;
        this.store = store;
        this.running = new Map();
        this.autoAdvance = false;
        this.parallelGroups = new Set();
        this.followUpGroups = new Set();
        this.switchingGroups = new Set();
        this.pollTimers = new Map();
        this.groups = Object.keys(targets);
        this.loadSteps();
    }

    loadSteps() {
        this.steps = buildPipeline((target) => this.store.sourceOf(target));
        this.stepById = new Map(this.steps.map((step) => [step.id, step]));
    }

    /**
     * The test target a step belongs to (its lane, flatpak lint counts to the flatpak target), null outside the tests.
     */
    groupOf(step) {
        return step.phase === "Test" ? step.lane.replace(/-lint$/, "") : null;
    }

    isParallel(step) {
        const group = this.groupOf(step);
        return group !== null && this.parallelGroups.has(group);
    }

    /**
     * Whether the step's target runs by itself, without "run all".
     */
    advancesAlone(step) {
        const group = this.groupOf(step);
        return group !== null && (this.parallelGroups.has(group) || this.followUpGroups.has(group));
    }

    /**
     * An on-demand step (the tag checkout) runs as soon as a target that advances by itself needs it.
     */
    isDemanded(step) {
        return step.onDemand === true && this.steps.some((other) => this.advancesAlone(other) && this.status(other.id) === "pending" && other.needs?.includes(step.id));
    }

    status(id) {
        return this.store.step(id).status;
    }

    isVisible(step) {
        return step.visible ? step.visible(this.store.state.data) : true;
    }

    /**
     * Dependencies met and nothing left to wait for; a target that advances by itself only waits for its own steps.
     */
    isReady(step) {
        const alone = this.advancesAlone(step);
        const waitsFor = (step.after ?? []).filter((id) => !alone || this.groupOf(this.stepById.get(id)) === this.groupOf(step));
        return this.needsMet(step) && waitsFor.every((id) => this.isSettled(id));
    }

    /**
     * Every need passed with its own needs met, so a step run out of order by hand does not unlock its dependents.
     * Skipped steps count as met without looking further, that is what skipping is for.
     */
    needsMet(step, seen = new Set()) {
        return (step.needs ?? []).every((id) => {
            const need = this.stepById.get(id);
            const status = this.status(id);
            if (!this.isVisible(need) || status === "skipped") {
                return true;
            }
            if (!satisfiedStatuses.has(status)) {
                return false;
            }
            if (seen.has(id)) {
                return true;
            }
            seen.add(id);
            return this.needsMet(need, seen);
        });
    }

    /**
     * Finished, or pending behind a failed step, so "after" ordering never waits forever on a broken chain.
     */
    isSettled(id, seen = new Set()) {
        const status = this.status(id);
        if (finishedStatuses.has(status)) {
            return true;
        }
        if (status !== "pending" || seen.has(id)) {
            return false;
        }
        seen.add(id);
        const step = this.stepById.get(id);
        return !this.isVisible(step) || (step.needs ?? []).some((need) => this.status(need) === "failed" || (this.status(need) === "pending" && this.isSettled(need, seen)));
    }

    runningSteps() {
        return [...this.running.values()].map(({ step }) => step);
    }

    /**
     * The running heavy step this one has to wait for.
     */
    heavyBlocker(step) {
        if (!step.heavy || this.isParallel(step)) {
            return null;
        }
        return this.runningSteps().find((other) => other.heavy && other.id !== step.id && !this.isParallel(other)) ?? null;
    }

    isBlockedByResources(step) {
        return this.switchingGroups.has(this.groupOf(step)) || this.runningSteps().some((other) => other.lane === step.lane) || this.heavyBlocker(step) !== null;
    }

    /**
     * Pending steps that start once another heavy build is done, with that build's title.
     */
    queuedBehind() {
        const queued = this.steps.filter((step) => this.status(step.id) === "pending" && (this.autoAdvance || this.advancesAlone(step)) && this.heavyBlocker(step) && this.isReady(step));
        return Object.fromEntries(queued.map((step) => [step.id, this.heavyBlocker(step).title]));
    }

    /**
     * Whether a step's own button may start it now: dependencies met and nothing it has to wait for running.
     */
    isRunnable(step) {
        return (
            this.isVisible(step) &&
            !this.running.has(step.id) &&
            this.needsMet(step) &&
            !this.isBlockedByResources(step) &&
            !this.isLocked(step)
        );
    }

    /**
     * Every visible test step ran (passed, warning or failed) or was skipped.
     */
    testsDone() {
        return this.steps.every((step) => step.phase !== "Test" || !this.isVisible(step) || finishedStatuses.has(this.status(step.id)));
    }

    isLocked(step) {
        return lockedPhases.has(step.phase) && !this.testsDone();
    }

    /**
     * What "reset all" keeps: completed irreversible steps (pushed, PR opened, merged) with everything they were based
     * on, their dependencies and, once anything left the machine, the prepare and test phases.
     */
    resetAllKeeps() {
        const keep = new Set();
        const addWithNeeds = (id) => {
            if (keep.has(id)) {
                return;
            }
            keep.add(id);
            for (const need of this.stepById.get(id).needs ?? []) {
                addWithNeeds(need);
            }
        };
        const completed = this.steps.filter((step) => step.irreversible && completedStatuses.has(this.status(step.id)));
        completed.forEach((step) => addWithNeeds(step.id));
        if (completed.length > 0) {
            this.steps.filter((step) => step.phase === "Prepare" || step.phase === "Test").forEach((step) => keep.add(step.id));
        }
        return keep;
    }

    resetAll() {
        if (this.running.size > 0) {
            return { error: "stop the running steps first" };
        }
        this.autoAdvance = false;
        this.parallelGroups.clear();
        this.followUpGroups.clear();
        const keep = this.resetAllKeeps();
        for (const step of this.steps) {
            if (!keep.has(step.id) && this.status(step.id) !== "pending") {
                this.store.resetStep(step.id);
                this.store.log(step.id, "---- reset all ----");
            }
        }
        this.store.broadcast({ type: "auto", autoAdvance: false });
        this.broadcastRunnable();
        return { ok: true, kept: [...keep] };
    }

    groupSteps(group) {
        return this.steps.filter((step) => this.groupOf(step) === group && this.isVisible(step));
    }

    groupInfo() {
        return this.groups.map((group) => {
            const steps = this.groupSteps(group);
            const running = steps.some((step) => this.running.has(step.id));
            return {
                id: group,
                parallel: this.parallelGroups.has(group),
                source: this.store.sourceOf(group),
                place: targets[group].place,
                localTime: targets[group].localTime,
                running,
                startable:
                    !this.parallelGroups.has(group) &&
                    !running &&
                    steps.some((step) => this.status(step.id) === "pending" && this.needsMet(step)),
                resettable: !running && steps.some((step) => this.status(step.id) !== "pending"),
            };
        });
    }

    broadcastRunnable() {
        const runnable = Object.fromEntries(this.steps.map((step) => [step.id, this.isRunnable(step)]));
        this.store.broadcast({
            type: "runnable",
            runnable,
            groups: this.groupInfo(),
            running: [...this.running.keys()],
            testsDone: this.testsDone(),
            resetAllKeeps: [...this.resetAllKeeps()],
            watch: this.watchState(),
            queuedBehind: this.queuedBehind(),
        });
    }

    snapshot() {
        const data = this.store.state.data;
        return {
            version: this.config.version,
            deployRoot: this.config.deployRoot,
            autoAdvance: this.autoAdvance,
            running: [...this.running.keys()],
            groups: this.groupInfo(),
            testsDone: this.testsDone(),
            resetAllKeeps: [...this.resetAllKeeps()],
            watch: this.watchState(),
            queuedBehind: this.queuedBehind(),
            settings: this.store.state.settings,
            data,
            steps: this.steps.map((step) => ({
                id: step.id,
                phase: step.phase,
                lane: step.lane,
                title: step.title,
                description: step.description ?? "",
                kind: step.kind,
                heavy: Boolean(step.heavy),
                needs: step.needs ?? [],
                visible: this.isVisible(step),
                command: step.command ? step.command(this.makeContext(step, null)) : null,
                actionLabel: step.actionLabel ?? null,
                group: this.groupOf(step),
                buildSource: this.isBuildStep(step) ? this.store.sourceOf(this.groupOf(step)) : null,
                runnable: this.isRunnable(step),
                state: this.store.step(step.id),
            })),
        };
    }

    isBuildStep(step) {
        return targets[this.groupOf(step)]?.buildId === step.id;
    }

    makeContext(step, controller) {
        const config = this.config;
        const store = this.store;
        const id = step.id;
        const log = (line) => store.log(id, line);
        const context = {
            config,
            step,
            source: this.groupOf(step) ? store.sourceOf(this.groupOf(step)) : null,
            signal: controller?.signal,
            get settings() {
                return store.state.settings;
            },
            get data() {
                return store.state.data;
            },
            setData: (changes) => store.setData(changes),
            log,
            run: (command, args = [], options = {}) =>
                runCommand(command, args, { cwd: config.deployRoot, ...options, onLine: options.quiet ? undefined : log, signal: controller?.signal }),
            bash: (script, options = {}) =>
                runCommand("bash", ["-c", script], { cwd: config.deployRoot, ...options, onLine: options.quiet ? undefined : log, signal: controller?.signal }),
            capture: async (command, args = [], options = {}) =>
                (await runCommand(command, args, { cwd: config.deployRoot, quiet: true, ...options, signal: controller?.signal })).output.trim(),
            start: (command, args, options = {}) => startProcess(command, args, { cwd: config.deployRoot, ...options, onLine: (line) => log(`[app] ${line}`) }),
            check: (name, ok, detail = "", { warn = false } = {}) => {
                const status = ok ? "passed" : warn ? "warning" : "failed";
                store.addCheck(id, { name, status, detail: String(detail ?? "") });
                log(`${ok ? "OK  " : warn ? "WARN" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
                return ok;
            },
            /**
             * Ends the step as failed unless ok. failure replaces the summary and tells how the CI run ended.
             */
            require: (name, ok, detail = "", failure = {}) => {
                context.check(name, ok, detail);
                if (!ok) {
                    throw new StepFailure(failure.summary ?? `${name}${detail ? `: ${detail}` : ""}`, failure.ciState);
                }
            },
            /**
             * What the CI run is doing while the step waits for it, shown as the step's summary.
             */
            progress: (summary, ciState = null) => {
                const state = store.step(id);
                if (state.summary !== summary || state.ciState !== ciState) {
                    store.updateStep(id, { summary, ciState });
                }
            },
            screenshot: (name, buffer) => {
                const file = `${id}-${name}.png`;
                writeFileSync(join(config.screenshotDirectory, file), buffer);
                const screenshots = store.step(id).screenshots.filter((entry) => entry.file !== file);
                screenshots.push({ name, file, takenAt: new Date().toISOString() });
                store.updateStep(id, { screenshots });
            },
            otherStep: (otherId) => store.step(otherId),
            quote: shellQuote,
        };
        return context;
    }

    /**
     * mode "run" runs an auto step or a manual/gate step's check, "approve" runs a review step's approve.
     */
    async execute(id, mode = "run") {
        const step = this.stepById.get(id);
        if (!step || this.running.has(id)) {
            return;
        }
        const controller = new AbortController();
        const finished = Promise.withResolvers();
        this.running.set(id, { step, controller, finished: finished.promise });
        const previous = this.store.step(id);
        const runs = previous.runs + 1;
        this.store.updateStep(id, {
            status: "running",
            startedAt: new Date().toISOString(),
            endedAt: null,
            summary: "",
            ciState: null,
            checks: mode === "approve" ? previous.checks : [],
            runs,
        });
        this.store.log(id, `---- ${mode === "approve" ? "approve" : step.kind === "auto" ? "run" : "check"} #${runs} ----`);
        const context = this.makeContext(step, controller);
        let status;
        let summary = "";
        let ciState = null;
        try {
            const action = mode === "approve" ? step.approve : step.kind === "auto" || step.kind === "review" ? step.run : step.check;
            const result = (await action(context)) ?? {};
            summary = result.summary ?? "";
            const checks = this.store.step(id).checks;
            if (result.waiting) {
                status = "waiting";
            } else if (checks.some((check) => check.status === "failed") || result.passed === false) {
                status = step.kind === "auto" ? "failed" : "waiting";
            } else if (checks.some((check) => check.status === "warning") || result.warning) {
                status = "warning";
            } else {
                status = "passed";
            }
        } catch (error) {
            const stopped = controller.signal.aborted;
            ciState = stopped ? null : (error.ciState ?? null);
            status = step.kind === "auto" || stopped ? "failed" : "waiting";
            summary = stopped ? "stopped" : error instanceof StepFailure ? error.message : error.message.split("\n")[0];
            if (/gpg failed to sign|signing failed/.test(error.output ?? "")) {
                summary = "signing failed (pinentry timed out?), run it again while you are at the machine";
            }
            if (!(error instanceof StepFailure)) {
                this.store.log(id, `ERROR ${error.stack ?? error.message}`);
                if (error.output && !error.output.trim().endsWith(error.message)) {
                    this.store.log(id, error.output.trim().split("\n").slice(-15).join("\n"));
                }
            }
        }
        this.running.delete(id);
        this.store.updateStep(id, { status, summary, ciState, endedAt: new Date().toISOString() });
        this.store.log(id, `---- ${status}${summary ? `: ${summary}` : ""} ----`);
        finished.resolve();
        this.tick();
    }

    start(id, mode = "run") {
        const step = this.stepById.get(id);
        if (!step || this.running.has(id)) {
            return { error: "unknown or already running" };
        }
        if (mode === "approve" ? this.status(id) !== "waiting" : !this.isRunnable(step)) {
            return { error: "this step cannot run now (dependencies not met, or it waits for a running step)" };
        }
        this.execute(id, mode);
        this.broadcastRunnable();
        return { ok: true };
    }

    /**
     * Runs a test target next to everything else, its steps one after another.
     */
    startGroup(group) {
        const info = this.groupInfo().find((entry) => entry.id === group);
        if (!info?.startable) {
            return { error: `${group} cannot start now` };
        }
        this.parallelGroups.add(group);
        this.tick();
        return { ok: true };
    }

    resetGroup(group) {
        const info = this.groupInfo().find((entry) => entry.id === group);
        if (!info?.resettable) {
            return { error: `${group} has a running step or nothing to reset` };
        }
        this.parallelGroups.delete(group);
        this.followUpGroups.delete(group);
        this.resetTarget(group, "reset with its target");
        this.tick();
        return { ok: true };
    }

    /**
     * Puts the steps of both package sources back to pending, so nothing of the other one is left over.
     */
    resetTarget(group, reason) {
        for (const id of targetStepIds(group)) {
            if (this.status(id) !== "pending") {
                this.store.resetStep(id);
                this.store.log(id, `---- ${reason} ----`);
            }
        }
    }

    /**
     * Tests a target with the package from CI or from a local build. Its running step is stopped, its results are reset
     * and, when the target had begun, it starts over by itself.
     */
    async setSource(group, source) {
        if (!this.groups.includes(group)) {
            return { error: `no test target ${group}` };
        }
        if (this.switchingGroups.has(group)) {
            return { error: `${group} is being switched already` };
        }
        if (this.store.sourceOf(group) === source) {
            return { ok: true };
        }
        const begun = this.groupSteps(group).some((step) => this.status(step.id) !== "pending");
        this.switchingGroups.add(group);
        try {
            const running = this.groupSteps(group).filter((step) => this.running.has(step.id)).map((step) => this.running.get(step.id));
            running.forEach(({ controller }) => controller.abort());
            await Promise.all(running.map(({ finished }) => finished));
            this.parallelGroups.delete(group);
            this.followUpGroups.delete(group);
            this.store.setSource(group, source);
            this.loadSteps();
            this.resetTarget(group, `reset, package from ${source === "ci" ? "CI" : "a local build"} now`);
            if (begun) {
                this.followUpGroups.add(group);
            }
        } finally {
            this.switchingGroups.delete(group);
        }
        this.store.broadcast({ type: "pipeline" });
        this.tick();
        return { ok: true };
    }

    stop(id) {
        this.running.get(id)?.controller.abort();
    }

    stopGroup(group) {
        this.parallelGroups.delete(group);
        this.followUpGroups.delete(group);
        for (const step of this.groupSteps(group)) {
            this.stop(step.id);
        }
        this.broadcastRunnable();
    }

    stopAll() {
        this.autoAdvance = false;
        this.parallelGroups.clear();
        this.followUpGroups.clear();
        for (const { controller } of this.running.values()) {
            controller.abort();
        }
        this.store.broadcast({ type: "auto", autoAdvance: false });
        this.broadcastRunnable();
    }

    pause() {
        this.autoAdvance = false;
        this.store.broadcast({ type: "auto", autoAdvance: false });
    }

    skip(id) {
        if (!this.running.has(id)) {
            this.store.updateStep(id, { status: "skipped", summary: "skipped by hand", endedAt: new Date().toISOString() });
            this.tick();
        }
    }

    reset(id) {
        if (!this.running.has(id)) {
            this.store.resetStep(id);
            this.store.log(id, "---- reset ----");
            this.broadcastRunnable();
        }
    }

    runAll() {
        this.autoAdvance = true;
        this.store.broadcast({ type: "auto", autoAdvance: true });
        this.tick();
    }

    tick() {
        for (const step of this.steps) {
            if (!this.isVisible(step) || this.status(step.id) !== "pending" || this.running.has(step.id)) {
                continue;
            }
            if (!this.autoAdvance && !this.advancesAlone(step) && !this.isDemanded(step)) {
                continue;
            }
            if (this.isReady(step) && !this.isBlockedByResources(step) && !this.isLocked(step)) {
                this.execute(step.id);
            }
        }
        for (const group of [...this.parallelGroups, ...this.followUpGroups]) {
            if (this.groupSteps(group).every((step) => this.isSettled(step.id))) {
                this.parallelGroups.delete(group);
                this.followUpGroups.delete(group);
            }
        }
        this.schedulePolls();
        this.broadcastRunnable();
    }

    /**
     * A waiting gate with pollIntervalMs whose watch is on (default; switched off per release in data.unwatched).
     */
    isWatching(step) {
        return Boolean(step.pollIntervalMs) && this.status(step.id) === "waiting" && this.store.state.data.unwatched?.[step.id] !== true;
    }

    setWatch(id, on) {
        const step = this.stepById.get(id);
        if (!step?.pollIntervalMs) {
            return { error: "this step has no watch" };
        }
        this.store.setData({ unwatched: { ...this.store.state.data.unwatched, [id]: !on } });
        if (!on) {
            clearTimeout(this.pollTimers.get(id));
            this.pollTimers.delete(id);
        }
        this.schedulePolls();
        this.broadcastRunnable();
        return { ok: true };
    }

    watchState() {
        return Object.fromEntries(
            this.steps.filter((step) => step.pollIntervalMs).map((step) => [step.id, { on: this.store.state.data.unwatched?.[step.id] !== true, active: this.isWatching(step), intervalMs: step.pollIntervalMs }]),
        );
    }

    /**
     * Gates with pollIntervalMs (the PR merge) check themselves again while they wait, so auto-merge is noticed.
     */
    schedulePolls() {
        for (const step of this.steps) {
            if (!this.isWatching(step) || this.pollTimers.has(step.id)) {
                continue;
            }
            const timer = setTimeout(() => {
                this.pollTimers.delete(step.id);
                if (this.isWatching(step) && this.isRunnable(step)) {
                    this.execute(step.id);
                } else {
                    this.schedulePolls();
                }
            }, step.pollIntervalMs);
            timer.unref();
            this.pollTimers.set(step.id, timer);
        }
    }
}

export { Runner, StepFailure };
