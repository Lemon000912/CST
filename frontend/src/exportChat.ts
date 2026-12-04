import {
  Document,
  ExternalHyperlink,
  Header,
  HeadingLevel,
  HorizontalPositionAlign,
  HorizontalPositionRelativeFrom,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  TextRun,
  TextWrappingType,
  VerticalPositionAlign,
  VerticalPositionRelativeFrom,
} from "docx";
import { LOADING_PDF } from "./loadingCopy";
import type { jsPDF } from "jspdf";
import type { ChatSession, Paper } from "./types";
import { APP_EXPORT_DOC_TITLE, APP_NAME_FULL } from "./branding";
import { APP_EDITION, type AppEdition } from "./edition";
import {
  isMobileBrowser,
  saveBlobForCurrentBrowser,
  type ExportDeliveryResult,
} from "./fileDownload";

export type ExportFormat = "markdown" | "docx" | "pdf" | "json";

const EDITION_WATERMARK_CONFIG: Record<
  AppEdition,
  { brand: string; siteUrl: string; logoPath: string; stripLightBg: boolean }
> = {
  school: {
    brand: "犀材探索",
    siteUrl: "https://syncsee.cstdata.net/",
    logoPath: "/logo.png",
    stripLightBg: false,
  },
  enterprise: {
    brand: "犀材探索",
    siteUrl: "https://syncsee.net/",
    logoPath: "/CST.png",
    stripLightBg: true,
  },
  finance: {
    brand: "数智通",
    siteUrl: "https://fin.szt.ltd/",
    logoPath: "/finance-logo.png",
    stripLightBg: true,
  },
};

const CURRENT_WATERMARK = EDITION_WATERMARK_CONFIG[APP_EDITION];

const WATERMARK_OPACITY = 0.14;
const WATERMARK_ANGLE_RAD = (-26 * Math.PI) / 180;
const WATERMARK_A4_WIDTH_PX = 794;
const WATERMARK_A4_HEIGHT_PX = 1123;
const WATERMARK_RENDER_SCALE = 1.5;

type WatermarkLogoSource = HTMLImageElement | HTMLCanvasElement;
let cachedWatermarkLogoPromise: Promise<WatermarkLogoSource | null> | null = null;

function stripExteriorLightBackground(img: HTMLImageElement): WatermarkLogoSource {
  if (typeof document === "undefined") return img;
  const maxDim = 256;
  const scale = Math.min(1, maxDim / Math.max(1, img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const ctx = off.getContext("2d");
  if (!ctx) return img;
  ctx.drawImage(img, 0, 0, w, h);
  let imgData: ImageData;
  try {
    imgData = ctx.getImageData(0, 0, w, h);
  } catch {
    return img;
  }
  const d = imgData.data;
  const isLight = (idx: number): boolean => {
    const a = d[idx + 3];
    if (a < 20) return true;
    return d[idx] >= 222 && d[idx + 1] >= 215 && d[idx + 2] >= 200;
  };
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  const push = (x: number, y: number) => {
    const p = y * w + x;
    if (visited[p]) return;
    if (!isLight(p * 4)) return;
    visited[p] = 1;
    queue[tail++] = p;
  };
  for (let x = 0; x < w; x++) {
    push(x, 0);
    push(x, h - 1);
  }
  for (let y = 0; y < h; y++) {
    push(0, y);
    push(w - 1, y);
  }
  while (head < tail) {
    const p = queue[head++];
    d[p * 4 + 3] = 0;
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) push(x - 1, y);
    if (x + 1 < w) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y + 1 < h) push(x, y + 1);
  }
  ctx.putImageData(imgData, 0, 0);

  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX) return off;
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const cropped = document.createElement("canvas");
  cropped.width = cw;
  cropped.height = ch;
  const cctx = cropped.getContext("2d");
  if (!cctx) return off;
  cctx.drawImage(off, minX, minY, cw, ch, 0, 0, cw, ch);
  return cropped;
}

function loadWatermarkLogo(): Promise<WatermarkLogoSource | null> {
  if (typeof Image === "undefined") return Promise.resolve(null);
  if (!cachedWatermarkLogoPromise) {
    cachedWatermarkLogoPromise = new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        resolve(CURRENT_WATERMARK.stripLightBg ? stripExteriorLightBackground(img) : img);
      };
      img.onerror = () => resolve(null);
      img.src = CURRENT_WATERMARK.logoPath;
    });
  }
  return cachedWatermarkLogoPromise;
}

