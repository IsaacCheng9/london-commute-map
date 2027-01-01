import { request } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { acceptsGzip, gzipBuffer, serve } from "./page.mjs";

function fetchRaw(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, headers },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("acceptsGzip", () => {
  it("accepts gzip and x-gzip across case and positive q-values", () => {
    expect(acceptsGzip("gzip")).toBe(true);
    expect(acceptsGzip("GZIP")).toBe(true);
    expect(acceptsGzip("x-gzip")).toBe(true);
    expect(acceptsGzip("X-Gzip")).toBe(true);
    expect(acceptsGzip("gzip, deflate, br, zstd")).toBe(true);
    expect(acceptsGzip("br;q=1.0,gzip;q=0.5")).toBe(true);
    expect(acceptsGzip("br; q=1, x-gzip ; q = 0.001")).toBe(true);
    expect(acceptsGzip("gzip;foo=bar")).toBe(true);
  });

  it("rejects zero q-values, missing codings, and malformed headers", () => {
    expect(acceptsGzip("gzip;q=0")).toBe(false);
    expect(acceptsGzip("gzip ;q=0")).toBe(false);
    expect(acceptsGzip("gzip ;q=0.000")).toBe(false);
    expect(acceptsGzip("x-gzip; q = 0.0")).toBe(false);
    expect(acceptsGzip("gzip;q=0;q=1")).toBe(false);
    expect(acceptsGzip("gzip;q=1;q=0")).toBe(false);
    expect(acceptsGzip("gzip;q=abc")).toBe(false);
    expect(acceptsGzip("gzip;q=")).toBe(false);
    expect(acceptsGzip("gzip;q")).toBe(false);
    expect(acceptsGzip("gzip;q=-0.5")).toBe(false);
    expect(acceptsGzip("gzip;q=1.5")).toBe(false);
    expect(acceptsGzip("br, deflate")).toBe(false);
    expect(acceptsGzip("notgzip")).toBe(false);
    expect(acceptsGzip("")).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });
});

describe("gzipBuffer", () => {
  it("compresses uncompressed buffers and memoizes by buffer identity", () => {
    const raw = Buffer.from("hello london commute map ".repeat(50));
    const first = gzipBuffer(raw);
    const second = gzipBuffer(raw);
    expect(first).toBeInstanceOf(Buffer);
    expect(second).toBe(first);
    expect(gunzipSync(first)).toEqual(raw);
  });

  it("skips buffers that already start with gzip magic bytes", () => {
    const alreadyGzipped = gzipSync(Buffer.from("already compressed"));
    expect(gzipBuffer(alreadyGzipped)).toBeUndefined();
    expect(gzipBuffer(Buffer.from([0x1f, 0x8b]))).toBeUndefined();
    expect(gzipBuffer(Buffer.from([0x1f]))).toBeInstanceOf(Buffer);
    expect(gzipBuffer(Buffer.alloc(0))).toBeInstanceOf(Buffer);
  });
});

describe("serve data compression", () => {
  it("gzips raw data once, honours q=0, and leaves pre-gzipped data raw", async () => {
    const rawGraph = Buffer.from("graph-bytes-".repeat(100));
    const preGzippedPlaces = gzipSync(Buffer.from("places-bytes-".repeat(50)));
    const data = {
      "graph.bin": rawGraph,
      "places.bin": preGzippedPlaces,
    };
    const server = await serve("/nonexistent", async (name) => data[name]);
    try {
      const { port } = server.address();

      const zipped = await fetchRaw(port, "/data/graph.bin", {
        "accept-encoding": "br;q=1.0,gzip;q=0.5",
      });
      expect(zipped.status).toBe(200);
      expect(zipped.headers["content-encoding"]).toBe("gzip");
      expect(Number(zipped.headers["content-length"])).toBe(zipped.body.length);
      expect(gunzipSync(zipped.body)).toEqual(rawGraph);

      const rejected = await fetchRaw(port, "/data/graph.bin", {
        "accept-encoding": "gzip ;q=0.000",
      });
      expect(rejected.status).toBe(200);
      expect(rejected.headers["content-encoding"]).toBeUndefined();
      expect(rejected.body).toEqual(rawGraph);

      const places = await fetchRaw(port, "/data/places.bin", {
        "accept-encoding": "gzip",
      });
      expect(places.status).toBe(200);
      expect(places.headers["content-encoding"]).toBeUndefined();
      expect(places.body).toEqual(preGzippedPlaces);
    } finally {
      server.close();
    }
  });
});
