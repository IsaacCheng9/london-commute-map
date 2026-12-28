import { describe, expect, it } from "vitest";
import { OFFICE_HUBS, hubToPinInput, type IsochroneResponse, type WorkerRequest, type WorkerResponse } from "../src/worker/types";
import {
  LatestWinsSequencer,
  RouterWorkerClient,
  SupersededRequestError,
  type WorkerPortLike,
} from "../src/worker/workerClient";

class FakeWorkerPort implements WorkerPortLike {
  public readonly sent: WorkerRequest[] = [];
  public terminated = false;
  private listeners: ((event: MessageEvent<WorkerResponse>) => void)[] = [];

  public postMessage(message: WorkerRequest): void {
    this.sent.push(message);
  }

  public addEventListener(
    _type: "message",
    listener: (event: MessageEvent<WorkerResponse>) => void,
  ): void {
    this.listeners.push(listener);
  }

  public emit(response: WorkerResponse): void {
    const event = { data: response } as MessageEvent<WorkerResponse>;
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  public terminate(): void {
    this.terminated = true;
  }
}

describe("LatestWinsSequencer", () => {
  it("supersedes older in-flight requests and ignores stale late responses", async () => {
    const seq = new LatestWinsSequencer<string>();

    const p1 = seq.enqueue(1);
    const p2 = seq.enqueue(2);
    const p3 = seq.enqueue(3);

    await expect(p1).rejects.toBeInstanceOf(SupersededRequestError);
    await expect(p2).rejects.toBeInstanceOf(SupersededRequestError);

    expect(seq.resolve(1, "stale-1")).toBe(false);
    expect(seq.resolve(2, "stale-2")).toBe(false);
    expect(seq.resolve(3, "fresh-3")).toBe(true);

    await expect(p3).resolves.toBe("fresh-3");
    expect(seq.pendingCount()).toBe(0);
  });
});

describe("RouterWorkerClient", () => {
  it("resolves INIT and enforces latest-wins on overlapping COMPUTE_ISOCHRONE requests", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const kingsCross = OFFICE_HUBS[0]!;

    const initPromise = client.init({ snapshotBaseUrl: "" });
    const initMsg = port.sent[0]!;
    expect(initMsg.type).toBe("INIT");
    if (initMsg.type === "INIT") {
      port.emit({
        type: "INIT_READY",
        requestId: initMsg.requestId,
        engineSource: "demo",
      });
    }
    await expect(initPromise).resolves.toEqual({
      engineSource: "demo",
      notice: undefined,
    });

    const req1 = client.computeIsochrone({
      mode: "scheduled",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    const req2 = client.computeIsochrone({
      mode: "p90",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });

    await expect(req1).rejects.toBeInstanceOf(SupersededRequestError);

    const secondSent = port.sent[2]!;
    expect(secondSent.type).toBe("COMPUTE_ISOCHRONE");
    if (secondSent.type === "COMPUTE_ISOCHRONE") {
      const responsePayload: IsochroneResponse = {
        requestId: secondSent.payload.requestId,
        mode: "p90",
        cells: [],
        computeMs: 2.5,
        engineSource: "demo",
        pinA: {
          lng: kingsCross.lng,
          lat: kingsCross.lat,
          label: kingsCross.name,
          hubId: kingsCross.id,
          snappedStationId: kingsCross.primaryStationId,
          snappedStationName: "King's Cross St Pancras",
          snapWalkMins: 2,
        },
        pinB: null,
      };
      port.emit({
        type: "ISOCHRONE_RESULT",
        payload: responsePayload,
      });
    }

    const result = await req2;
    expect(result.mode).toBe("p90");
    expect(result.computeMs).toBe(2.5);

    client.dispose();
    expect(port.terminated).toBe(true);
  });
});
