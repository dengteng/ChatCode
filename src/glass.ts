import glacier from "./assets/glacier.webp";
import glacierPreview from "./assets/glacier-preview.webp";
import violet from "./assets/violet.webp";
import violetPreview from "./assets/violet-preview.webp";
import type { ThemeId } from "./types";

export const glassThemes = {
  glacier: { wallpaper: glacier, preview: glacierPreview, title: "雪岭晨光" },
  violet: { wallpaper: violet, preview: violetPreview, title: "星夜山谷" },
};
export type GlassTheme = keyof typeof glassThemes;
export const isGlass = (theme: ThemeId): theme is GlassTheme => theme === "glacier" || theme === "violet";
export const glassDefaults = { transparency: 35, blur: 6, brightness: 100 };
export type GlassOptions = typeof glassDefaults & { image?: string; name?: string };
export const glassKey = "ChatCode-glass-v1";

export function readGlass(): GlassOptions {
  try {
    const value = JSON.parse(localStorage.getItem(glassKey) || "{}");
    return { ...glassDefaults, ...value };
  } catch {
    return glassDefaults;
  }
}
