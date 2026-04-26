import { z } from "zod";

/** Hard caps — oversized payloads hurt Workers + Neon; tune with product limits. */
export const BOARD_PAYLOAD_LIMITS = {
  maxIdLen: 200,
  maxShortString: 256,
  maxCaptionLen: 4000,
  maxLegacyNodes: 500,
  maxEntries: 4000,
  maxDateKeys: 366 * 5,
  maxNodesPerDay: 400,
  maxLinksPerDay: 2000,
  maxTotalNodes: 12000,
} as const;

const idStr = z.string().min(1).max(BOARD_PAYLOAD_LIMITS.maxIdLen);
const shortStr = z.string().max(BOARD_PAYLOAD_LIMITS.maxShortString);
const captionStr = z.string().max(BOARD_PAYLOAD_LIMITS.maxCaptionLen);

const quickNodeSchema = z
  .object({
    id: idStr,
    x: z.number().finite(),
    y: z.number().finite(),
    iconType: shortStr.optional(),
    tint: shortStr.optional(),
    caption: captionStr.optional(),
    medTimeHint: shortStr.optional(),
    stepNumber: z.number().finite().optional(),
    stepColorCode: shortStr.optional(),
    timeOfDay: shortStr.optional(),
    timeFlexBand: shortStr.optional(),
    coachIntent: shortStr.optional(),
    pickedDate: shortStr.optional(),
    mapLat: z.number().finite().optional(),
    mapLng: z.number().finite().optional(),
    hairPhase: shortStr.optional(),
    durationMinutes: z.number().finite().optional(),
    socialPlatform: shortStr.optional(),
  })
  .passthrough();

const quickEntrySchema = z
  .object({
    id: idStr,
    kind: shortStr,
    title: captionStr,
    detail: captionStr.optional(),
    date: shortStr,
    createdAt: shortStr,
    boardNodeId: idStr.optional(),
  })
  .passthrough();

const quickLinkSchema = z
  .object({
    id: idStr,
    fromNodeId: idStr,
    toNodeId: idStr,
    kind: z.enum(["spatial", "intent"]).optional(),
  })
  .passthrough();

const viewportSchema = z.object({
  w: z.number().finite(),
  h: z.number().finite(),
});

const dateKeySchema = z.string().min(8).max(32);

export const boardPayloadSchema = z
  .object({
    nodes: z.array(quickNodeSchema).max(BOARD_PAYLOAD_LIMITS.maxLegacyNodes),
    nodesByDate: z
      .record(dateKeySchema, z.array(quickNodeSchema).max(BOARD_PAYLOAD_LIMITS.maxNodesPerDay))
      .refine((rec) => Object.keys(rec).length <= BOARD_PAYLOAD_LIMITS.maxDateKeys, {
        message: "Too many dated node buckets",
      }),
    linksByDate: z
      .record(
        dateKeySchema,
        z.array(quickLinkSchema).max(BOARD_PAYLOAD_LIMITS.maxLinksPerDay),
      )
      .refine((rec) => Object.keys(rec).length <= BOARD_PAYLOAD_LIMITS.maxDateKeys, {
        message: "Too many dated link buckets",
      }),
    entries: z.array(quickEntrySchema).max(BOARD_PAYLOAD_LIMITS.maxEntries),
    boardViewportByDate: z
      .record(dateKeySchema, viewportSchema)
      .refine((rec) => Object.keys(rec).length <= BOARD_PAYLOAD_LIMITS.maxDateKeys, {
        message: "Too many viewport buckets",
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    let total = data.nodes.length;
    for (const list of Object.values(data.nodesByDate)) {
      total += list.length;
    }
    if (total > BOARD_PAYLOAD_LIMITS.maxTotalNodes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Too many nodes (${total}; max ${BOARD_PAYLOAD_LIMITS.maxTotalNodes})`,
      });
    }
  });

export type BoardPayloadInput = z.infer<typeof boardPayloadSchema>;

export const defaultBoardPayload: BoardPayloadInput = {
  nodes: [],
  nodesByDate: {},
  linksByDate: {},
  entries: [],
  boardViewportByDate: {},
};

/** Node ids present for a calendar day (dated nodes + legacy `nodes` bucket). */
function nodeIdsForDate(data: BoardPayloadInput, date: string): Set<string> {
  const ids = new Set<string>();
  for (const n of data.nodes) {
    if (n?.id) ids.add(n.id);
  }
  const day = data.nodesByDate[date];
  if (Array.isArray(day)) {
    for (const n of day) {
      if (n?.id) ids.add(n.id);
    }
  }
  return ids;
}

/** Drop link edges whose endpoints are not both present for that date (server-side hygiene). */
export function sanitizeBoardPayloadLinks(data: BoardPayloadInput): BoardPayloadInput {
  const linksByDate: BoardPayloadInput["linksByDate"] = { ...data.linksByDate };
  for (const date of Object.keys(linksByDate)) {
    const ids = nodeIdsForDate(data, date);
    const list = linksByDate[date];
    if (!Array.isArray(list)) continue;
    linksByDate[date] = list.filter(
      (l) =>
        l &&
        ids.has(l.fromNodeId) &&
        ids.has(l.toNodeId) &&
        l.fromNodeId !== l.toNodeId,
    );
  }
  return { ...data, linksByDate };
}
