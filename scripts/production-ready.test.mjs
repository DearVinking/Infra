import assert from "node:assert/strict";
import { test } from "node:test";
import { productionReady } from "./production-ready.mjs";

const main = "b".repeat(40);
const deployed = "a".repeat(40);
function check({ state = "success", added = [], truncated = false } = {}) {
  return productionReady(main, "example/source", (endpoint) => {
    if (endpoint.includes("/statuses?")) return [{ state }];
    if (endpoint.includes("/deployments?"))
      return [{ id: 1, sha: deployed, environment: "production" }];
    const paths = [
      "apps/api/Dockerfile",
      ...(endpoint.includes(main) ? added : []),
    ];
    return {
      truncated,
      tree: paths.map((path) => ({
        path,
        type: "blob",
        mode: "100644",
        sha: deployed,
      })),
    };
  });
}

test("应用发版可复用只差客户端文件的成功部署", () => {
  assert.equal(
    check({
      added: [
        "apps/web/version.json",
        "packages/gacha-core/analytics/rates.go",
      ],
    }),
    true,
  );
});

test("后端内容、部署结果和不完整的比较均阻止发版", () => {
  for (const path of [
    "apps/api/go.mod",
    "packages/gacha-core/parse.go",
    "packages/gacha-fetch/go.mod",
    ".dockerignore",
  ])
    assert.equal(check({ added: [path] }), false);
  for (const state of ["pending", "in_progress", "failure", "inactive"])
    assert.equal(check({ state }), false);
  assert.throws(() => check({ truncated: true }), /Incomplete/);
});
