// MCP-Tooldefinitionen für den Remote-MCP-Endpoint (claude.ai Web-Connector).
//
// Gleiche Tools wie der stdio-Server, aber sie rufen die App-Logik IN-PROCESS
// auf (runPipeline / getMockupLists / renderMockup) — keine HTTP-Selbstaufrufe.
//
// Bild-Input: base64, http(s)-URL ODER Google-Drive-Datei-ID (Service-Account,
// read-only). Jeder Input läuft VOR der Pipeline durch prepDesign() (Pflicht-
// Downscale, sonst sprengt ein 100-MB-PNG den RAM).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getMockupLists, resolveMockupFile } from "./mockups";
import { renderMockup, renderStaticImage } from "./render";
import { runPipeline } from "./pipeline";
import { driveDownload, driveListImages, driveConfigured } from "./drive";
import { prepDesign } from "./imagePrep";
import type { Orientation } from "../types";

// Bild-Input auflösen -> downscaltes JPEG als Buffer.
async function resolveDesign(input: {
  imageBase64?: string;
  imageUrl?: string;
  driveFileId?: string;
}): Promise<Buffer> {
  let raw: Buffer;
  if (input.driveFileId) {
    if (!driveConfigured()) throw new Error("Google Drive nicht konfiguriert (GOOGLE_SERVICE_ACCOUNT_JSON fehlt)");
    raw = await driveDownload(input.driveFileId);
  } else if (input.imageBase64) {
    const m = /^data:.+?;base64,(.+)$/.exec(input.imageBase64);
    raw = Buffer.from(m ? m[1] : input.imageBase64, "base64");
  } else if (input.imageUrl) {
    const r = await fetch(input.imageUrl);
    if (!r.ok) throw new Error(`Bild-URL ${input.imageUrl} -> ${r.status}`);
    raw = Buffer.from(await r.arrayBuffer());
  } else {
    throw new Error("imageBase64, imageUrl oder driveFileId erforderlich");
  }
  return prepDesign(raw);
}

// Google-Flow-Mockups liegen im selben Drive-Ordner wie das Design und heissen
// "<Designname>_mockup1.jpg", "<Designname> mockup 2.png" usw. Alles mit
// "mockup" im Namen ist nie selbst ein Design.
const MOCKUP_RE = /mockup/i;
function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, "").trim().toLowerCase();
}
function isFlowMockupName(name: string): boolean {
  return MOCKUP_RE.test(baseName(name));
}
function flowMockupsFor<T extends { name: string }>(designName: string, files: T[]): T[] {
  const base = baseName(designName);
  return files
    .filter(f => {
      const b = baseName(f.name);
      return b.startsWith(base) && /^[\s_-]*mockup/i.test(b.slice(base.length));
    })
    .sort((a, b) => a.name.localeCompare(b.name, "de", { numeric: true }));
}

