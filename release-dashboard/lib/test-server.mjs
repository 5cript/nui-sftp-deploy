import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { runCommand, sleep } from "./process.mjs";

const image = "nui-sftp-release-test-server";
const containerName = "nui-sftp-release-test-server";
const user = "test";
const hostKeyName = "ssh_host_ed25519_key";
const clientKeyName = "id_ed25519";
const startupTimeoutMs = 30000;

/**
 * Host key and client key pair of the test server, made once in build/release-dashboard/test-server and kept, so the
 * known_hosts every target gets stays the same across runs.
 */
const testServerKeys = async (context) => {
    const directory = context.config.testServerDirectory;
    mkdirSync(directory, { recursive: true });
    for (const name of [hostKeyName, clientKeyName]) {
        const key = join(directory, name);
        if (!existsSync(key) || !existsSync(`${key}.pub`)) {
            rmSync(key, { force: true });
            rmSync(`${key}.pub`, { force: true });
            await context.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${containerName}-${name}`, "-f", key], { quiet: true });
        }
    }
    const read = (name) => readFileSync(join(directory, name), "utf8").trim();
    return {
        hostPrivateKey: read(hostKeyName),
        hostPublicKey: read(`${hostKeyName}.pub`).split(/\s+/).slice(0, 2).join(" "),
        clientPrivateKey: read(clientKeyName),
        clientPublicKey: read(`${clientKeyName}.pub`),
    };
};

/**
 * Resolves once the server on 127.0.0.1:port greets with an SSH banner, rejects after the startup timeout.
 */
const waitForBanner = async (port, signal) => {
    const deadline = Date.now() + startupTimeoutMs;
    const greets = () =>
        new Promise((resolve) => {
            const socket = connect({ host: "127.0.0.1", port });
            const finish = (result) => {
                socket.destroy();
                resolve(result);
            };
            socket.setTimeout(2000, () => finish(false));
            socket.once("error", () => finish(false));
            socket.once("close", () => finish(false));
            socket.once("data", (data) => finish(data.toString("latin1").startsWith("SSH-")));
        });
    while (!(await greets())) {
        if (Date.now() >= deadline) {
            throw new Error(`the test server did not greet on 127.0.0.1:${port} within ${startupTimeoutMs / 1000} s`);
        }
        await sleep(250, signal);
    }
};

/**
 * Without the step's signal: a stopped step still removes the container.
 */
const removeContainer = () => runCommand("docker", ["rm", "-f", containerName], { allowFailure: true, quiet: true });

const startContainer = async (context) => {
    const { config } = context;
    const docker = await context.run("docker", ["info"], { allowFailure: true, quiet: true });
    context.require("docker daemon answers", docker.code === 0, docker.code === 0 ? "" : "sudo systemctl start docker");
    const keys = await testServerKeys(context);
    await removeContainer();
    await context.run("docker", ["build", "--quiet", "-t", image, join(config.dashboardRoot, "test-server")], { timeoutMs: 10 * 60 * 1000 });
    await context.run(
        "docker",
        [
            "run",
            "--detach",
            "--rm",
            "--name",
            containerName,
            "--publish",
            `127.0.0.1:${config.ports.testServer}:22`,
            "--env",
            `HOST_KEY=${keys.hostPrivateKey}`,
            "--env",
            `AUTHORIZED_KEY=${keys.clientPublicKey}`,
            image,
        ],
        { quiet: true },
    );
    try {
        await waitForBanner(config.ports.testServer, context.signal);
    } catch (error) {
        const { output } = await context.run("docker", ["logs", containerName], { allowFailure: true, quiet: true });
        context.log(`test server log:\n${output.trim()}`);
        await removeContainer();
        throw error;
    }
    context.check("test server started", true, `${containerName} on 127.0.0.1:${config.ports.testServer}`);
};

let users = 0;
let queue = Promise.resolve();

/**
 * Starts and stops of the container one after the other, a failed one does not hold up the next.
 */
const serially = (task) => {
    const result = queue.then(task, task);
    queue = result.catch(() => {});
    return result;
};

/**
 * Runs body with the test server up. Smoke tests of several targets share one container, the last to finish removes
 * it. body gets the keys and the session name to write the test profile with.
 */
const withTestServer = async (context, body) => {
    await serially(async () => {
        if (users === 0) {
            await startContainer(context);
        }
        ++users;
    });
    try {
        return await body({ ...(await testServerKeys(context)), port: context.config.ports.testServer });
    } finally {
        await serially(async () => {
            --users;
            if (users === 0) {
                await removeContainer();
                context.log("test server removed");
            }
        });
    }
};

/**
 * Removes a test server that a stopped dashboard left behind, unless a smoke test uses it. Returns whether one was there.
 */
const removeLeftoverTestServer = () =>
    serially(async () => {
        if (users > 0) {
            return false;
        }
        const { output } = await runCommand("docker", ["ps", "--all", "--quiet", "--filter", `name=^${containerName}$`], { allowFailure: true, quiet: true });
        if (output.trim() === "") {
            return false;
        }
        await removeContainer();
        return true;
    });

/**
 * What a target writes to run the app against the test server: persistence.json is base (the target's own, complete
 * with every option) with the test session as its only session; sshDirectory, a path on the target joined with
 * separator, receives the key pair and a known_hosts that trusts the server. The session reaches the server on the
 * target's 127.0.0.1:port, directly or through a tunnel.
 */
const testProfile = (base, server, sessionName, { sshDirectory, separator }) => {
    const sshKeyPrivate = `${sshDirectory}${separator}${clientKeyName}`;
    const sshKeyPublic = `${sshKeyPrivate}.pub`;
    const session = {
        type: "ssh",
        engine: {
            host: "127.0.0.1",
            port: server.port,
            remoteFavorites: [],
            maxReconnectAttempts: 0,
            maxReconnectBackoffMs: 16000,
            sftpOptions: {},
            user,
            users: [{ name: user, sshKeyPrivate, sshKeyPublic }],
            sshKeyPrivate,
            sshKeyPublic,
            openSftpByDefault: true,
            sshOptions: {
                $ref: "default",
                bypassConfig: true,
                identities: [],
                sshDirectory,
                tryAgentForAuthentication: false,
                usePasswordAuth: false,
                usePublicKeyAutoAuth: false,
            },
        },
        historyOptions: { $ref: "default" },
        icon: "",
        queueOptions: {},
        startupSession: false,
        terminalOptions: {},
        termios: { controlFlags: {}, inputFlags: {}, localFlags: {}, outputFlags: {} },
    };
    // The smoke test finds buttons and tabs by their English texts.
    const localizationOptions = { ...base.localizationOptions, languageCode: "en_US" };
    return {
        persistence: `${JSON.stringify({ ...base, localizationOptions, sessions: { [sessionName]: session } }, null, 4)}\n`,
        sshFiles: {
            [clientKeyName]: `${server.clientPrivateKey}\n`,
            [`${clientKeyName}.pub`]: `${server.clientPublicKey}\n`,
            known_hosts: `[127.0.0.1]:${server.port} ${server.hostPublicKey}\n`,
        },
    };
};

/**
 * Writes the ssh files of a test profile into a local directory, the private key readable only by the user.
 */
const writeSshFiles = (directory, sshFiles) => {
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const [name, content] of Object.entries(sshFiles)) {
        writeFileSync(join(directory, name), content, { mode: 0o600 });
    }
};

export { withTestServer, removeLeftoverTestServer, testProfile, writeSshFiles };
