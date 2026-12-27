import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Blend, CheckCircle2, Droplets, ImagePlus, Moon, RotateCcw, ScanEye, Sun, SunMedium } from "lucide-react";
import { glassDefaults, glassThemes, isGlass, type GlassOptions, type GlassTheme } from "../glass";
import { THEMES, type ThemeId } from "../types";
import { dataUrl } from "../lib/mdhtml";
import { toast } from "./Toast";

export type GlassControls = {
  options: GlassOptions;
  update: (value: GlassOptions) => void;
  preview: () => void;
  done: () => void;
};

export function GlassCards({ theme, pick }: { theme: ThemeId; pick: (id: GlassTheme) => void }) {
  const { t } = useTranslation();
  return <div className="glass-cards">
    {THEMES.map(({ id, label }) => {
      if (!isGlass(id)) return null;
      const skin = glassThemes[id];
      return <button type="button" key={id} aria-pressed={id === theme} onClick={() => pick(id)}>
        <span className="glass-mini" style={{ backgroundImage: `url("${skin.wallpaper}")` }}>
          <img src={skin.preview} alt="" />
        </span>
        <span className="glass-caption">
          {id === "glacier" ? <Sun size={17}/> : <Moon size={17}/>}
          {t(label)}{id === theme && <CheckCircle2 size={19}/>}
        </span>
      </button>;
    })}
  </div>;
}

const sliders = [
  ["transparency", "玻璃透明度", Blend, 10, 65],
  ["blur", "背景模糊", Droplets, 0, 36],
  ["brightness", "背景亮度", SunMedium, 40, 155],
] as const;

async function wallpaper(source: File | string) {
  const name = typeof source === "string" ? source.split("/").pop()! : source.name;
  if (!/\.(png|jpe?g|webp|avif)$/i.test(name)) throw new Error("image");
  const image = new Image();
  image.src = typeof source === "string"
    ? dataUrl(name, await invoke<string>("read_file_b64", { path: source }))
    : URL.createObjectURL(source);
  try {
    await image.decode();
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/jpeg", .88);
    if (!url.startsWith("data:image/")) throw new Error("canvas");
    return { image: url, name };
  } finally {
    if (typeof source !== "string") URL.revokeObjectURL(image.src);
  }
}

export function GlassAppearance({ theme, controls }: { theme: GlassTheme; controls: GlassControls }) {
  const { t } = useTranslation();
  const { options, update } = controls;
  const file = useRef<HTMLInputElement>(null);
  const drop = useRef<HTMLDivElement>(null);
  const revision = useRef(0);
  const [busy, setBusy] = useState(false);
  const skin = glassThemes[theme];

  async function choose(source: File | string) {
    const request = ++revision.current;
    setBusy(true);
    try {
      const picture = await wallpaper(source);
      if (request === revision.current) update({ ...options, ...picture });
    } catch {
      if (request === revision.current) toast(t("无法读取图片，请选择 PNG、JPEG、WebP 或 AVIF 文件"), "error");
    } finally {
      if (request === revision.current) setBusy(false);
    }
  }

  const onDrop = useRef(choose);
  onDrop.current = choose;
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    if (isTauri()) {
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (disposed || payload.type !== "drop" || !payload.paths.length) return;
        const { x, y } = payload.position;
        const target = document.elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio);
        if (drop.current?.contains(target)) void onDrop.current(payload.paths[0]);
      }).then(unlisten => {
        if (disposed) unlisten();
        else stop = unlisten;
      }).catch(() => { /* 文件选择器仍可用 */ });
    }
    return () => { disposed = true; revision.current++; stop?.(); };
  }, []);

  return <>
    <h4>{t("全窗背景")}</h4>
    <div className="glass-wall" ref={drop}
      style={{ backgroundImage: `url("${options.image || skin.wallpaper}")` }}
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault();
        const image = event.dataTransfer.files[0];
        if (image) void choose(image);
      }}>
      <strong>{options.image ? options.name : t(skin.title)}</strong>
      {options.image && <button disabled={busy} onClick={() => update({ ...options, image: undefined, name: undefined })}>{t("恢复默认")}</button>}
      <button disabled={busy} onClick={() => file.current?.click()}><ImagePlus size={16}/>{t("选择图片")}</button>
      <input type="file" ref={file} hidden accept="image/png,image/jpeg,image/webp,image/avif" onChange={event => {
        const image = event.target.files?.[0];
        if (image) void choose(image);
        event.target.value = "";
      }}/>
    </div>
    {sliders.map(([key, label, Icon, min, max]) => (
      <label key={key} className="glass-slider custom-slider-row">
        <Icon size={16}/><span>{t(label)}</span>
        <input type="range" min={min} max={max} disabled={busy} value={options[key]}
          style={{ "--fill": `${100 * (options[key] - min) / (max - min)}%` } as React.CSSProperties}
          onChange={event => update({ ...options, [key]: event.target.valueAsNumber })}/>
        <output>{options[key]}{key === "blur" ? " px" : "%"}</output>
      </label>
    ))}
    <div className="glass-actions">
      <button disabled={busy} className="ghost" onClick={() => update({ ...options, ...glassDefaults })}><RotateCcw size={15}/>{t("重置参数")}</button>
      <button disabled={busy} onClick={controls.preview}><ScanEye size={16}/>{t("预览全窗")}</button>
      <button disabled={busy} className="primary" onClick={controls.done}>{t("完成")}</button>
    </div>
  </>;
}
