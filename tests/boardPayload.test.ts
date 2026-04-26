import { describe, expect, it } from "vitest";
import {
  BOARD_PAYLOAD_LIMITS,
  boardPayloadSchema,
  defaultBoardPayload,
  sanitizeBoardPayloadLinks,
} from "../src/boardPayload.js";

describe("boardPayloadSchema", () => {
  it("accepts minimal valid payload", () => {
    const r = boardPayloadSchema.safeParse(defaultBoardPayload);
    expect(r.success).toBe(true);
  });

  it("rejects oversized id", () => {
    const longId = "x".repeat(BOARD_PAYLOAD_LIMITS.maxIdLen + 2);
    const r = boardPayloadSchema.safeParse({
      ...defaultBoardPayload,
      nodesByDate: {
        "2026-04-24": [{ id: longId, x: 0, y: 0 }],
      },
    });
    expect(r.success).toBe(false);
  });

  it("rejects too many nodesByDate buckets", () => {
    const keys = Array.from({ length: BOARD_PAYLOAD_LIMITS.maxDateKeys + 1 }, (_, i) => {
      const d = new Date(Date.UTC(2020, 0, 1));
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });
    const nodesByDate = Object.fromEntries(
      keys.map((k) => [k, [{ id: "n", x: 0, y: 0 }]]),
    );
    const r = boardPayloadSchema.safeParse({
      ...defaultBoardPayload,
      nodesByDate,
    });
    expect(r.success).toBe(false);
  });
});

describe("sanitizeBoardPayloadLinks", () => {
  it("drops edges whose endpoints are missing for that date", () => {
    const data = boardPayloadSchema.parse({
      ...defaultBoardPayload,
      nodesByDate: {
        "2026-04-24": [{ id: "a", x: 1, y: 2 }],
      },
      linksByDate: {
        "2026-04-24": [
          {
            id: "l1",
            fromNodeId: "a",
            toNodeId: "ghost",
            kind: "spatial" as const,
          },
        ],
      },
    });
    const out = sanitizeBoardPayloadLinks(data);
    expect(out.linksByDate["2026-04-24"]).toEqual([]);
  });
});