async function resolveMockupImages(input: { mockupDriveFileIds?: string[]; mockupUrls?: string[] }): Promise<string[]> {
  const out: string[] = [];
  for (const id of input.mockupDriveFileIds || []) {
    if (!driveConfigured()) throw new Error("Google Drive nicht konfiguriert (GOOGLE_SERVICE_ACCOUNT_JSON fehlt)");
    out.push((await driveDownload(id)).toString("base64"));
  }
  for (const url of input.mockupUrls || []) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Mockup-URL ${url} -> ${r.status}`);
    out.push(Buffer.from(await r.arrayBuffer()).toString("base64"));
  }
  return out;
}

function batchLimit(): number {
  const v = Number(process.env.MCP_BATCH_LIMIT);
  return Number.isFinite(v) && v > 0 ? v : 5;
}

export function buildMcpServer(): McpServer {
  const server = new McpServer({ name: "atelier-faille-upload", version: "1.1.0" });

  server.tool(
    "list_mockups",
    "Listet die alten PSD-Mockup-Vorlagen (vertikal/horizontal). Die Pipeline nutzt sie nur noch mit templateMockups=true; Standard sind Google-Flow-Mockups.",
    {},
    async () => {
      const lists = getMockupLists();
      const summary = {
        vertical: {
          count: lists.vertical.length,
          items: lists.vertical.map(i => `${i.id} ${i.kind}:${i.originalName}`),
        },
        horizontal: {
          count: lists.horizontal.length,
          items: lists.horizontal.map(i => `${i.id} ${i.kind}:${i.originalName}`),
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    }
  );

  server.tool(
    "list_drive_folder",
    "Listet die Bilddateien in einem Google-Drive-Ordner (id + Name). Für Batch-Uploads: zuerst hier die Anzahl prüfen.",
    {
      driveFolderId: z.string().describe("Google-Drive-Ordner-ID"),
    },
    async ({ driveFolderId }) => {
      if (!driveConfigured()) {
        return { isError: true, content: [{ type: "text", text: "Google Drive nicht konfiguriert (GOOGLE_SERVICE_ACCOUNT_JSON fehlt)" }] };
      }
      const files = await driveListImages(driveFolderId);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ count: files.length, files: files.map(f => ({ id: f.id, name: f.name, flowMockup: isFlowMockupName(f.name) })) }, null, 2),
        }],
      };
    }
  );

  server.tool(
    "render_preview",
    "Rendert EINE alte PSD-Mockup-Vorlage mit einem Design (headless, kein Upload). Nur noch für den Notnagel templateMockups=true relevant.",
    {
      orientation: z.enum(["vertical", "horizontal"]),
      mockupId: z.string().describe("id aus list_mockups"),
      imageBase64: z.string().optional(),
      imageUrl: z.string().optional(),
      driveFileId: z.string().optional().describe("Google-Drive-Datei-ID"),
    },
    async ({ orientation, mockupId, imageBase64, imageUrl, driveFileId }) => {
      const designBuf = await resolveDesign({ imageBase64, imageUrl, driveFileId });
      const resolved = resolveMockupFile(orientation as Orientation, mockupId);
      if (!resolved) {
        return { isError: true, content: [{ type: "text", text: `Mockup ${mockupId} nicht gefunden` }] };
      }
      const result = resolved.kind === "psd"
        ? await renderMockup(resolved.path, designBuf)
        : await renderStaticImage(resolved.path);
      return {
        content: [
          {
            type: "text",
            text: `Gerendert (${result.width}x${result.height}, ${(result.buffer.length / 1024).toFixed(0)} KB ${result.mime})`,
          },
          { type: "image", data: result.buffer.toString("base64"), mimeType: result.mime },
        ],
      };
    }
  );

  server.tool(
    "upload_design",
    "Lädt EIN Design headless hoch: legt Printify-Produkte (Leinwand + Gerahmt) an und hängt die Google-Flow-Mockups zu diesem Design an (mockupDriveFileIds/mockupUrls, Reihenfolge = Bildreihenfolge). Die alten PSD-Vorlagen sind aus. dryRun=true legt keine Produkte an. ACHTUNG: ohne dryRun werden echte Produkte erstellt.",
    {
      imageBase64: z.string().optional(),
      imageUrl: z.string().optional(),
      driveFileId: z.string().optional().describe("Google-Drive-Datei-ID"),
      filename: z.string().optional(),
      title: z.string().optional().describe("Produkttitel manuell setzen; überschreibt Gemini (spart den Gemini-Call)"),
      scope: z.enum(["auto", "vertical", "horizontal", "both"]).optional().describe("welche Mockup-Listen (default auto)"),
      publish: z.boolean().optional().describe("zu Shopify publishen (default true)"),
      dryRun: z.boolean().optional().describe("nur rendern, keine Produkte anlegen (default false)"),
      mockupDriveFileIds: z.array(z.string()).optional().describe("Google-Drive-Datei-IDs der fertigen Flow-Mockups zu diesem Design"),
      mockupUrls: z.array(z.string()).optional().describe("http(s)-URLs der fertigen Flow-Mockups zu diesem Design"),
      templateMockups: z.boolean().optional().describe("Notnagel: alte PSD-Vorlagen zusätzlich rendern (default false)"),
    },
    async ({ imageBase64, imageUrl, driveFileId, filename, title, scope, publish, dryRun, mockupDriveFileIds, mockupUrls, templateMockups }) => {
      const designBuf = await resolveDesign({ imageBase64, imageUrl, driveFileId });
      const mockupImages = await resolveMockupImages({ mockupDriveFileIds, mockupUrls });
      const result = await runPipeline({
        mockupImages,
        templateMockups,
        imageBase64: designBuf.toString("base64"),
        filename,
        title,
        scope,
        publish,
        dryRun,
      });
      const trimmed: Record<string, unknown> = { ...result };
      if (typeof result.sampleMockup === "string") {
        trimmed.sampleMockup = `[${result.sampleMockup.length} bytes dataUrl]`;
      }
      return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(trimmed, null, 2) }] };
    }
  );

  server.tool(
    "upload_folder",
    "Batch: lädt bis zu `limit` Designs aus einem Google-Drive-Ordner hoch (Reihenfolge nach Dateiname). Dateien mit \"mockup\" im Namen sind Google-Flow-Mockups und keine Designs; sie werden dem Design zugeordnet, dessen Name davor steht (\"Abendlicht_mockup1.jpg\" gehört zu \"Abendlicht.png\"). Die alten PSD-Vorlagen sind aus. publish default true = direkt live in Shopify. Verarbeitet sequenziell ab `offset`; bei großen Ordnern mehrfach mit steigendem offset aufrufen (jeder Call bleibt im Server-Timeout). ACHTUNG: erstellt echte Live-Produkte.",
    {
      driveFolderId: z.string().describe("Google-Drive-Ordner-ID"),
      limit: z.number().optional().describe(`max. Designs pro Call (default ${batchLimit()})`),
      offset: z.number().optional().describe("wie viele Designs am Anfang überspringen (default 0)"),
      scope: z.enum(["auto", "vertical", "horizontal", "both"]).optional(),
      publish: z.boolean().optional().describe("zu Shopify publishen (default true)"),
      dryRun: z.boolean().optional().describe("nur rendern, keine Produkte (default false)"),
      templateMockups: z.boolean().optional().describe("Notnagel: alte PSD-Vorlagen zusätzlich rendern (default false)"),
    },
    async ({ driveFolderId, limit, offset, scope, publish, dryRun, templateMockups }) => {
      if (!driveConfigured()) {
        return { isError: true, content: [{ type: "text", text: "Google Drive nicht konfiguriert (GOOGLE_SERVICE_ACCOUNT_JSON fehlt)" }] };
      }
      const files = await driveListImages(driveFolderId);
      const mockupFiles = files.filter(f => isFlowMockupName(f.name));
      const all = files.filter(f => !isFlowMockupName(f.name));
      const start = offset && offset > 0 ? offset : 0;
      const lim = limit && limit > 0 ? limit : batchLimit();
      const slice = all.slice(start, start + lim);

      const results: any[] = [];
      for (const f of slice) {
        try {
          const designBuf = await prepDesign(await driveDownload(f.id));
          const mine = flowMockupsFor(f.name, mockupFiles);
          const mockupImages = await resolveMockupImages({ mockupDriveFileIds: mine.map(m => m.id) });
          const r = await runPipeline({
            mockupImages,
            templateMockups,
            imageBase64: designBuf.toString("base64"),
            filename: f.name,
            scope,
            publish,
            dryRun,
          });
          results.push({
            file: f.name,
            ok: r.ok,
            title: r.title,
            flowMockups: mine.map(m => m.name),
            products: r.products.map(p => ({ type: p.type, shopifyProductId: p.shopifyProductId, error: p.error })),
          });
        } catch (e: any) {
          results.push({ file: f.name, ok: false, error: e?.message || String(e) });
        }
      }

      const processedEnd = start + slice.length;
      const remaining = Math.max(0, all.length - processedEnd);
      const summary = {
        folderTotal: all.length,
        processed: slice.length,
        offset: start,
        succeeded: results.filter(r => r.ok).length,
        failed: results.filter(r => !r.ok).length,
        remaining,
        nextOffset: remaining > 0 ? processedEnd : null,
        results,
      };
      return {
        isError: results.length > 0 && results.every(r => !r.ok),
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
      };
    }
  );

  return server;
}