/** 生成 A4 全页透明斜铺水印画布（方案一默认样式：14% 透明度、-26° 错位平铺、各版本彩色 Logo + 品牌名） */
async function createA4WatermarkCanvas(): Promise<HTMLCanvasElement | null> {
  if (typeof document === "undefined") return null;
  const width = Math.round(WATERMARK_A4_WIDTH_PX * WATERMARK_RENDER_SCALE);
  const height = Math.round(WATERMARK_A4_HEIGHT_PX * WATERMARK_RENDER_SCALE);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const logoSource = await loadWatermarkLogo();
  const u = width / 680;
  const iconBox = 26 * u;
  let iconW = iconBox;
  let iconH = iconBox;
  if (logoSource) {
    const srcW = logoSource instanceof HTMLImageElement ? logoSource.naturalWidth : logoSource.width;
    const srcH = logoSource instanceof HTMLImageElement ? logoSource.naturalHeight : logoSource.height;
    if (srcW > 0 && srcH > 0) {
      const aspect = srcW / srcH;
      if (aspect >= 1) {
        iconW = iconBox;
        iconH = iconBox / aspect;
      } else {
        iconH = iconBox;
        iconW = iconBox * aspect;
      }
    }
  }
  const fontSize = Math.round(16 * u);
  const gap = 6 * u;
  const stepX = 215 * u;
  const stepY = 105 * u;

  ctx.save();
  ctx.globalAlpha = WATERMARK_OPACITY;
  ctx.translate(width / 2, height / 2);
  ctx.rotate(WATERMARK_ANGLE_RAD);
  ctx.font = `700 ${fontSize}px "Microsoft YaHei", "PingFang SC", "Segoe UI", system-ui, sans-serif`;
  ctx.fillStyle = "#1e3a5f";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  const textWidth = ctx.measureText(CURRENT_WATERMARK.brand).width;
  const totalW = (logoSource ? iconW + gap : 0) + textWidth;
  const diag = Math.hypot(width, height);

  let row = 0;
  for (let y = -diag; y <= diag; y += stepY) {
    const offset = (row % 2) * (stepX / 2);
    for (let x = -diag; x <= diag; x += stepX) {
      const startX = x + offset - totalW / 2;
      if (logoSource) {
        ctx.drawImage(logoSource, startX, y - iconH / 2, iconW, iconH);
      }
      ctx.fillText(CURRENT_WATERMARK.brand, startX + (logoSource ? iconW + gap : 0), y + u);
    }
    row++;
  }
  ctx.restore();
  return canvas;
}

