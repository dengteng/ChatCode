import { installPlugin, loadExtensions, type Exts, type MarketPlugin } from "./extensions";

export type ExtensionKind = "skills" | "plugins" | "mcp";
export type ExtensionEntry = {
  name: string;
  desc: string;
  configuredEnabled?: boolean;
  mkt?: string;
  sourceId?: string;
};

export type DiscoverExtensions = (runtime: string, kind: ExtensionKind, cwds: string[]) => Promise<ExtensionEntry[] | null>;

type PluginTarget = MarketPlugin["runtimeTargets"][string];
export type InstallRuntimePlugin = (runtime: string, target: PluginTarget) => Promise<boolean | null>;

type ExtensionAdapter = {
  id: string;
  label: string;
  installPlugin?: (target: PluginTarget, install: InstallRuntimePlugin) => Promise<boolean | null>;
  discover: (kind: ExtensionKind, cwds: string[], discover: DiscoverExtensions) => Promise<ExtensionEntry[] | null>;
};

export const claudeExtensions = {
  label: "Claude Code",
  discover: loadExtensions,
} satisfies { label: string; discover: (cwds: string[]) => Promise<Exts> };

// Claude Code's managed inventory also serves providers routed through its SDK.
// Additional runtimes register their discovery here without changing the settings view.
export const extensionAdapters: ExtensionAdapter[] = [
  {
    id: "codex",
    label: "Codex",
    installPlugin: (target, install) => install("codex", target),
    discover: (kind, cwds, discover) => discover("codex", kind, cwds),
  },
];

export async function installCompatiblePlugin(plugin: MarketPlugin, install: InstallRuntimePlugin) {
  const results: { label: string; status: "installed" | "auth" | "failed" }[] = [];
  try {
    if (!plugin.installed) await installPlugin(plugin.name, plugin.marketplace);
    results.push({ label: claudeExtensions.label, status: "installed" });
  } catch {
    results.push({ label: claudeExtensions.label, status: "failed" });
  }
  for (const [id, target] of Object.entries(plugin.runtimeTargets)) {
    if (id === "claude") continue;
    const adapter = extensionAdapters.find((entry) => entry.id === id);
    const authorized = await adapter?.installPlugin?.(target, install).catch(() => null);
    results.push({
      label: adapter?.label ?? id,
      status: authorized == null ? "failed" : authorized ? "installed" : "auth",
    });
  }
  return results;
}
