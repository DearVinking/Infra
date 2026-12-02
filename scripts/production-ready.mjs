import { isDeepStrictEqual } from "node:util";
import { api } from "./source-api.mjs";

export function backendPath(path) {
  if (path === ".dockerignore") return true;
  if (!/^(apps\/api|packages\/gacha-(core|fetch))\//.test(path)) return false;
  if (path.startsWith("packages/gacha-core/analytics/")) return false;
  if (/\.(md|log|test)$/.test(path)) return false;
  return !/^apps\/api\/(?:\.env(?:\..*)?$|server$|(?:bin|tmp)\/|coverage)/.test(
    path,
  );
}

export function productionReady(sha, repository, request = api) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? ""))
    throw new Error("Invalid main snapshot.");
  const repo = `repos/${repository}`;
  const [latest] = request(
    `${repo}/deployments?environment=production&per_page=1`,
  );
  if (!latest) return false;
  if (
    latest.environment?.toLowerCase() !== "production" ||
    !Number.isSafeInteger(latest.id) ||
    !/^[0-9a-f]{40}$/.test(latest.sha)
  )
    throw new Error("Invalid production deployment.");
  const [status] = request(
    `${repo}/deployments/${latest.id}/statuses?per_page=1`,
  );
  if (status?.state !== "success") return false;
  if (latest.sha === sha) return true;

  // 标签可只改版本号，按文件内容比较能复用已就绪的后端。
  function backendTree(revision) {
    const result = request(`${repo}/git/trees/${revision}?recursive=1`);
    if (
      result.truncated !== false ||
      !Array.isArray(result.tree) ||
      !result.tree.some(
        (entry) =>
          entry.path === "apps/api/Dockerfile" && entry.type === "blob",
      )
    )
      throw new Error("Incomplete backend source tree.");
    return result.tree
      .filter((entry) => entry.type !== "tree" && backendPath(entry.path))
      .map(({ path, mode, sha }) => [path, mode, sha]);
  }
  return isDeepStrictEqual(backendTree(latest.sha), backendTree(sha));
}
