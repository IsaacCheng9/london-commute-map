import { describe, expect, it, vi } from "vitest";
import { getOfficeHub, hubToPinInput, type IsochroneResponse, type WorkerRequest, type WorkerResponse } from "../src/worker/types";
import {
  LatestWinsSequencer,
  RouterWorkerClient,
  SupersededRequestError,
  type WorkerPortLike,
} from "../src/worker/workerClient";

class FakeWorkerPort implements WorkerPortLike {
  public readonly sent: WorkerRequest[] = [];
  public terminated = false;
  private messageListeners: ((event: MessageEvent<WorkerResponse>) => void)[] =
    [];
  private errorListeners: ((event: Event) => void)[] = [];
  private messageErrorListeners: ((event: MessageEvent) => void)[] = [];

  public postMessage(message: WorkerRequest): void {
    this.sent.push(message);
  }

  public addEventListener(
    type: "message",
    listener: (event: MessageEvent<WorkerResponse>) => void,
  ): void;
  public addEventListener(
    type: "error",
    listener: (event: Event) => void,
  ): void;
  public addEventListener(
    type: "messageerror",
    listener: (event: MessageEvent) => void,
  ): void;
  public addEventListener(
    type: "message" | "error" | "messageerror",
    listener:
      | ((event: MessageEvent<WorkerResponse>) => void)
      | ((event: Event) => void)
      | ((event: MessageEvent) => void),
  ): void {
    if (type === "message") {
      this.messageListeners.push(
        listener as (event: MessageEvent<WorkerResponse>) => void,
      );
    } else if (type === "error") {
      this.errorListeners.push(listener as (event: Event) => void);
    } else {
      this.messageErrorListeners.push(listener as (event: MessageEvent) => void);
    }
  }

  public emit(response: WorkerResponse): void {
    const event = { data: response } as MessageEvent<WorkerResponse>;
    for (const listener of this.messageListeners) {
      listener(event);
    }
  }

  public emitError(message?: string): void {
    const event = (
      message !== undefined ? { message } : {}
    ) as unknown as Event;
    for (const listener of this.errorListeners) {
      listener(event);
    }
  }

  public emitMessageError(): void {
    const event = {} as MessageEvent;
    for (const listener of this.messageErrorListeners) {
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
    const kingsCross = getOfficeHub("kings_cross");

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
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    const req2 = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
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

  it("rejects all pending promises when worker emits error or messageerror events", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const kingsCross = getOfficeHub("kings_cross");

    const initPromise = client.init({ snapshotBaseUrl: "" });
    const isoPromise = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    const explainPromise = client.explainHex({
      h3Index: "89194ad2903ffff",
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxChanges: null,
    });

    port.emitError("Worker script failed to load");

    await expect(initPromise).rejects.toThrow("Worker script failed to load");
    await expect(isoPromise).rejects.toThrow("Worker script failed to load");
    await expect(explainPromise).rejects.toThrow(
      "Worker script failed to load",
    );

    const nextIso = client.computeIsochrone({
      mode: "p50",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 45,
    });
    port.emitMessageError();
    await expect(nextIso).rejects.toThrow(/deserialize/i);
  });

  it("forwards hasBuses on INIT_READY, includeBuses on queries, and notifies onBusesReady listeners", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const kingsCross = getOfficeHub("kings_cross");

    const readyEvents: boolean[] = [];
    const unsubscribe = client.onBusesReady((available) => {
      readyEvents.push(available);
    });

    const initPromise = client.init({
      snapshotBaseUrl: "https://r2.example.test/v1",
    });
    const initMsg = port.sent[0]!;
    expect(initMsg.type).toBe("INIT");
    if (initMsg.type === "INIT") {
      port.emit({
        type: "INIT_READY",
        requestId: initMsg.requestId,
        engineSource: "wasm",
        hasCycles: true,
        hasBuses: true,
        hasCrime: true,
        transitNetwork: {
          lines: { type: "FeatureCollection", features: [] },
          stations: { type: "FeatureCollection", features: [] },
        },
        notice: "Live snapshot",
      });
    }
    await expect(initPromise).resolves.toEqual({
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
      hasCrime: true,
      transitNetwork: {
        lines: { type: "FeatureCollection", features: [] },
        stations: { type: "FeatureCollection", features: [] },
      },
      notice: "Live snapshot",
    });

    port.emit({ type: "BUSES_READY", available: true });
    port.emit({ type: "BUSES_READY", available: false });
    expect(readyEvents).toEqual([true, false]);

    unsubscribe();
    port.emit({ type: "BUSES_READY", available: true });
    expect(readyEvents).toEqual([true, false]);

    void client
      .computeIsochrone({
        mode: "p90",
        trip: "morning",
        pinA: hubToPinInput(kingsCross),
        pinB: null,
        maxCutoffMins: 60,
        includeBuses: false,
      })
      .catch(() => {});
    const isoMsg = port.sent[1]!;
    expect(isoMsg.type).toBe("COMPUTE_ISOCHRONE");
    if (isoMsg.type === "COMPUTE_ISOCHRONE") {
      expect(isoMsg.payload.includeBuses).toBe(false);
    }

    void client
      .explainHex({
        h3Index: "89194ad2903ffff",
        mode: "p90",
        trip: "morning",
        pinA: hubToPinInput(kingsCross),
        pinB: null,
        maxChanges: null,
        includeBuses: false,
      })
      .catch(() => {});
    const explainMsg = port.sent[2]!;
    expect(explainMsg.type).toBe("EXPLAIN_HEX");
    if (explainMsg.type === "EXPLAIN_HEX") {
      expect(explainMsg.includeBuses).toBe(false);
    }

    client.dispose();
  });

