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

const localTestSteps = [
    macWake,
    macResidue,
    macBuild,
    archBuild,
    archSmoke,
    macSmoke,
    macSleep,
    flatpakBuild,
    flatpakLint,
    flatpakConflict,
    flatpakSmoke,
    docker,
    appImageBuild,
    appImageUpdate,
    appImageSmoke,
    windowsStart,
    windowsBuild,
    windowsSmoke,
    windowsInstaller,
    windowsInstalled,
    windowsStop,
];

/**
 * The CI build steps keep the ids of the local builds they replace, so the smoke tests and orderings stay as they are.
 */
const ciTestSteps = [
    macWake,
    macCiBuild,
    archCiBuild,
    archSmoke,
    macSmoke,
    { ...macSleep, after: ["mac-build", "mac-smoke"] },
    flatpakCiBuild,
    flatpakLint,
    flatpakConflict,
    flatpakSmoke,
    appImageCiBuild,
    appImageUpdate,
    appImageSmoke,
    { ...windowsStart, after: [] },
    windowsCiBuild,
    windowsSmoke,
    { ...windowsInstalled, needs: ["win-build"] },
    { ...windowsStop, after: ["win-build", "win-smoke", "win-installed"] },
];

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
 * Every step in display order; "run all" also starts them in this order when they are ready.
 */
const buildPipeline = (config) => {
    const testSteps = config.ciBuilds ? ciTestSteps : localTestSteps;
    const testStepIds = testSteps.map((step) => step.id);
    const push = pushBranch({ testStepIds, beforeTests: config.ciBuilds });
    const prepareSteps = [preflight, assets, mainPull, branch, prepareRelease, diffSanity, review];
    return [
        ...prepareSteps,
        ...(config.ciBuilds ? [push] : [tagCheckout]),
        ...testSteps,
        ...(config.ciBuilds ? [] : [push]),
        deployPullRequest(testStepIds),
        deployMerge,
        ...afterMergeSteps,
        appImageReleaseAssets,
        releaseDownloads,
        markLatest(afterMergeSteps.map((step) => step.id)),
    ];
};

export { buildPipeline };
