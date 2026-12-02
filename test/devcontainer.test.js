import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

const assertAppearsBefore = (text, first, second, message) => {
  const firstIndex = text.indexOf(first);
  const secondIndex = text.indexOf(second);
  assert.notEqual(firstIndex, -1, `${message}: missing prerequisite`);
  assert.notEqual(secondIndex, -1, `${message}: missing dependent command`);
  assert.ok(firstIndex < secondIndex, message);
};

test("dev container is portable, pinned, and editor-neutral", async () => {
  const config = await readJson(".devcontainer/devcontainer.json");
  const lock = await readJson(".devcontainer/devcontainer-lock.json");

  assert.equal(config.name, "Ambiguous Organization Build Lock");
  assert.equal(config.remoteUser, "vscode");
  assert.equal(config.updateRemoteUserUID, true);
  assert.equal(config.overrideCommand, true);
  assert.equal(config.shutdownAction, "stopContainer");
  assert.equal(config.waitFor, "postCreateCommand");
  assert.equal(config.hostRequirements.cpus, 2);
  assert.equal(config.hostRequirements.memory, "4gb");

  assert.deepEqual(
    ["image", "build", "dockerComposeFile"].filter((source) =>
      Object.hasOwn(config, source)
    ),
    ["image"],
    "a devcontainer must select exactly one official container source mode"
  );
  assert.equal(
    config.image,
    "mcr.microsoft.com/devcontainers/go@sha256:" +
      "57d71ff964ee9ece1e8158b7379a5a0922f9a709a5aa2109115f7546be430bd7"
  );
  assert.equal(
    config.features["ghcr.io/devcontainers/features/github-cli:1.1.3"].version,
    "2.106.0"
  );
  assert.equal(config.features["ghcr.io/devcontainers/features/go:1.4.1"].version, "1.27.4");
  assert.equal(config.features["ghcr.io/devcontainers/features/go:1.4.1"].golangciLintVersion, "2.15.0");
  assert.equal(config.features["ghcr.io/devcontainers/features/node:2.1.2"].version, "24.23.0");
  assert.equal(
    config.features["ghcr.io/devcontainers/features/powershell:2.0.4"].version,
    "7.7.0"
  );

  for (const feature of Object.keys(config.features)) {
    assert.match(feature, /:\d+\.\d+\.\d+$/, `${feature} must use an exact Feature version`);
  }
  assert.deepEqual(Object.keys(lock.features).sort(), Object.keys(config.features).sort());
  const expectedFeatureDigests = {
    "ghcr.io/devcontainers/features/common-utils:2.7.2":
      "08e5a6ad4b672301c2010944217aeea4f428a87f4349d9bbf8bc97211238674b",
    "ghcr.io/devcontainers/features/github-cli:1.1.3":
      "bd7ab48a832228f633239277552c30b353867fef2e5b037e064b4e64f0b843f2",
    "ghcr.io/devcontainers/features/go:1.4.1":
      "2f2ed290df9a5f1841340b14cb8a287cf0574a816967dd84dcfe42fdd97b897e",
    "ghcr.io/devcontainers/features/node:2.1.2":
      "20ac718cc67e7999a9d3fbb8387f1a3a5d53ecbd41fe7c075ebadb8e9b431b17",
    "ghcr.io/devcontainers/features/powershell:2.0.4":
      "34cd20ddd57ab8cc11cba8af7cc21314fbb28855d4dca50168f9a9bae2de51a7"
  };
  for (const [feature, digest] of Object.entries(expectedFeatureDigests)) {
    const featureVersion = feature.slice(feature.lastIndexOf(":") + 1);
    assert.deepEqual(lock.features[feature], {
      version: featureVersion,
      resolved: `${feature.slice(0, feature.lastIndexOf(":"))}@sha256:${digest}`,
      integrity: `sha256:${digest}`
    });
  }

  assert.ok(config.mounts.some((mount) => mount.includes("go-mod-cache")));
  assert.ok(config.mounts.some((mount) => mount.includes("go-build-cache")));
  assert.ok(config.mounts.some((mount) => mount.includes("node-cache")));
  assert.ok(config.mounts.every((mount) => mount.includes("${devcontainerId}")));
  assert.equal(
    config.remoteEnv.PATH,
    "/home/vscode/.local/bin:${containerEnv:PATH}",
    "VS Code processes must see user-owned npm executables"
  );
  assert.match(config.postCreateCommand, /if \[ -f \.devcontainer\/scripts\/post-create\.sh \]/);
  assert.doesNotMatch(config.postCreateCommand, /apt-get install[^;]*\bgh\b/);
  assert.match(
    config.postCreateCommand,
    /go\.dev\/dl\/go1\.27\.4\.linux-\$\{go_arch\}\.tar\.gz/
  );
  assert.match(
    config.postCreateCommand,
    /amd64[\s\S]*go_sha=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840/
  );
  assert.match(
    config.postCreateCommand,
    /arm64[\s\S]*go_sha=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92/
  );
  assert.match(
    config.postCreateCommand,
    /nodejs\.org\/dist\/v24\.23\.0\/node-v24\.23\.0-linux-\$\{node_arch\}\.tar\.xz/
  );
  assert.match(
    config.postCreateCommand,
    /amd64[\s\S]*node_sha=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369/
  );
  assert.match(
    config.postCreateCommand,
    /arm64[\s\S]*node_sha=2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b/
  );
  assert.match(
    config.postCreateCommand,
    /github\.com\/cli\/cli\/releases\/download\/v2\.106\.0\/gh_2\.106\.0_linux_\$\{gh_arch\}\.tar\.gz/
  );
  assert.match(
    config.postCreateCommand,
    /amd64[\s\S]*gh_sha=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033/
  );
  assert.match(
    config.postCreateCommand,
    /arm64[\s\S]*gh_sha=5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67/
  );
  assert.match(config.postCreateCommand, /echo "\$\{gh_sha\}  \/tmp\/gh\.tar\.gz" \| sha256sum -c -/);
  assert.match(
    config.postCreateCommand,
    /install -m 0755 "\/tmp\/gh_2\.106\.0_linux_\$\{gh_arch\}\/bin\/gh" \/usr\/local\/bin\/gh/
  );
  assert.equal(config.postStartCommand, "bash .devcontainer/scripts/post-start.sh");

  const extensions = config.customizations.vscode.extensions;
  assert.ok(extensions.includes("golang.go"));
  assert.ok(extensions.includes("redhat.vscode-yaml"));
  assert.equal(new Set(extensions).size, extensions.length);
});

