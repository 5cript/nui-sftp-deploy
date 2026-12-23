import { preflight, assets, mainPull, branch, prepareRelease, diffSanity, review, tagCheckout } from "./steps/prepare.mjs";
import { archBuild, archSmoke, flatpakBuild, flatpakLint, flatpakConflict, flatpakSmoke, docker, appImageBuild, appImageUpdate, appImageSmoke } from "./steps/linux.mjs";
import { windowsStart, windowsBuild, windowsSmoke, windowsInstaller, windowsInstalled, windowsStop } from "./steps/windows.mjs";
import { macWake, macResidue, macBuild, macSmoke, macSleep } from "./steps/mac.mjs";
import { archCiBuild, flatpakCiBuild, appImageCiBuild, macCiBuild, windowsCiBuild } from "./steps/ci.mjs";
import {
    pushBranch,
    deployPullRequest,
    deployMerge,
    updateMain,
    createFlatpakTag,
    pushFlatpakTag,
    aurCommit,
    aurPush,
    flathubBranch,
    flathubPush,
    flathubPullRequest,
    submoduleCommit,
    flathubReinstall,
    appImageReleaseAssets,
    releaseDownloads,
    markLatest,
} from "./steps/publish.mjs";

/**
 * The test targets in display order, each with the steps for a package from deploy CI ("ci") and for one built with our
 * own machines ("local"). Both build steps share an id, so the smoke tests and orderings do not care which one ran.
 */
const targets = {
    mac: {
        buildId: "mac-build",
        place: "on the Mac",
        localTime: "5 min",
        ci: [macWake, macCiBuild, macSmoke, macSleep],
        local: [macWake, macResidue, macBuild, macSmoke, macSleep],
    },
    arch: {
        buildId: "arch-build",
        place: "on this machine",
        localTime: "6 min",
        ci: [archCiBuild, archSmoke],
        local: [archBuild, archSmoke],
    },
    flatpak: {
        buildId: "flatpak-build",
        place: "on this machine",
        localTime: "7 min",
        ci: [flatpakCiBuild, flatpakLint, flatpakConflict, flatpakSmoke],
        local: [flatpakBuild, flatpakLint, flatpakConflict, flatpakSmoke],
    },
    appimage: {
        buildId: "appimage-build",
        place: "on this machine",
        localTime: "4 min",
        ci: [appImageCiBuild, appImageUpdate, appImageSmoke],
        local: [docker, appImageBuild, appImageUpdate, appImageSmoke],
    },
    windows: {
        buildId: "win-build",
        place: "in the Windows VM",
        localTime: "6 min",
        ci: [windowsStart, windowsCiBuild, windowsSmoke, { ...windowsInstalled, needs: ["win-build"] }, windowsStop],
        local: [windowsStart, windowsBuild, windowsSmoke, windowsInstaller, windowsInstalled, windowsStop],
    },
};

/**
 * The ids of a target's steps for either package source.
 */
const targetStepIds = (target) => [...new Set([...targets[target].ci, ...targets[target].local].map((step) => step.id))];

/**
 * A target's steps for the chosen source. "after" keeps the order inside the target; another target only holds these
 * steps up when it builds locally, waiting for CI costs this machine nothing.
 */
const testStepsOf = (target, sourceOf) => {
    const holdsUp = (id) => {
        const owner = Object.keys(targets).find((name) => targetStepIds(name).includes(id));
        const exists = targets[owner][sourceOf(owner)].some((step) => step.id === id);
        return exists && (owner === target || sourceOf(owner) === "local");
    };
    return targets[target][sourceOf(target)].map((step) => (step.after ? { ...step, after: step.after.filter(holdsUp) } : step));
};

const afterMergeSteps = [
    updateMain,
    createFlatpakTag,
    pushFlatpakTag,
    aurCommit,
    aurPush,
    flathubBranch,
    flathubPush,
    flathubPullRequest,
    submoduleCommit,
    flathubReinstall,
];

/**
 * Every step in display order; "run all" also starts them in this order when they are ready. sourceOf tells where a
 * target's package comes from, "ci" or "local".
 */
const buildPipeline = (sourceOf) => {
    const testSteps = Object.keys(targets).flatMap((target) => testStepsOf(target, sourceOf));
    const needsTagCheckout = testSteps.some((step) => step.needs?.includes(tagCheckout.id));
    return [
        preflight,
        assets,
        mainPull,
        branch,
        prepareRelease,
        diffSanity,
        review,
        pushBranch,
        deployPullRequest,
        ...(needsTagCheckout ? [tagCheckout] : []),
        ...testSteps,
        deployMerge(testSteps.map((step) => step.id)),
        ...afterMergeSteps,
        appImageReleaseAssets,
        releaseDownloads,
        markLatest(afterMergeSteps.map((step) => step.id)),
    ];
};

/**
 * The ids of every step any choice of package sources can bring up.
 */
const allStepIds = () => [...new Set(["ci", "local"].flatMap((source) => buildPipeline(() => source).map((step) => step.id)))];

export { targets, targetStepIds, buildPipeline, allStepIds };
