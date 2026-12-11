import { serverCardHook } from "@agntn/tools/toolkit";
import { serverInfo } from "../../../src/server-info.ts";
import { siteTools } from "../utils/archives-mcp";

/** Without this the card shows Docus's two page tools and keeps every archive tool off the record. */
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook("agent-discovery:mcp-server-card", serverCardHook(serverInfo, siteTools()));
});