test("dev container lifecycle scripts are committed", async () => {
  await access(".devcontainer/scripts/post-create.sh");
  await access(".devcontainer/scripts/install-agent-clis.sh");
  await access(".devcontainer/scripts/post-start.sh");
  await access(".devcontainer/scripts/verify.sh");

  const postCreate = await readFile(".devcontainer/scripts/post-create.sh", "utf8");
  const installAgents = await readFile(
    ".devcontainer/scripts/install-agent-clis.sh",
    "utf8"
  );
  const postStart = await readFile(".devcontainer/scripts/post-start.sh", "utf8");
  const safeDirectory = 'git config --global --replace-all safe.directory "${PWD}"';
  assertAppearsBefore(
    postCreate,
    safeDirectory,
    "go mod download",
    "post-create must trust the bind mount before any repository command"
  );
  assertAppearsBefore(
    postStart,
    safeDirectory,
    "bash .devcontainer/scripts/post-create.sh",
    "post-start must trust the bind mount before invoking the fallback bootstrap"
  );
  assert.throws(
    () =>
      assertAppearsBefore(
        postCreate.replace(safeDirectory, ""),
        safeDirectory,
        "go mod download",
        "mutated post-create"
      ),
    /missing prerequisite/
  );

  assert.doesNotMatch(installAgents, /\bsudo\b/, "agent installation must not need sudo");
  assert.match(installAgents, /npm_prefix="\$\{HOME\}\/\.local"/);
  assert.match(
    installAgents,
    /npm install --global --prefix "\$\{npm_prefix\}"[\s\\]*[\s\S]*@openai\/codex@latest[\s\\]*[\s\S]*@opencode\/cli@latest/
  );
  assert.match(installAgents, /command -v codex/);
  assert.match(installAgents, /command -v opencode/);
  assert.match(
    installAgents,
    /path_line='export PATH="\$\{HOME\}\/\.local\/bin:\$\{PATH\}"'/
  );
  assertAppearsBefore(
    postStart,
    "bash .devcontainer/scripts/post-create.sh",
    "bash .devcontainer/scripts/install-agent-clis.sh",
    "fallback Node installation must finish before npm installs agent CLIs"
  );
});