async function canvasToPngUint8Array(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (blob) {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const dataUrl = canvas.toDataURL("image/png");
  const base64 = dataUrl.split(",")[1] || "";
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function createEditionDocxWatermarkHeader(): Promise<Header | undefined> {
  const wmCanvas = await createA4WatermarkCanvas();
  if (!wmCanvas) return undefined;
  const pngBytes = await canvasToPngUint8Array(wmCanvas);
  return new Header({
    children: [
      new Paragraph({
        spacing: { before: 0, after: 0 },
        children: [
          new ImageRun({
            type: "png",
            data: pngBytes,
            transformation: {
              width: WATERMARK_A4_WIDTH_PX,
              height: WATERMARK_A4_HEIGHT_PX,
            },
            floating: {
              horizontalPosition: {
                relative: HorizontalPositionRelativeFrom.PAGE,
                align: HorizontalPositionAlign.CENTER,
              },
              verticalPosition: {
                relative: VerticalPositionRelativeFrom.PAGE,
                align: VerticalPositionAlign.CENTER,
              },
              behindDocument: true,
              allowOverlap: true,
              lockAnchor: true,
              wrap: {
                type: TextWrappingType.NONE,
              },
            },
          }),
        ],
      }),
    ],
  });
}

/** 解析 1-based 闭区间 [start1, end1]，非法时返回 null */
export function parseMessageRange1Based(
  messageCount: number,
  startStr: string,
  endStr: string,
): { start1: number; end1: number } | null {
  const n = Math.max(0, Math.floor(messageCount));
  if (n === 0) return { start1: 1, end1: 0 };
  let a = Math.floor(Number(String(startStr).trim()));
  let b = Math.floor(Number(String(endStr).trim()));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  a = Math.max(1, Math.min(n, a));
  b = Math.max(1, Math.min(n, b));
  if (a > b) [a, b] = [b, a];
  return { start1: a, end1: b };
}

/** 仅截取消息列表（浅拷贝会话）；标题在非标全量时加后缀便于辨认 */
export function sliceSessionMessages(s: ChatSession, start1: number, end1: number): ChatSession {
  const n = s.messages.length;
  if (n === 0) return { ...s, messages: [] };
  let a = Math.floor(start1);
  let b = Math.floor(end1);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { ...s, messages: [...s.messages] };
  a = Math.max(1, Math.min(n, a));
  b = Math.max(1, Math.min(n, b));
  if (a > b) [a, b] = [b, a];
  const slice = s.messages.slice(a - 1, b);
  const full = a === 1 && b === n;
  return {
    ...s,
    messages: slice,
    title: full ? s.title : `${s.title}（导出第 ${a}–${b} 条）`,
  };
}

/** 按勾选的消息 id 导出（保持会话内时间序）；ids 含全部消息时视为整会话 */
export function filterSessionMessagesByIdSet(s: ChatSession, ids: ReadonlySet<string>): ChatSession {
  const slice = s.messages.filter((m) => ids.has(m.id));
  const full = slice.length === s.messages.length;
  return {
    ...s,
    messages: slice,
    title: full ? s.title : `${s.title}（已选 ${slice.length} 条）`,
  };
}

function exportStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function mdLine(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/**
 * 导出 Markdown：以标题层级为主（`#` 总标题 → `##` 会话 → `###` 角色/会话信息 → `####` 小节）。
 */
export function sessionsToMarkdown(sessions: ChatSession[]): string {
  const parts: string[] = [];
  parts.push(`# ${APP_NAME_FULL} · 聊天记录导出`);
  parts.push("");
  parts.push(`## 导出信息`);
  parts.push("");
  parts.push(`- **导出时间**：${new Date().toLocaleString("zh-CN")}`);
  parts.push(`- **会话数量**：${sessions.length}`);
  parts.push(`- **说明**：若会话标题含「导出第」「已选」等，表示为部分消息导出。`);
  parts.push("");
  parts.push("---");
  parts.push("");

  for (const s of sessions) {
    parts.push(`## ${s.title}`);
    parts.push("");
    parts.push(`### 会话信息`);
    parts.push("");
    parts.push(`- **会话 ID**：\`${s.id}\``);
    parts.push(`- **更新时间**：${new Date(s.updatedAt).toLocaleString("zh-CN")}`);
    parts.push("");
    if (!s.messages.length) {
      parts.push("*（本会话无消息）*");
      parts.push("");
      parts.push("---");
      parts.push("");
      continue;
    }
    for (const m of s.messages) {
      parts.push(m.role === "user" ? "### 用户" : "### 助手");
      parts.push("");
      if (m.content?.trim()) {
        parts.push(m.content.trim());
        parts.push("");
      }
      if (m.error) {
        parts.push("*本条为错误回复。*");
        parts.push("");
      }
      if (m.role === "assistant" && m.meta?.personaLabel) {
        parts.push(`> 检索时身份（Skill）：${mdLine(m.meta.personaLabel)}`);
        parts.push("");
      }
      if (m.meta?.synthesis?.trim() || (m.meta?.synthesisPlan && typeof m.meta.synthesisPlan === "object")) {
        parts.push("#### 结论与方案（据摘录）");
        parts.push("");
        if (m.meta.synthesis?.trim()) {
          parts.push(m.meta.synthesis.trim());
          parts.push("");
        }
        if (m.meta.synthesisPlan && typeof m.meta.synthesisPlan === "object") {
          parts.push("##### 结构化方案（synthesisPlan，与接口 JSON 字段一致）");
          parts.push("");
          parts.push("```json");
          parts.push(JSON.stringify(m.meta.synthesisPlan, null, 2));
          parts.push("```");
          parts.push("");
        }
        if (m.meta.synthesisPlanNote) {
          parts.push(`*synthesisPlanNote*：\`${mdLine(String(m.meta.synthesisPlanNote))}\``);
          parts.push("");
        }
      }
      {
        const ch = m.meta;
        const hasCh =
          ch &&
          (ch.rewriteNote ||
            (ch.sourcesUsed && ch.sourcesUsed.length) ||
            ch.channel != null ||
            ch.sort != null ||
            ch.latencyMs != null);
        if (hasCh && ch) {
          parts.push("#### 检索与渠道");
          parts.push("");
          if (ch.rewriteNote) {
            parts.push(`- **改写标记**：${mdLine(String(ch.rewriteNote))}`);
          }
          if (ch.sourcesUsed?.length) {
            parts.push(`- **数据源**：${ch.sourcesUsed.map(mdLine).join("、")}`);
          }
          if (ch.channel != null) {
            parts.push(`- **渠道**：${mdLine(String(ch.channel))}`);
          }
          if (ch.sort != null) {
            parts.push(`- **排序**：${mdLine(String(ch.sort))}`);
          }
          if (ch.latencyMs != null) {
            parts.push(`- **耗时**：${ch.latencyMs} ms`);
          }
          parts.push("");
        }
      }
      if (m.papers?.length) {
        parts.push("#### 文献列表");
        parts.push("");
        let k = 0;
        for (const p of m.papers) {
          k += 1;
          parts.push(`${k}. **${mdLine(p.title)}**`);
          parts.push(`   - 作者：${p.authors.map(mdLine).join("、")}`);
          if (p.published) parts.push(`   - 日期：${p.published.slice(0, 10)}`);
          if (p.source) parts.push(`   - 来源：${mdLine(String(p.source))}`);
          parts.push(`   - [摘要页](${p.absUrl}) · [PDF](${p.pdfUrl})`);
          const sum = (p.summary || "").trim();
          if (sum) {
            const excerpt = sum.replace(/\s+/g, " ").slice(0, 420);
            parts.push(`   - 摘要摘录：${excerpt}${sum.length > 420 ? "…" : ""}`);
          }
          parts.push("");
        }
      }
    }
    parts.push("---");
    parts.push("");
  }
  return parts.join("\n");
}

function sessionsToHtml(sessions: ChatSession[]): string {
  const blocks: string[] = [];
  blocks.push(
    `<div style="font-family:system-ui,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;font-size:17px;line-height:1.7;color:#111;">`,
  );
  const pdfTitleSuffix = ` <span style="font-size:16px;font-weight:400;color:#2563eb;margin-left:8px;">${CURRENT_WATERMARK.siteUrl}</span>`;
  blocks.push(`<h1 style="font-size:28px;margin:0 0 12px;">${APP_EXPORT_DOC_TITLE}${pdfTitleSuffix}</h1>`);
  blocks.push(
    `<p style="font-size:15px;color:#555;margin:0 0 18px;">导出 ${escapeHtml(new Date().toLocaleString("zh-CN"))} · 共 ${sessions.length} 个会话</p>`,
  );

  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (i > 0) blocks.push(`<div style="page-break-before:always;"></div>`);
    blocks.push(`<h2 style="font-size:23px;margin:20px 0 8px;border-bottom:1px solid #ddd;padding-bottom:6px;">${escapeHtml(s.title)}</h2>`);
    blocks.push(
      `<p style="color:#666;font-size:14.5px;margin:0 0 14px;">ID ${escapeHtml(s.id)} · ${escapeHtml(new Date(s.updatedAt).toLocaleString("zh-CN"))}</p>`,
    );
    if (!s.messages.length) {
      blocks.push(`<p style="color:#888;">（无消息）</p>`);
      continue;
    }
    for (const m of s.messages) {
      blocks.push(
        `<h3 style="font-size:19px;margin:18px 0 8px;color:#1d4ed8;">${m.role === "user" ? "用户" : "助手"}</h3>`,
      );
      if (m.content?.trim()) {
        blocks.push(
          `<pre style="white-space:pre-wrap;word-break:break-word;font-family:inherit;margin:0 0 12px;padding:12px 14px;background:#f6f6f6;border-radius:6px;font-size:16.5px;line-height:1.7;">${escapeHtml(m.content.trim())}</pre>`,
        );
      }
      const meta = m.meta;
      if (meta?.synthesis?.trim()) {
        blocks.push(`<p style="font-size:17px;font-weight:600;margin:14px 0 6px;">结论与方案</p>`);
        blocks.push(
          `<pre style="white-space:pre-wrap;word-break:break-word;font-family:inherit;margin:0 0 12px;padding:12px 14px;background:#f0faf6;border-radius:6px;font-size:16.5px;line-height:1.7;">${escapeHtml(meta.synthesis.trim())}</pre>`,
        );
      }
      if (meta?.synthesisPlan && typeof meta.synthesisPlan === "object") {
        blocks.push(`<p style="font-size:17px;font-weight:600;margin:14px 0 6px;">synthesisPlan（JSON）</p>`);
        blocks.push(
          `<pre style="white-space:pre-wrap;word-break:break-word;margin:0 0 12px;padding:12px 14px;background:#f6f6f6;border-radius:6px;font-size:14px;line-height:1.55;">${escapeHtml(JSON.stringify(meta.synthesisPlan, null, 2))}</pre>`,
        );
      }
      if (m.papers?.length) {
        blocks.push(`<p style="font-size:17px;font-weight:600;margin:14px 0 6px;">文献</p><ul style="margin:0;padding-left:22px;">`);
        for (const p of m.papers) {
          blocks.push(`<li style="margin-bottom:10px;">`);
          blocks.push(`<div style="font-weight:600;">${escapeHtml(p.title)}</div>`);
          blocks.push(
            `<div style="font-size:15px;color:#444;">${escapeHtml(p.authors.join(", "))}</div>`,
          );
          blocks.push(
            `<div style="font-size:15px;"><a href="${escapeHtml(p.absUrl)}">摘要</a> · <a href="${escapeHtml(p.pdfUrl)}">PDF</a></div>`,
          );
          blocks.push(`</li>`);
        }
        blocks.push(`</ul>`);
      }
    }
  }
  blocks.push(`</div>`);
  return blocks.join("");
}

function paperParagraphs(p: Paper): Paragraph[] {
  const out: Paragraph[] = [
    new Paragraph({
      children: [new TextRun({ text: p.title, bold: true })],
    }),
    new Paragraph({
      children: [new TextRun({ text: `作者：${p.authors.join("、")}`, size: 20 })],
    }),
  ];
  if (p.published) {
    out.push(
      new Paragraph({
        children: [new TextRun({ text: `日期：${p.published.slice(0, 10)}`, size: 20 })],
      }),
    );
  }
  out.push(
    new Paragraph({
      children: [
        new ExternalHyperlink({
          children: [new TextRun({ text: "摘要页", style: "Hyperlink" })],
          link: p.absUrl,
        }),
        new TextRun({ text: "  ·  ", size: 20 }),
        new ExternalHyperlink({
          children: [new TextRun({ text: "PDF", style: "Hyperlink" })],
          link: p.pdfUrl,
        }),
      ],
    }),
  );
  return out;
}

function sessionToDocxChildren(s: ChatSession): Paragraph[] {
  const blocks: Paragraph[] = [];
  blocks.push(
    new Paragraph({
      text: s.title,
      heading: HeadingLevel.HEADING_1,
    }),
  );
  blocks.push(
    new Paragraph({
      children: [
        new TextRun({
          text: `会话 ${s.id} · ${new Date(s.updatedAt).toLocaleString("zh-CN")}`,
          italics: true,
          size: 18,
        }),
      ],
    }),
  );
  if (!s.messages.length) {
    blocks.push(new Paragraph({ children: [new TextRun("（无消息）")] }));
    return blocks;
  }
  for (const m of s.messages) {
    blocks.push(
      new Paragraph({
        text: m.role === "user" ? "用户" : "助手",
        heading: HeadingLevel.HEADING_2,
      }),
    );
    const body = (m.content || " ").trim() || " ";
    for (const line of body.split(/\n/)) {
      blocks.push(new Paragraph({ children: [new TextRun(line || " ")] }));
    }
    if (m.meta?.synthesis?.trim() || (m.meta?.synthesisPlan && typeof m.meta.synthesisPlan === "object")) {
      blocks.push(
        new Paragraph({
          text: "结论与方案",
          heading: HeadingLevel.HEADING_3,
        }),
      );
      if (m.meta.synthesis?.trim()) {
        for (const line of m.meta.synthesis.trim().split(/\n/)) {
          blocks.push(new Paragraph({ children: [new TextRun(line || " ")] }));
        }
      }
      if (m.meta.synthesisPlan && typeof m.meta.synthesisPlan === "object") {
        blocks.push(
          new Paragraph({
            children: [new TextRun({ text: "synthesisPlan（JSON）：", bold: true })],
          }),
        );
        const jsonStr = JSON.stringify(m.meta.synthesisPlan, null, 2).slice(0, 12000);
        for (const line of jsonStr.split(/\n/)) {
          blocks.push(
            new Paragraph({
              children: [new TextRun({ text: line || " ", font: "Consolas", size: 16 })],
            }),
          );
        }
      }
    }
    if (m.papers?.length) {
      blocks.push(
        new Paragraph({
          text: "文献",
          heading: HeadingLevel.HEADING_3,
        }),
      );
      for (const p of m.papers) {
        blocks.push(...paperParagraphs(p));
        blocks.push(new Paragraph({ text: "" }));
      }
    }
  }
  return blocks;
}

/** 将整幅 canvas 按 A4 内容区宽度等比缩放后纵向切片写入多页 PDF */
function appendCanvasToPdfPaged(
  pdf: jsPDF,
  canvas: HTMLCanvasElement,
  marginMm: number,
  watermarkDataUrl?: string | null,
): void {
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const contentW = pageW - 2 * marginMm;
  const contentH = pageH - 2 * marginMm;
  if (canvas.width < 2 || contentW <= 0 || contentH <= 0) return;

  const fullH_mm = (canvas.height * contentW) / canvas.width;
  const pxPerPage = (contentH / fullH_mm) * canvas.height;

  let yPx = 0;
  let pageNum = 0;
  while (yPx < canvas.height - 0.5) {
    if (pageNum > 0) pdf.addPage();
    const sliceH = Math.min(canvas.height - yPx, Math.max(1, Math.ceil(pxPerPage)));
    const slice = document.createElement("canvas");
    slice.width = canvas.width;
    slice.height = sliceH;
    const ctx = slice.getContext("2d");
    if (!ctx) break;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, slice.width, slice.height);
    ctx.drawImage(canvas, 0, yPx, canvas.width, sliceH, 0, 0, canvas.width, sliceH);
    const dataUrl = slice.toDataURL("image/jpeg", 0.88);
    const sliceH_mm = (sliceH * contentW) / canvas.width;
    pdf.addImage(dataUrl, "JPEG", marginMm, marginMm, contentW, sliceH_mm);
    if (watermarkDataUrl) {
      pdf.addImage(watermarkDataUrl, "PNG", 0, 0, pageW, pageH, "edition-watermark", "FAST");
    }
    yPx += sliceH;
    pageNum++;
    if (pageNum > 500) break;
  }
}

export async function exportSessionsToFile(
  sessions: ChatSession[],
  format: ExportFormat,
): Promise<ExportDeliveryResult | null> {
  if (!sessions.length) return null;
  const stamp = exportStamp();
  const base = `paper-query-${stamp}`;

  if (format === "markdown") {
    const md = sessionsToMarkdown(sessions);
    return saveBlobForCurrentBrowser(
      `${base}.md`,
      new Blob([md], { type: "text/markdown;charset=utf-8" }),
      { textContent: md },
    );
  }
  if (format === "json") {
    const json = JSON.stringify(sessions, null, 2);
    return saveBlobForCurrentBrowser(
      `${base}.json`,
      new Blob([json], { type: "application/json;charset=utf-8" }),
      { textContent: json },
    );
  }
  if (format === "docx") {
    const flat: Paragraph[] = [];
    flat.push(
      new Paragraph({
        heading: HeadingLevel.TITLE,
        children: [
          new TextRun(APP_EXPORT_DOC_TITLE),
          new TextRun({ text: "  " }),
          new ExternalHyperlink({
            link: CURRENT_WATERMARK.siteUrl,
            children: [
              new TextRun({
                text: CURRENT_WATERMARK.siteUrl,
                style: "Hyperlink",
                size: 24,
              }),
            ],
          }),
        ],
      }),
    );
    flat.push(
      new Paragraph({
        children: [
          new TextRun({
            text: `导出时间：${new Date().toLocaleString("zh-CN")}`,
            italics: true,
          }),
        ],
      }),
    );
    for (let i = 0; i < sessions.length; i++) {
      if (i > 0) flat.push(new Paragraph({ children: [new PageBreak()] }));
      flat.push(...sessionToDocxChildren(sessions[i]));
    }
    const watermarkHeader = await createEditionDocxWatermarkHeader();
    const doc = new Document({
      sections: [
        {
          properties: {
            page: {
              size: {
                width: 11906,
                height: 16838,
              },
            },
          },
          headers: watermarkHeader ? { default: watermarkHeader } : undefined,
          children: flat,
        },
      ],
    });
    const blob = await Packer.toBlob(doc);
    return saveBlobForCurrentBrowser(`${base}.docx`, blob);
  }
  if (format === "pdf") {
    const html = sessionsToHtml(sessions);
    const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
      import("html2canvas"),
      import("jspdf"),
    ]);
    const mobile = isMobileBrowser();

    const mask = document.createElement("div");
    mask.style.cssText = [
      "position:fixed",
      "inset:0",
      "background:rgba(0,0,0,0.35)",
      "z-index:2147483647",
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "color:#fff",
      "font-size:16px",
      "font-family:system-ui,sans-serif",
    ].join(";");
    mask.textContent = LOADING_PDF;
    document.body.appendChild(mask);

    const iframe = document.createElement("iframe");
    iframe.title = "pdf-export";
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.cssText = [
      "position:fixed",
      "left:0",
      "top:0",
      "width:820px",
      "height:400px",
      "opacity:0.02",
      "border:0",
      "pointer-events:none",
      "z-index:2147483646",
    ].join(";");
    document.body.appendChild(iframe);

    try {
      const idoc = iframe.contentDocument;
      const iwin = iframe.contentWindow;
      if (!idoc || !iwin) throw new Error("无法创建 PDF 内嵌文档");

      idoc.open();
      idoc.write(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#fff;color:#111;font-family:system-ui,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}
</style></head><body>${html}</body></html>`,
      );
      idoc.close();

      const maxCanvasHeight = mobile ? 12000 : 20000;
      const bodyH = Math.min(maxCanvasHeight, Math.max(400, idoc.body.scrollHeight + 40));
      iframe.style.height = `${bodyH}px`;

      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      await new Promise((r) => setTimeout(r, 120));

      const target = idoc.body;
      const scale = mobile ? 1 : Math.min(2, Math.max(1, iwin.devicePixelRatio || 1));
      const renderTimeoutMs = mobile ? 35_000 : 60_000;
      let timeoutId: number | undefined;
      const canvas = await Promise.race([
        html2canvas(target, {
          scale,
          backgroundColor: "#ffffff",
          useCORS: true,
          allowTaint: true,
          logging: false,
          windowWidth: target.scrollWidth,
          windowHeight: Math.min(maxCanvasHeight, target.scrollHeight),
          height: Math.min(maxCanvasHeight, target.scrollHeight),
          scrollX: 0,
          scrollY: 0,
        }),
        new Promise<never>((_, reject) => {
          timeoutId = window.setTimeout(
            () => reject(new Error("手机端 PDF 渲染超时，请改用 Word 或 Markdown 导出")),
            renderTimeoutMs,
          );
        }),
      ]).finally(() => {
        if (timeoutId != null) window.clearTimeout(timeoutId);
      });

      if (canvas.width < 2 || canvas.height < 2) {
        throw new Error("PDF 渲染失败（画布尺寸异常），请改用 Word 或 Markdown 导出");
      }

      const pdf = new jsPDF({ orientation: "p", unit: "mm", format: "a4", compress: true });
      const wmCanvas = await createA4WatermarkCanvas();
      const watermarkDataUrl = wmCanvas ? wmCanvas.toDataURL("image/png") : null;
      appendCanvasToPdfPaged(pdf, canvas, 10, watermarkDataUrl);
      const pdfBlob = pdf.output("blob");
      return saveBlobForCurrentBrowser(`${base}.pdf`, pdfBlob);
    } finally {
      mask.remove();
      iframe.remove();
    }
  }
  return null;
}
