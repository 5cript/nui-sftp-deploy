import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { sleep } from "../process.mjs";
import { appImagePath, archDirectory } from "./linux.mjs";
import { macApp, macCiDirectory, macOutput, macShell } from "./mac.mjs";
import { installerName, powerShell, powerShellOutput, windowsCiDirectory, windowsHelper, windowsHelperEnvironment } from "./windows.mjs";
import { releaseBranch, remoteRef } from "./publish.mjs";

const pollIntervalMs = 30 * 1000;
const waitLimitMs = 4 * 60 * 60 * 1000;
// A run that waits longer than this for a machine is worth pointing out.
const slowQueueMs = 5 * 60 * 1000;

const runnerSystems = { "archlinux.yml": "Linux", "flatpak.yml": "Linux", "appimage.yml": "Linux", "macos.yml": "macOS", "windows.yml": "Windows" };

/**
 * The release commit, which origin must have: CI builds what was pushed.
 */
const pushedCommit = async (context) => {
    const { config } = context;
    const local = await context.capture("git", ["rev-parse", releaseBranch(config)]);
    const remote = await remoteRef(context, `refs/heads/${releaseBranch(config)}`);
    context.require("origin has the local release commit", remote === local, remote ? `origin ${remote.slice(0, 10)}, local ${local.slice(0, 10)}` : "not pushed");
    return local;
};

/**
 * The newest push run of a workflow for the commit, null when GitHub has none (yet) or did not answer.
 */
const latestRun = async (context, workflow, commit) => {
    const { code, output } = await context.run(
        "gh",
        ["api", `repos/${context.config.deployRepository}/actions/workflows/${workflow}/runs?head_sha=${commit}&event=push&per_page=5`],
        { allowFailure: true, quiet: true, timeoutMs: 60000 },
    );
    if (code !== 0) {
        context.log(`gh api failed: ${output.trim().split("\n").at(-1)}`);
        return null;
    }
    return JSON.parse(output).workflow_runs[0] ?? null;
};

const minutesBetween = (from, to) => Math.max(0, Math.round((to - Date.parse(from)) / 60000));

/**
 * The jobs of the run's newest attempt, empty when GitHub did not answer.
 */
const runJobs = async (context, run) => {
    const { code, output } = await context.run("gh", ["api", `repos/${context.config.deployRepository}/actions/runs/${run.id}/jobs`], { allowFailure: true, quiet: true, timeoutMs: 60000 });
    return code === 0 ? JSON.parse(output).jobs : [];
};

/**
 * What a run that is not finished is doing: { summary, ciState }.
 */
const runProgress = (run, workflow, now = Date.now()) => {
    if (!run) {
        return { summary: "GitHub has not started the run yet", ciState: null };
    }
    const minutes = minutesBetween(run.run_started_at, now);
    if (run.status === "in_progress") {
        return { summary: `GitHub builds it, ${minutes} min so far`, ciState: "building" };
    }
    const slow = now - Date.parse(run.run_started_at) >= slowQueueMs;
    return { summary: `waiting for a ${runnerSystems[workflow]} runner, ${minutes} min so far`, ciState: slow ? "queued" : null };
};

/**
 * Why a finished run did not succeed: { summary, ciState }. GitHub cancels a job no runner picked up, such a job has
 * neither a runner nor steps.
 */
const runFailure = (run, jobs, workflow) => {
    const unsuccessful = jobs.filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped");
    const neverRan = unsuccessful.filter((job) => !job.runner_id && job.steps.length === 0);
    if (neverRan.length > 0 && neverRan.length === unsuccessful.length) {
        const waited = minutesBetween(neverRan[0].started_at, Date.parse(neverRan[0].completed_at));
        return { summary: `GitHub had no ${runnerSystems[workflow]} runner for ${waited} min, nothing was built`, ciState: "no-runner" };
    }
    const failedStep = unsuccessful.flatMap((job) => job.steps).find((step) => step.conclusion === "failure");
    const place = failedStep ? ` at "${failedStep.name}"` : "";
    return { summary: `the CI build ended with ${run.conclusion}${place}`, ciState: "failed" };
};

/**
 * Waits until the workflow's run for the pushed commit finished, requires it to have succeeded.
 */