test("provisioning tolerates transient registry failures with retries", async () => {
  await access(".devcontainer/scripts/lib.sh");
  const lib = await readFile(".devcontainer/scripts/lib.sh", "utf8");
  assert.match(lib, /^retry\(\)\s*\{/m, "lib.sh must define a retry helper");

  const postCreate = await readFile(".devcontainer/scripts/post-create.sh", "utf8");
  assert.match(postCreate, /^source .+lib\.sh/m, "post-create must load lib.sh");
  for (const networkStep of [
    "retry \\d+ sudo apt-get update",
    "retry \\d+ go mod download",
    "retry \\d+ go -C tools/actionlint mod download"
  ]) {
    assert.match(postCreate, new RegExp(networkStep), `post-create must retry: ${networkStep}`);
  }

  const installAgents = await readFile(".devcontainer/scripts/install-agent-clis.sh", "utf8");
  assert.match(
    installAgents,
    /retry \d+ npm install --global --prefix "\$\{npm_prefix\}"/,
    "agent CLI installation must retry transient npm registry failures"
  );
});

test("named-volume mount points are owned by the remote user on every start", async () => {
  const ownershipLine =
    /sudo install -d -o vscode -g vscode [\s\\]*[\s\S]*?\/home\/vscode\/\.cache\b/;

  const postCreate = await readFile(".devcontainer/scripts/post-create.sh", "utf8");
  assert.match(
    postCreate,
    ownershipLine,
    "post-create must create ~/.cache itself, not only its subdirectories"
  );

  const postStart = await readFile(".devcontainer/scripts/post-start.sh", "utf8");
  assertAppearsBefore(
    postStart,
    "install -d -o vscode -g vscode",
    "if [[ ! -f /home/vscode/.ambiguous-build-lock-post-create.complete ]]; then",
    "post-start must normalize volume mount-point ownership before any fallback bootstrap"
  );

  const config = await readJson(".devcontainer/devcontainer.json");
  for (const homeMount of ["/home/vscode/.cache/go-build", "/home/vscode/.npm"]) {
    assert.ok(
      config.mounts.some((mount) => mount.includes(`target=${homeMount}`)),
      `${homeMount} must stay a named volume`
    );
  }
});

test("hosted CI builds and verifies both native architectures", async () => {
  const workflow = await readFile(".github/workflows/devcontainer.yml", "utf8");

  assert.match(
    workflow,
    /uses: devcontainers\/ci@[a-f0-9]{40} # v0\.3\.1900000450/
  );
  assert.match(workflow, /platform: linux\/amd64/);
  assert.match(workflow, /runner: ubuntu-24\.04-arm[\s\S]*platform: linux\/arm64/);
  assert.match(workflow, /fail-fast: false/);
  assert.match(workflow, /runCmd: \.devcontainer\/scripts\/verify\.sh/);
  assert.match(workflow, /push: never/);
  assert.doesNotMatch(workflow, /\bself-hosted\b/);
});
