import { snapshotArchives } from "@agntn/archives/tool-operations";
import { defineEventHandler, getQuery } from "nuxt/server";
import { archiveRequestAbort } from "../utils/query";

const TTL = 60 * 30;

/** Lists captures through the same executor the MCP server and the agent extensions use. */
export default defineEventHandler(async (event) => {
  const query = getQuery(event);
  const target = requireString(query, "target", LIMITS.target);
  const provider = readString(query, "provider", LIMITS.parameter) ?? "all";
  /** One CDX row per year can hide every HTTPS capture. */
  const scheme = provider === "wayback" && readBoolean(query, "pageScan")
    ? /^https?:\/\//iu.exec(target)?.[0].toLowerCase()
    : undefined;
  const params = {
    target,
    provider,
    ...(scheme ? { collapse: "none", filter: `original:${scheme}.*` } : {}),
    limit: readInt(query, "limit", 1, LIMITS.snapshots) ?? 12,
    order: readString(query, "order", LIMITS.parameter),
    from: readString(query, "from", LIMITS.parameter),
    to: readString(query, "to", LIMITS.parameter),
    collection: readString(query, "collection", LIMITS.parameter),
    user: readString(query, "user", LIMITS.parameter),
    timeout: readInt(query, "timeout", 1_000, LIMITS.timeout) ?? LIMITS.timeout,
    retries: readInt(query, "retries", 0, LIMITS.retries) ?? LIMITS.retries,
  };
  assertReachable(params.provider);
  try {
    return await cachedAnswer(event, "snapshots", params, TTL, async () => {
      const abort = archiveRequestAbort(event);
      try {
        const result = await snapshotArchives(params, abort.signal);
        const response = result.details.response;
        return {
          value: toolAnswer(result, !response.success),
          degraded: hasReachableFailure(response._meta?.errors),
        };
      } finally {
        abort.dispose();
      }
    });
  } catch (error) {
    return toHttpError(error);
  }
});
