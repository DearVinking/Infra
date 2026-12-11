import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { api } from "./source-api.mjs";
import { backendPath, productionReady } from "./production-ready.mjs";
import {
  assertPrivateSource,
  executionRepository,
  latestSourceStatus,
  runURL,
  sourceInMain,
  sourceRepository,
  status,
} from "./source-ci.mjs";

const shaPattern = /^[0-9a-f]{40}$/;
const tagPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const deliveryContext = "delivery/infra";
function checkedSHA(sha) {
  if (!shaPattern.test(sha ?? "")) throw new Error("Invalid source SHA.");
  return sha;
}

function compareTags(left, right) {
  const a = left.split(".").map(BigInt);
  const b = right.split(".").map(BigInt);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function output(values) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(values)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
  );
}

function git(...args) {
  const result = spawnSync("git", args, {
    cwd: join(process.env.GITHUB_WORKSPACE, "src"),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10000,
  });
  if (result.error || result.status !== 0)
    throw new Error("Source Git operation failed.");
  return result.stdout.trimEnd();
}

function tagSHA(tag) {
  const ref = api(`repos/${sourceRepository}/git/ref/tags/${tag}`, {
    allowMissing: true,
  });
  if (!ref || ref.ref !== `refs/tags/${tag}` || ref.object?.type !== "commit") {
    throw new Error("Release reference does not match the source.");
  }
  const sha = checkedSHA(ref.object.sha);
  if (!sourceInMain(sha)) {
    throw new Error("Source must be in main history.");
  }
  return sha;
}

function verifyVersion(tag, sha) {
  const version = JSON.parse(git("show", `${sha}:apps/web/version.json`));
  const pkg = JSON.parse(git("show", `${sha}:apps/web/package.json`));
  if (
    ![version.major, version.minor, version.patch].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) ||
    `${version.major}.${version.minor}.${version.patch}` !== tag ||
    pkg.version !== tag ||
    !/^[0-9a-f]{7,40}$/.test(version.hash ?? "")
  )
    throw new Error("Source version files do not match the tag.");
}

function formalRelease(release, tag) {
  return (
    release?.tag_name === tag &&
    release.immutable === true &&
    release.draft === false &&
    release.prerelease === false
  );
}

function releasePlan(tag, retry) {
  const sha = tagSHA(tag);
  const releases = api(`repos/${sourceRepository}/releases?per_page=100`, {
    paginate: true,
  }).flat();
  const existingRelease = releases.find((item) => item.tag_name === tag);
  if (formalRelease(existingRelease, tag)) return null;
  if (existingRelease)
    throw new Error("Existing release cannot be resumed automatically.");
  if (
    releases.some(
      (item) =>
        !item.draft &&
        !item.prerelease &&
        tagPattern.test(item.tag_name ?? "") &&
        compareTags(item.tag_name, tag) > 0,
    ) ||
    (!retry && latestSourceStatus(sha, "release/infra"))
  )
    return null;
  verifyVersion(tag, sha);
  return { sha, tag };
}

function prepare() {
  const sha = checkedSHA(process.env.SOURCE_SHA);
  if (git("rev-parse", "HEAD") !== sha || git("status", "--porcelain"))
    throw new Error("Source checkout is not the fixed clean commit.");
  const release = releasePlan(
    process.env.RELEASE_TAG,
    process.env.RETRY_DELIVERY === "true",
  );
  if (!release) return output({ run: false });
  git("merge-base", "--is-ancestor", release.sha, sha);
  if (release.sha !== sha && !productionReady(sha, sourceRepository)) {
    const changed = git(
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      release.sha,
      sha,
    );
    if (changed.split("\0").some(backendPath)) {
      throw new Error(
        "Release and pending main deployment require different backend sources.",
      );
    }
  }
  status(release.sha, "pending", deliveryContext);
  status(release.sha, "pending", "release/infra");
  try {
    output({ run: true, sha: release.sha, tag: release.tag });
  } catch (error) {
    status(release.sha, "failure", "release/infra");
    status(release.sha, "failure", deliveryContext);
    throw error;
  }
}

function finish() {
  const sha = checkedSHA(process.env.SOURCE_SHA);
  const contexts = ["release/infra", deliveryContext];
  if (
    contexts.some(
      (context) => latestSourceStatus(sha, context)?.target_url !== runURL(),
    )
  ) {
    console.log("Superseded delivery result ignored.");
    return;
  }
  const results = JSON.parse(process.env.CHECK_RESULTS ?? "");
  const passed = ["prepare", "ci", "release"].every(
    (job) => results[job]?.result === "success",
  );
  for (const context of contexts)
    status(sha, passed ? "success" : "failure", context);
  if (!passed) throw new Error("Required delivery stages must succeed.");
}

function main(command) {
  if (
    process.env.GITHUB_REPOSITORY !== executionRepository ||
    process.env.GITHUB_REF !== "refs/heads/main" ||
    !process.env.GITHUB_OUTPUT ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    !tagPattern.test(process.env.RELEASE_TAG ?? "")
  )
    throw new Error("Invalid delivery context.");
  assertPrivateSource();
  if (command === "snapshot")
    output({
      sha: checkedSHA(api(`repos/${sourceRepository}/commits/main`).sha),
    });
  else if (command === "prepare") prepare();
  else if (command === "finish") finish();
  else throw new Error("Invalid delivery command.");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main(process.argv[2]);
  } catch {
    console.error("Source delivery operation failed.");
    process.exitCode = 1;
  }
}