  it("rejects a quick trips request when the worker reports an error", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const settled = vi.fn();
    client
      .quickTrips({
        h3Indexes: [],
        places: [],
        accessMode: "walk",
        maxAccessMins: 30,
        includeBuses: true,
      })
      .catch(settled);
    port.emit({ type: "ERROR", requestId: 1, message: "Routing failed" });
    await Promise.resolve();
    expect(settled).toHaveBeenCalledWith(new Error("Routing failed"));
  });

  it("drops prices for old settings when a newer request follows", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const request = {
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("kings_cross")),
      pinB: null,
    } as const;
    const areaTravel = {
      h3Indexes: ["a"],
      travelGbp: Float64Array.of(1),
      upTo: new Set<string>(),
    };
    const old = client.areaTravel(request, { officeDays: 5, railcard: "none", parkingGbp: 8 });
    const latest = client.areaTravel(request, { officeDays: 1, railcard: "none", parkingGbp: 8 });
    await expect(old).rejects.toBeInstanceOf(SupersededRequestError);
    port.emit({ type: "AREA_TRAVEL_RESULT", requestId: 1, areaTravel });
    const settled = vi.fn();
    void latest.then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    port.emit({ type: "AREA_TRAVEL_RESULT", requestId: 2, areaTravel });
    await expect(latest).resolves.toBe(areaTravel);
  });

  it("replays a buffered early isochrone ERROR only after INIT_READY succeeds", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const kingsCross = getOfficeHub("kings_cross");
    const order: string[] = [];

    const initPromise = client.init({
      snapshotBaseUrl: "https://r2.example.test/v1",
    });
    const isoPromise = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    void initPromise.then(() => order.push("init"));
    void isoPromise.catch((err: unknown) =>
      order.push(`iso:${err instanceof Error ? err.message : String(err)}`),
    );

    port.emit({ type: "ERROR", requestId: 2, message: "Isochrone failed" });
    await Promise.resolve();
    expect(order).toEqual([]);

    port.emit({ type: "INIT_READY", requestId: 1, engineSource: "wasm" });
    await expect(initPromise).resolves.toMatchObject({ engineSource: "wasm" });
    await expect(isoPromise).rejects.toThrow("Isochrone failed");
    expect(order).toEqual(["init", "iso:Isochrone failed"]);
  });

  it("discards a buffered early isochrone ERROR with SupersededRequestError when INIT_READY reports failure", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const kingsCross = getOfficeHub("kings_cross");
    const isoSettled = vi.fn();

    const initPromise = client.init({
      snapshotBaseUrl: "https://r2.example.test/v1",
    });
    const isoPromise = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    void isoPromise.catch(isoSettled);

    port.emit({ type: "ERROR", requestId: 2, message: "Isochrone failed" });
    await Promise.resolve();
    expect(isoSettled).not.toHaveBeenCalled();

    port.emit({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "demo",
      failure: "data",
    });
    await expect(initPromise).resolves.toMatchObject({
      engineSource: "demo",
      failure: "data",
    });
    await expect(isoPromise).rejects.toBeInstanceOf(SupersededRequestError);
  });

  it("discards a buffered early isochrone ERROR with SupersededRequestError when INIT fails with ERROR", async () => {
    const port = new FakeWorkerPort();
    const client = new RouterWorkerClient(port);
    const kingsCross = getOfficeHub("kings_cross");
    const isoSettled = vi.fn();

    const initPromise = client.init({
      snapshotBaseUrl: "https://r2.example.test/v1",
    });
    const isoPromise = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    void isoPromise.catch(isoSettled);

    port.emit({ type: "ERROR", requestId: 2, message: "Isochrone failed" });
    await Promise.resolve();
    expect(isoSettled).not.toHaveBeenCalled();

    port.emit({ type: "ERROR", requestId: 1, message: "Init crashed" });
    await expect(initPromise).rejects.toThrow("Init crashed");
    await expect(isoPromise).rejects.toBeInstanceOf(SupersededRequestError);
  });
});
