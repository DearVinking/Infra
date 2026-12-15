import { appendFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { api } from "./source-api.mjs";
import { productionReady } from "./production-ready.mjs";

export const sourceRepository = "DearVinking/Astrionyx";
export const executionRepository = "DearVinking/Infra";
const shaPattern = /^[0-9a-f]{40}$/;
const runURLPattern =
  /^https:\/\/github\.com\/DearVinking\/Infra\/actions\/runs\/([1-9]\d*)\/attempts\/([1-9]\d*)$/;

export function assertCIResults(value) {
  for (const name of [
    "prepare",
    "web_tests",
    "go_tests",
    "desktop_macos",
    "desktop_macos_go",
    "desktop_macos_sanitizer",
    "desktop_macos_integration",
    "record_sources",
  ]) {
    if (value?.[name]?.result !== "success") {
      throw new Error("Required CI checks must succeed.");
    }
  }
}

export function runURL() {
  if (
    !/^[1-9]\d*$/.test(process.env.GITHUB_RUN_ID ?? "") ||
    !/^[1-9]\d*$/.test(process.env.GITHUB_RUN_ATTEMPT ?? "")
  ) {
    throw new Error("Invalid CI run.");
  }
  return `https://github.com/${executionRepository}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}`;
}

export function status(
  sha,
  state,
  context = "ci/infra",
  repository = sourceRepository,
) {
  if (!shaPattern.test(sha)) throw new Error("Invalid source SHA.");
  api(`repos/${repository}/statuses/${sha}`, {
    body: {
      context,
      state,
      description: `Infra ${context}: ${state}`,
      target_url: runURL(),
    },
  });
}

export function latestSourceStatus(
  sha,
  context = "ci/infra",
  repository = sourceRepository,
) {
  if (!shaPattern.test(sha)) throw new Error("Invalid source SHA.");
  const statuses = api(
    `repos/${repository}/commits/${sha}/statuses?per_page=100`,
    { paginate: true },
  )
    .flat()
    .filter((value) => value.context === context)
    .sort((a, b) => b.id - a.id);
  if (!statuses.length) return undefined;
  const pending = statuses
    .filter((value) => value.state === "pending")
    .sort((a, b) => {
      const left = runURLPattern.exec(a.target_url ?? "");
      const right = runURLPattern.exec(b.target_url ?? "");
      if (!left || !right) throw new Error("Invalid source CI generation.");
      const order =
        BigInt(right[1]) - BigInt(left[1]) ||
        BigInt(right[2]) - BigInt(left[2]);
      return order > 0n ? 1 : order < 0n ? -1 : b.id - a.id;
    })[0];
  if (!pending || !runURLPattern.test(pending.target_url ?? "")) {
    throw new Error("Source CI generation is missing.");
  }
  return statuses.find(
    (value) =>
      value.id >= pending.id && value.target_url === pending.target_url,
  );
}

export function assertPrivateSource() {
  if (
    api(`repos/${sourceRepository}`, { query: "{private: .private}" })
      .private !== true
  ) {
    throw new Error("Source repository must be private.");
  }
}

export function sourceInMain(sha) {
  if (!shaPattern.test(sha)) throw new Error("Invalid source SHA.");
  const comparison = api(`repos/${sourceRepository}/compare/${sha}...main`, {
    query: "{status: .status}",
  });
  if (
    !["ahead", "identical", "behind", "diverged"].includes(comparison.status)
  ) {
    throw new Error("Source comparison response is invalid.");
  }
  return ["ahead", "identical"].includes(comparison.status);
}

export function requireSourceInMain(sha) {
  if (!sourceInMain(sha)) {
    throw new Error("Source must be in main history.");
  }
}

export function requirePassedSource(sha) {
  requireSourceInMain(sha);
  const result = latestSourceStatus(sha);
  if (result?.state !== "success" || result.target_url !== runURL()) {
    throw new Error("Current source CI must be the latest successful run.");
  }
}

function requirePlannedRelease(sha) {
  for (const stage of ["delivery/infra", "release/infra"]) {
    const registration = latestSourceStatus(sha, stage);
    if (
      registration?.state !== "pending" ||
      registration.target_url !== runURL()
    ) {
      throw new Error("A complete delivery attempt must be prepared.");
    }
  }
}

async function main(command) {
  if (process.env.GITHUB_REPOSITORY !== executionRepository) {
    throw new Error("Invalid execution repository.");
  }
  if (command === "start") {
    const sourceSHA = process.env.SOURCE_REF;
    if (!shaPattern.test(sourceSHA) || !process.env.GITHUB_OUTPUT) {
      throw new Error("Invalid source SHA.");
    }
    assertPrivateSource();
    const { sha } = api(`repos/${sourceRepository}/commits/${sourceSHA}`, {
      query: "{sha: .sha}",
    });
    if (!shaPattern.test(sha)) throw new Error("Invalid source SHA.");
    status(sha, "pending", process.env.CI_CONTEXT);
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
  } else if (command === "wait-production") {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (productionReady(process.env.MAIN_SHA, sourceRepository)) return;
      if (attempt < 29) await setTimeout(30_000);
    }
    throw new Error("Production backend is not ready.");
  } else if (command === "release-source") {
    const tag = process.env.RELEASE_TAG;
    if (
      process.env.GITHUB_REF !== "refs/heads/main" ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? "") ||
      !process.env.GITHUB_OUTPUT
    ) {
      throw new Error("Invalid release tag.");
    }
    assertPrivateSource();
    const reference = api(`repos/${sourceRepository}/git/ref/tags/${tag}`);
    const sha = reference.object?.sha;
    if (
      reference.ref !== `refs/tags/${tag}` ||
      reference.object?.type !== "commit" ||
      !shaPattern.test(sha) ||
      sha !== process.env.SOURCE_SHA
    ) {
      throw new Error("Invalid release reference.");
    }
    requirePassedSource(sha);
    requirePlannedRelease(sha);
    if (!productionReady(process.env.MAIN_SHA, sourceRepository)) {
      throw new Error("The release backend must be ready in production.");
    }
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
  } else if (command === "finish") {
    if (!["success", "failure"].includes(process.env.CI_RESULT)) {
      throw new Error("Invalid CI result.");
    }
    if (
      latestSourceStatus(
        process.env.SOURCE_SHA,
        process.env.CI_CONTEXT,
        process.env.SOURCE_REPOSITORY,
      )?.target_url !== runURL()
    ) {
      console.log("Superseded CI result ignored.");
      return;
    }
    status(
      process.env.SOURCE_SHA,
      process.env.CI_RESULT,
      process.env.CI_CONTEXT,
      process.env.SOURCE_REPOSITORY,
    );
  } else if (command === "gate") {
    status(process.env.SOURCE_SHA, "pending", process.env.CI_CONTEXT);
    assertCIResults(JSON.parse(process.env.CHECK_RESULTS ?? ""));
    // 仅检查该提交的 main 推送，纯桌面变更会被 Web 路径过滤。
    const { workflow_runs } = api(
      `repos/${sourceRepository}/actions/workflows/quality.yml/runs?branch=main&event=push&head_sha=${process.env.SOURCE_SHA}&per_page=1`,
    );
    if (workflow_runs.some((run) => run.conclusion !== "success")) {
      console.error("源码仓库的 Web 检查尚未通过。");
      process.exitCode = 1;
    }
  } else {
    throw new Error("Invalid command.");
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv[2]).catch(() => {
    console.error("Source CI operation failed.");
    process.exitCode = 1;
  });
}
