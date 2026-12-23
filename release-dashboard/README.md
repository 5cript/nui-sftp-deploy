# Release dashboard

A local web page that runs the nui-sftp release: prepare the deploy branch, smoke test five targets, then the push, PR
and merge steps that stay with a human, and the AUR/Flathub work after the merge. Every step shows a red or green check
with its sub-checks, a live log and screenshots. Plain HTML/CSS/JS and a Node server without dependencies.

The controls (buttons, pills, badges, checkboxes, collapsible sections, message strips, spinner) are the markup of
[5cript-nui-components](https://github.com/5cript/5cript-nui-components) with its stylesheets, from the submodule
`vendor/5cript-nui-components` at the commit nui-sftp pins, themed with nui-sftp's variables; the light theme follows the
system setting. `run.sh` initialises the submodule when it is missing.

```bash
release-dashboard/run.sh --version 1.11.0
```

It opens `http://127.0.0.1:8740/`. "Run all" advances through every step whose dependencies passed and stops at the
human steps; it keeps going as soon as one of them passes (for example when "Check merge" finds the PR merged). Steps
also run one at a time with their own buttons, which are disabled while a step cannot run (dependencies not met, its
target busy, or another heavy job running). Skip marks a step as done so dependent steps can run; Reset puts it back
to pending.

The tests run what deploy CI built: you push `release/X.Y.Z` right after the review, each target waits for its workflow
run on that commit and downloads the package (see [CI builds](#ci-builds)). The deploy PR is opened right after the push,
before the smoke tests; merging it stays locked until they are done. A target whose CI build does not arrive can be
built locally instead (see [Local builds](#local-builds)).

The five test targets are columns. "Run all" works through them in order, one heavy build at a time. Start on a column
runs that target right away next to everything else: its steps still follow each other and advance by themselves, they
ignore the heavy lock and the ordering behind the local builds of other targets, but never their dependencies. Reset on a column puts
all of its steps back to pending to run the target again. While a step of a target is expanded, the columns turn into a
carousel (5cript-nui-components' carousel) with one target per page at full width; collapsing the last expanded step
brings the columns back.

With "alarm" on (default, volume 20%), the page chimes when a test step fails or starts waiting for you (not for steps
you stopped yourself), when the run arrives at "Push the release branch" and when "Merge the deploy PR" sees the merge; that gate checks itself every minute while it waits, so auto-merge is noticed (a spinner shows it is watching; its
"watch" checkbox pauses that, saved per release, and a restarted dashboard resumes watching at once). The sound
is picked next to the volume: the built-in chime (synthesized with Web Audio, no file) or one of the KDE Ocean and
freedesktop theme sounds that are installed (`lib/sounds.mjs` lists them; played locally from `/usr/share/sounds`). Browsers only play sound after a click or key press on the page, a
pill in the header says so until then.

Publish and After merge stay locked until every test step ran (any result) or was skipped. "Reset all" puts every
step back to pending, except what already left the machine: completed pushes, PRs and the merge stay, with the steps
they were based on (their dependencies, and the prepare and test phases); local steps after them reset and redetect
their existing commits when they run again.

"swap Flathub copy" (off by default): instead of asking you to uninstall an installed nui-sftp flatpak before the
flatpak test, the dashboard uninstalls it itself (system or user, data kept; wheel users need no password for that
under flatpak's polkit rules) and reinstalls it from its remote right after the smoke test, whatever the result. A
running copy is never touched. If the reinstall cannot happen, "Reinstall your Flathub copy" shows the command.

The header settings (jobs, headless, keep Mac awake, swap Flathub copy, alarm, volume, sound) are preferences shared by every release, in
`build/release-dashboard/settings.json`.

State, logs and screenshots of a release live in `build/release-dashboard/X.Y.Z/` (gitignored), so a restart picks up
where it stopped and a new version starts fresh; a step that ran during the restart shows as failed and can be run again.

## Requirements

- The release has a GitHub release `vX.Y.Z`; the tag's Arch CI uploads the frontend tarball and the CEF distribution
  JSON, the first step waits for both.
- The app must contain `nuiAutomation.connect(name)` (nui-sftp 1.11.0 and later). Every smoke test starts the package
  with `--enable-dev-tools` and drives it over the DevTools protocol.
- `test-vm/windows` and `test-vm/macos` (machine-local, gitignored) for the Windows VM and the Mac mini.
- `docker` running for the test server: every smoke test connects to an OpenSSH container (`test-server/`, Alpine)
  that the dashboard starts on `127.0.0.1:9406` and removes after the last smoke test using it. Its host key and the
  key that logs in are made once in `build/release-dashboard/test-server/` and kept.
- A `persistence.json` on each test machine (`~/.config/nui-sftp` here, the Mac's own, the guest's in
  `Documents\nui-sftp`): test runs use a copy whose only session is the one on the test server, with its own
  known_hosts, never the real config. The guest's file is backed up and restored around the run. The Mac and the
  Windows VM reach the server through an ssh reverse tunnel on their loopback, so a freshly signed Mac bundle needs no
  Local Network permission.
- `gh` logged in, to follow the deploy CI runs and download their artifacts.
- `konsole` for the play buttons (`RELEASE_DASHBOARD_TERMINAL`, e.g. `"alacritty -e"`).

## Steps

| Phase | Steps |
|---|---|
| Prepare | preflight, release assets, pull `main` (fast-forward only, a diverged `main` stops the run), branch `release/X.Y.Z` (an existing one must contain `main`), `prepare_release.mjs`, diff sanity checks, review and commit (you approve), push the branch and open the PR "Release X.Y.Z" (you), the tag checkout with submodules (only while the Mac or Windows builds locally) |
| Test | Mac (wake, CI disk image, smoke, sleep), Arch package (CI package, smoke), Flatpak (CI bundle, manifest lint, installed copies, smoke), AppImage (CI build, update information, smoke), Windows VM (start, CI zip and installer, smoke, install/smoke/uninstall, shut down). Built locally: Mac (wake, local changes, build, smoke, sleep), Arch package (makepkg, smoke), Flatpak (build, lint, installed copies, smoke), AppImage (docker, build, update information, smoke), Windows VM (start, build, smoke, installer, install/smoke/uninstall, shut down) |
| Publish | merge the PR (you) |
| After merge | update main, `flatpak/X.Y.Z` tag and push, AUR commit and push, Flathub branch, push and PR "Release X.Y.Z", local "Submodule Updates" commit, reinstall your Flathub copy if the test asked to remove it, wait for CI to put the AppImage and its .zsync on the GitHub release, add the Download section to the release notes and label the assets that are not downloads, turn that pre-release into the latest release (last) |

Human steps show their command with a play button: it opens a terminal running the command, and closing the window
runs the step's check (the remote branch exists, the PR exists, the AUR reports the version, ...). The dashboard never
pushes or opens PRs itself.

Heavy jobs of local builds (makepkg, flatpak build, AppImage build, Windows VM build) never overlap; the Mac build is
remote and runs next to them. The Windows VM starts right after the review, or after the other targets' local builds, and
is shut down again if it was off; the Mac goes back to sleep if it was asleep and nobody used it in the last two minutes.

## CI builds

The deploy workflows run on every push to `release/**` and keep their packages as artifacts. Each target's first test
step requires origin to have the local release commit, waits for its workflow's newest push run on that commit (polled
every 30 s, up to 4 h), requires it to have succeeded and downloads the artifact into `build/release-dashboard/X.Y.Z/ci/`:

| Target | Workflow | Where the smoke test finds it |
|---|---|---|
| Arch package | `archlinux.yml` | unpacked into `build/release-dashboard/X.Y.Z/arch/pkg/nui-sftp`, as makepkg leaves it |
| Flatpak | `flatpak.yml` | `build/nui-sftp.flatpak`; only the manifest is linted, there is no local repo |
| AppImage | `appimage.yml` | `build/nui-sftp-appimage-x86_64_X.Y.Z.AppImage` and its `.zsync` |
| Mac | `macos.yml` | the disk image's `nui-sftp.app`, copied to `~/nui-release-test-ci` on the Mac |
| Windows VM | `windows.yml` | the zip unpacked and the installer in `C:\nui-sftp-vm\release\ci` |

While a step waits it shows what the run is doing, and after 5 minutes without a runner it highlights "Build locally".
When a run fails, the step tells a job no runner picked up ("GitHub had no macOS runner for 15 min, nothing was built")
from a build that broke, with the step it broke at. "Check CI again" looks at the run again after you restarted it on
GitHub.

A fix after the push is a new commit and a new push; the steps then wait for the runs on that commit. The merge to `main`
builds everything again for the release assets and S4.

## Local builds

CI is the default; a local build is the fallback for a target whose CI build is late, broken or never got a runner.
"Build locally" on the waiting or failed CI step, or "package from: local build" in the column header, switches that
target only: a running step is stopped, the target's results are reset (the header asks first when its package was
there already) and, if the target had begun, it starts over by itself with the steps of a local build. The tag checkout
that the Mac and Windows builds need runs by itself, too. Switching back to CI works the same way. The choice is part of
the release's state and survives a restart. `--local-builds` starts every target with a local build.

A local build only covers the smoke test: the release files are built by CI after the merge, so a target without a
runner still has no release file then. The Publish phase names the targets that were tested with a local build.

Every local build starts from scratch: a reused build tree would test a toolchain the release does not pin (Nui's
`NUI_EMSCRIPTEN_TAG` is a CMake cache variable, an old tree keeps its emsdk). The Arch package builds in a new
directory, the Mac and the Windows VM remove `build/clang_release` and `build/install` before syncing, the Flatpak builds
without flatpak-builder's module cache (`build_flatpak.sh --clean`) and the AppImage builder image is rebuilt from a
freshly pulled base (`build_appimage.sh --clean`). Downloads (sources, CEF) stay cached, they are checked against their
hashes. The Mac and Windows builds also check that the emsdk in the build tree is the version the tag pins.

## Sanity checks

Besides the per-target checks (About shows the version, connect, remote files listed, exit code 0, no coredumps or
crash reports, nothing written next to the installed program, no leftover mounts or processes), it checks: free memory
and disk before heavy jobs, other builds running, the Windows guest clock (set from the host when it is off by more than
30 s, the DST trap that made builds loop on "Re-running CMake"), builds that keep re-running CMake, changes on the Mac
that are not sync residue, an installed Flathub copy, release diff consistency (hashes, tag commit, metainfo date,
runtime version), and that `main` fast-forwards to the merge commit before tagging.

## Testing a branch

`--source <nui-sftp checkout>` (with `--local-builds`) builds the Windows VM and Mac targets from that checkout (needs a real `.git`
directory and initialised submodules) instead of the tag. `--deploy-root` points at another deploy checkout, for
example a sandbox clone whose `origin` and submodule remotes are local bare repositories.