const waitForRun = async (context, workflow) => {
    const commit = await pushedCommit(context);
    const deadline = Date.now() + waitLimitMs;
    let reported = "";
    let run = await latestRun(context, workflow, commit);
    while (run?.status !== "completed" && Date.now() < deadline) {
        const state = run ? `${workflow} ${run.status}: ${run.html_url}` : `no ${workflow} run for ${commit.slice(0, 10)} yet`;
        if (state !== reported) {
            context.log(state);
            reported = state;
        }
        const { summary, ciState } = runProgress(run, workflow);
        context.progress(summary, ciState);
        await sleep(pollIntervalMs, context.signal);
        run = await latestRun(context, workflow, commit);
    }
    context.require(`${workflow} finished within ${waitLimitMs / 3600000} h`, run?.status === "completed", run?.html_url ?? "no run");
    if (run.conclusion !== "success") {
        context.require(`${workflow} succeeded`, false, `${run.conclusion}: ${run.html_url}`, runFailure(run, await runJobs(context, run), workflow));
    }
    context.check(`${workflow} succeeded`, true, run.html_url);
    context.progress("downloading the package");
    return run;
};

/**
 * Downloads the one artifact of the run whose name matches, into a fresh directory; returns the paths of its files.
 */
const downloadArtifact = async (context, run, pattern, directory) => {
    const { config } = context;
    const listing = await context.capture("gh", ["api", `repos/${config.deployRepository}/actions/runs/${run.id}/artifacts`, "--jq", ".artifacts[] | select(.expired | not) | .name"]);
    const names = listing.split("\n").filter((name) => pattern.test(name));
    context.require(`one artifact ${pattern.source}`, names.length === 1, names.join(", ") || `artifacts: ${listing.replaceAll("\n", ", ") || "none"}`);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    await context.run("gh", ["run", "download", String(run.id), "-R", config.deployRepository, "-n", names[0], "-D", directory], { timeoutMs: 30 * 60 * 1000 });
    const files = readdirSync(directory).map((file) => join(directory, file));
    context.require(`${names[0]} downloaded`, files.length > 0, directory);
    return files;
};

