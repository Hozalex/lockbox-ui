import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HwVersionMeta } from "./mapping";
vi.mock("./client", () => ({ hwRequest: vi.fn() }));
vi.mock("./config", async (original) => ({
  ...await original<typeof import("./config")>(),
  getHuaweiConfig: () => ({ environments: ["prod", "dev", "stage"], region: "example-region-1", projectId: "example-project" }),
}));
import { hwRequest } from "./client";
import { huaweiProvider } from "./index";

const DAY = 86400_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");
afterEach(() => vi.restoreAllMocks());
const version = (n: number, stages: string[] = []): HwVersionMeta => ({
  id: `v${n}`, create_time: NOW - (5 - n) * DAY, version_stages: stages,
});
let env: string;
let created: boolean;
let versions: HwVersionMeta[];
let failWrite: boolean;
let failCleanup: boolean;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  env = "prod";
  created = false;
  failWrite = false;
  failCleanup = false;
  versions = [version(1), version(4, ["SYSCURRENT"]), version(2), version(3, ["SYSPREVIOUS"])];
  vi.mocked(hwRequest).mockImplementation(async (request) => {
    if (request.path === "/secrets/example-secret") return { secret: { id: "uuid", name: "example-secret", state: "ENABLED" } };
    if (request.path === "/csms/uuid/tags") return { tags: [{ key: "environment", value: env }] };
    if (request.path === "/secrets/example-secret/versions" && request.method === "GET") {
      return { version_metadatas: created ? versions : [version(3, ["SYSCURRENT"])] };
    }
    if (request.path === "/secrets/example-secret/versions" && request.method === "POST") {
      if (failWrite) throw new Error("create failed");
      created = true;
      return { version_metadata: version(4, ["SYSCURRENT"]) };
    }
    if (request.method === "PUT") {
      if (failCleanup) throw new Error("cleanup denied");
      return {};
    }
    if (request.method === "DELETE") return {};
    throw new Error(`Unexpected call: ${request.method} ${request.path}`);
  });
});

const add = () => huaweiProvider.addVersion("example-secret", { payloadEntries: [], plainText: "example-value" });
const updates = () => vi.mocked(hwRequest).mock.calls.map(([r]) => r).filter(r => r.method === "PUT");

describe("Huawei automatic version retention", () => {
  it("keeps two active production versions and expires all older versions in 30 days", async () => {
    await add();
    expect(updates()).toEqual([
      expect.objectContaining({ path: "/secrets/example-secret/versions/v2", body: { expire_time: NOW + 30 * DAY } }),
      expect.objectContaining({ path: "/secrets/example-secret/versions/v1", body: { expire_time: NOW + 30 * DAY } }),
    ]);
  });
  it("keeps two active dev versions and expires the rest in 15 days", async () => {
    env = "dev";
    await add();
    expect(updates()).toEqual([
      expect.objectContaining({ path: "/secrets/example-secret/versions/v2", body: { expire_time: NOW + 15 * DAY } }),
      expect.objectContaining({ path: "/secrets/example-secret/versions/v1", body: { expire_time: NOW + 15 * DAY } }),
    ]);
  });
  it("keeps only current in staging and expires the rest in 5 days", async () => {
    env = "stage";
    await add();
    expect(updates()).toHaveLength(3);
    for (const request of updates()) expect(request.body).toEqual({ expire_time: NOW + 5 * DAY });
    expect(updates().some(r => r.path.endsWith("/v4"))).toBe(false);
  });
  it("does not change existing expiration dates, including already expired versions", async () => {
    versions = [version(4, ["SYSCURRENT"]), version(3), { ...version(2), expire_time: NOW + DAY }, { ...version(1), expire_time: NOW - DAY }];
    await add();
    expect(updates()).toEqual([]);
  });
  it("protects the actual current version after a concurrent rollback", async () => {
    versions = [version(1, ["SYSCURRENT"]), version(2), version(3), version(4)];
    await add();
    expect(updates().map(r => r.path)).toEqual([
      "/secrets/example-secret/versions/v3", "/secrets/example-secret/versions/v2",
    ]);
  });
  it("does not clean up after a failed creation", async () => {
    failWrite = true;
    await expect(add()).rejects.toThrow("create failed");
    expect(updates()).toEqual([]);
  });
  it("does not guess an environment from missing tags", async () => {
    env = "";
    await expect(add()).rejects.toThrow("не найдено");
    expect(created).toBe(false);
  });
  it("does not clean up a stale version list", async () => {
    versions = [version(3, ["SYSCURRENT"]), version(2), version(1)];
    expect(await add()).toMatchObject({ done: true, warnings: [expect.stringContaining("очистка пропущена")] });
    expect(updates()).toEqual([]);
  });
  it("reports cleanup errors as warnings without making creation fail", async () => {
    failCleanup = true;
    expect(await add()).toMatchObject({ done: true, warnings: [expect.stringContaining("cleanup denied")] });
    expect(created).toBe(true);
  });
  it("removes custom stages on candidates without touching built-in stages", async () => {
    versions = [version(4, ["SYSCURRENT"]), version(3), version(2, ["custom", "SYSPREVIOUS"])];
    await add();
    expect(vi.mocked(hwRequest).mock.calls.map(([r]) => r).filter(r => r.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/secrets/example-secret/stages/custom" },
    ]);
  });

  it("preserves JSON entered as text without changing the Huawei value", async () => {
    const raw = '{\n  "nested": {"enabled": true}\n}\n';
    const upstream = vi.mocked(hwRequest).getMockImplementation()!;
    let tags = [{ key: "environment", value: "prod" }];
    vi.mocked(hwRequest).mockImplementation(async (request) => {
      if (request.path === "/csms/uuid/tags") return { tags };
      if (request.path === "/csms/uuid/tags/action") {
        tags = [...tags, ...(request.body as { tags: typeof tags }).tags];
        return {};
      }
      if (request.path.endsWith("/versions/v4") && request.method === "GET") {
        return { version: { secret_string: raw } };
      }
      return upstream(request);
    });

    await huaweiProvider.addVersion("example-secret", { payloadEntries: [], plainText: raw });
    expect(hwRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      path: "/secrets/example-secret/versions",
      body: { secret_string: raw },
    }));
    expect(await huaweiProvider.getPayload("example-secret", "v4")).toEqual({
      versionId: "v4", plainText: raw, entries: [{ key: "value", textValue: raw }],
    });
  });
});
