import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createTauProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createTauProvider());
  return () => {};
}