const escaped = (text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

const exactly = (name) => new RegExp(`^${escaped(name)}$`);

const downloadDirectory = (config, target) => join(config.workDirectory, "ci", target);

const archCiBuild = {
    id: "arch-build",
    phase: "Test",
    lane: "arch",
    kind: "auto",
    title: "Arch: CI package",
    description: "Waits for the Archlinux PKGBUILD run on the pushed release commit, downloads its package and unpacks it into build/release-dashboard/X/arch/pkg/nui-sftp, where the smoke test runs it.",
    needs: ["push-branch"],
    run: async (context) => {
        const { config } = context;
        const run = await waitForRun(context, "archlinux.yml");
        const pattern = new RegExp(`^nui-sftp-${escaped(config.version)}-\\d+-x86_64\\.pkg\\.tar\\.zst$`);
        const [archive] = await downloadArtifact(context, run, pattern, downloadDirectory(config, "arch"));
        const directory = archDirectory(config);
        if (existsSync(directory)) {
            await context.run("chmod", ["-R", "u+rwX", directory], { quiet: true });
        }
        rmSync(directory, { recursive: true, force: true });
        const root = join(directory, "pkg", "nui-sftp");
        mkdirSync(root, { recursive: true });
        await context.run("tar", ["--zstd", "-xf", archive, "-C", root], { quiet: true });
        const binary = join(root, "opt", "nui-sftp", "bin", "nui-sftp");
        context.check("package binary", existsSync(binary), binary);
    },
};

const flatpakCiBuild = {
    id: "flatpak-build",
    phase: "Test",
    lane: "flatpak",
    kind: "auto",
    title: "Flatpak: CI bundle",
    description: "Waits for the Flatpak Build run on the pushed release commit and downloads its bundle as build/nui-sftp.flatpak.",
    needs: ["push-branch"],
    run: async (context) => {
        const { config } = context;
        const run = await waitForRun(context, "flatpak.yml");
        const files = await downloadArtifact(context, run, /\.flatpak$/, downloadDirectory(config, "flatpak"));
        const bundles = files.filter((file) => file.endsWith(".flatpak"));
        context.require("one bundle in the artifact", bundles.length === 1, files.join(", "));
        mkdirSync(join(config.deployRoot, "build"), { recursive: true });
        copyFileSync(bundles[0], join(config.deployRoot, "build", "nui-sftp.flatpak"));
        context.check("bundle in place", true, "build/nui-sftp.flatpak");
    },
};

const appImageCiBuild = {
    id: "appimage-build",
    phase: "Test",
    lane: "appimage",
    kind: "auto",
    title: "AppImage: CI build",
    description: "Waits for the AppImage Build run on the pushed release commit and downloads the AppImage and its .zsync into build/ under their release names.",
    needs: ["push-branch"],
    run: async (context) => {
        const { config } = context;
        const run = await waitForRun(context, "appimage.yml");
        const appImage = appImagePath(config);
        const name = basename(appImage);
        const directory = downloadDirectory(config, "appimage");
        await downloadArtifact(context, run, exactly(name), directory);
        for (const file of [name, `${name}.zsync`]) {
            context.require(`${file} in the artifact`, existsSync(join(directory, file)), directory);
        }
        rmSync(appImage, { force: true });
        rmSync(`${appImage}.zsync`, { force: true });
        // The update information check wants the .zsync written after the AppImage.
        copyFileSync(join(directory, name), appImage);
        copyFileSync(join(directory, `${name}.zsync`), `${appImage}.zsync`);
        chmodSync(appImage, 0o755);
        context.check("AppImage in place", true, appImage);
    },
};

const macCiBuild = {
    id: "mac-build",
    phase: "Test",
    lane: "mac",
    kind: "auto",
    title: "Mac: CI disk image",
    description: "Waits for the macOS run on the pushed release commit, downloads its disk image, copies it to the Mac and unpacks nui-sftp.app into ~/nui-release-test-ci.",
    needs: ["mac-wake", "push-branch"],
    run: async (context) => {
        const { config } = context;
        const run = await waitForRun(context, "macos.yml");
        const name = `nui-sftp-macos-arm64_${config.version}.dmg`;
        const [image] = await downloadArtifact(context, run, exactly(name), downloadDirectory(config, "mac"));
        await macShell(context, `rm -rf "${macCiDirectory}" && mkdir -p "${macCiDirectory}/mount"`);
        await context.run("bash", ["-c", `source "${config.macScripts}/lib.sh"; mac_ssh 'cat > "$HOME/nui-release-test-ci/nui-sftp.dmg"' < "$0"`, image], {
            timeoutMs: 30 * 60 * 1000,
        });
        await macShell(
            context,
            `set -e
cd "${macCiDirectory}"
hdiutil attach -nobrowse -readonly -mountpoint mount nui-sftp.dmg >/dev/null
ditto mount/nui-sftp.app nui-sftp.app
hdiutil detach mount >/dev/null
rm nui-sftp.dmg`,
            { timeoutMs: 15 * 60 * 1000 },
        );
        const bundle = await macOutput(context, `test -x "${macApp(context.source)}/Contents/MacOS/nui-sftp" && echo yes || echo no`);
        context.check("bundle unpacked", bundle === "yes", macApp(context.source));
    },
};

const windowsCiBuild = {
    id: "win-build",
    phase: "Test",
    lane: "windows",
    kind: "auto",
    title: "Windows: CI zip and installer",
    description: "Waits for the Windows run on the pushed release commit, downloads the zip and the installer, copies both to the guest and unpacks the zip there.",
    needs: ["win-start", "push-branch"],
    run: async (context) => {
        const { config } = context;
        const run = await waitForRun(context, "windows.yml");
        const zipName = `nui-sftp-windows-x86_64_${config.version}.zip`;
        const directory = downloadDirectory(config, "windows");
        const [zip] = await downloadArtifact(context, run, exactly(zipName), join(directory, "zip"));
        const [installer] = await downloadArtifact(context, run, exactly(installerName(config)), join(directory, "installer"));
        await powerShell(context, `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '${windowsCiDirectory}'; New-Item -ItemType Directory '${windowsCiDirectory}' | Out-Null`);
        const guestDirectory = `${windowsCiDirectory.replaceAll("\\", "/")}/`;
        for (const file of [zip, installer]) {
            await context.run(windowsHelper(config), ["upload", file, guestDirectory], { env: windowsHelperEnvironment(config), timeoutMs: 30 * 60 * 1000 });
        }
        await powerShell(context, `Expand-Archive -Path '${windowsCiDirectory}\\${zipName}' -DestinationPath '${windowsCiDirectory}'`, { timeoutMs: 15 * 60 * 1000 });
        const unpacked = await powerShellOutput(context, `Test-Path '${windowsCiDirectory}\\nui-sftp\\bin\\nui-sftp.exe'`);
        context.check("zip unpacked", unpacked === "True", `${windowsCiDirectory}\\nui-sftp\\bin`);
        const installerThere = await powerShellOutput(context, `Test-Path '${windowsCiDirectory}\\${installerName(config)}'`);
        context.check("installer in the guest", installerThere === "True", installerName(config));
    },
};

export { runProgress, runFailure, archCiBuild, flatpakCiBuild, appImageCiBuild, macCiBuild, windowsCiBuild };
