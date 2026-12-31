import { describe, expect, it, vi } from "vitest";
import { loadRemoteDrives } from "../src/worker/snapshotClient";

describe("downloading the drive times", () => {
  it("gives up on a server that fails or never answers", async () => {
    const stuck = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(init!.signal!.reason as Error),
          );
        }),
    );
    const base = "https://r2.example.test/v1/";
    await expect(
      loadRemoteDrives(base, undefined, stuck as typeof fetch, 20),
    ).rejects.toThrow(/timed out/i);
    expect(String(stuck.mock.calls[0]![0])).toMatch(
      /^https:\/\/r2\.example\.test\/v1\/h3_drives\./,
    );
    const down = async () => new Response(null, { status: 503 });
    await expect(loadRemoteDrives(base, undefined, down)).rejects.toThrow("503");
  });
});
