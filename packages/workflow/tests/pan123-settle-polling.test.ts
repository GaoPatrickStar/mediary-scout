import { describe, expect, it } from "vitest";
import { Pan123StorageExecutor } from "../src/pan123-storage-executor.js";
import type { Pan123Client, Pan123Item } from "../src/pan123-client.js";
import type { ResourceCandidate } from "../src/domain.js";

function makeShareCandidate(id = "c1"): ResourceCandidate {
  return {
    id,
    snapshotId: "snap_1",
    index: 0,
    title: "仙逆 4K 全集",
    type: "123",
    source: "pansou",
    providerPayload: { url: "https://www.123pan.com/s/testKey-pwd1" },
  };
}

function videoItem(fileId: number, name: string, size = 500_000_000): Pan123Item {
  return {
    id: String(fileId),
    name,
    isFolder: false,
    size,
  } as unknown as Pan123Item;
}

function makeFakeClient(listSequence: Pan123Item[][]): Pan123Client {
  let idx = 0;
  return {
    listFiles: async () => {
      const current = listSequence[Math.min(idx, listSequence.length - 1)] ?? [];
      idx += 1;
      return current;
    },
    saveShare: async () => ({ ok: true, message: "" }),
  } as unknown as Pan123Client;
}

describe("Pan123StorageExecutor — deadline progressive polling & whole-pack stability", () => {
  it("uses progressive backoff bounded by the 20s total deadline when nothing lands", async () => {
    const client = makeFakeClient([[]]);
    let clockMs = 1_000_000;
    const sleeps: number[] = [];
    const exec = new Pan123StorageExecutor({
      client,
      writeScopeDirectoryIds: ["100"],
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
    });

    const attempt = await exec.transfer({
      workflowRunId: "run_1",
      directoryId: "100",
      candidate: makeShareCandidate(),
    });

    expect(attempt.status).toBe("no_target_change");
    expect(attempt.materializedFileIds).toEqual([]);
    // Progressive ramp starts fast (600 -> 1000 -> 1500 -> 2000 -> 2500...)
    expect(sleeps.slice(0, 5)).toEqual([600, 1000, 1500, 2000, 2500]);
    // Preserves the full 20s deadline window
    const totalWaited = sleeps.reduce((sum, ms) => sum + ms, 0);
    expect(totalWaited).toBe(20_000);
  });

  it("confirms whole-pack stability across consecutive polls so async multi-episode copies do not truncate early", async () => {
    // Poll 0 (before snapshot): []
    // Poll 1: [] (still queuing -> sleeps 600ms)
    // Poll 2: 2 episodes landed -> waits 800ms to confirm stability
    // Poll 3: 5 episodes landed (still growing!) -> waits 800ms
    // Poll 4: 5 episodes landed (matches poll 3 -> settled!)
    const ep1 = videoItem(1, "S01E01.mp4", 400_000_000);
    const ep2 = videoItem(2, "S01E02.mp4", 400_000_000);
    const ep3 = videoItem(3, "S01E03.mp4", 400_000_000);
    const ep4 = videoItem(4, "S01E04.mp4", 400_000_000);
    const ep5 = videoItem(5, "S01E05.mp4", 400_000_000);
    const client = makeFakeClient([
      [],
      [],
      [ep1, ep2],
      [ep1, ep2, ep3, ep4, ep5],
      [ep1, ep2, ep3, ep4, ep5],
    ]);

    let clockMs = 1_000_000;
    const sleeps: number[] = [];
    const exec = new Pan123StorageExecutor({
      client,
      writeScopeDirectoryIds: ["100"],
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
    });

    const attempt = await exec.transfer({
      workflowRunId: "run_pack",
      directoryId: "100",
      candidate: makeShareCandidate(),
    });

    expect(attempt.status).toBe("succeeded");
    expect(attempt.materializedFileIds).toEqual(["1", "2", "3", "4", "5"]);
    // 600ms initial poll + 2 × 800ms stability confirms = 2200ms total (fast AND complete)
    expect(sleeps).toEqual([600, 800, 800]);
  });

  it("settles an instant single-file copy in one confirmation tick (~800ms)", async () => {
    const movie = videoItem(99, "Movie.2025.2160p.mkv", 8_000_000_000);
    const client = makeFakeClient([[], [movie], [movie]]);
    let clockMs = 1_000_000;
    const sleeps: number[] = [];
    const exec = new Pan123StorageExecutor({
      client,
      writeScopeDirectoryIds: ["100"],
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
    });

    const attempt = await exec.transfer({
      workflowRunId: "run_fast",
      directoryId: "100",
      candidate: makeShareCandidate(),
    });

    expect(attempt.status).toBe("succeeded");
    expect(attempt.materializedFileIds).toEqual(["99"]);
    expect(sleeps).toEqual([800]);
  });
});
