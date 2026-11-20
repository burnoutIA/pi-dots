// Générer une image (outil generate_image) : seulement si un modèle d'images est réglé
// (DOT_IMAGE_MODEL). Sans lui, rien n'est déclaré au modèle de texte : pas un jeton de plus.
//
// L'appel passe par la passerelle du coffre, au format d'OpenAI (POST <fournisseur>/images/generations,
// image en base64) : le serveur du .dot (Harn, ou tout serveur compatible) charge le modèle d'images
// pour la demande. L'image est rangée dans workspace/images/ et envoyée à la personne (Telegram).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { WORKSPACE, shared } from "./common.ts";
import { log } from "./log.ts";

export const IMAGE_MODEL = process.env.DOT_IMAGE_MODEL ?? "";
const PROVIDER = process.env.DOT_IMAGE_PROVIDER || process.env.DOT_PROVIDER || "";
const VAULT = (process.env.DOT_VAULT ?? "http://dot-vault:8080").replace(/\/$/, "");
const GUIDE = "/opt/dot/defaults/IMAGES.md";
const sees = (model: any) => Array.isArray(model?.input) && model.input.includes("image");

export function images(pi: ExtensionAPI) {
  if (!IMAGE_MODEL || !PROVIDER) return;
  let vision = false;
  pi.on("session_start", (_event: any, ctx: any) => {
    vision = sees(ctx?.model);
  });
  pi.on("model_select", (event: any) => {
    vision = sees(event?.model);
  });
  // Dit en clair : un outil seul dans la liste ne suffit pas toujours (surtout si la conversation a
  // déjà conclu, avant le réglage, qu'il ne savait pas faire d'images).
  pi.on("before_agent_start", (event: any) => {
    event.systemPromptOptions.sections = {
      ...(event.systemPromptOptions.sections ?? {}),
      dot_images: `You can create images: call \`generate_image\` (image model ${IMAGE_MODEL}, loaded only for the request). This holds even if earlier in this conversation you said you could not. Before your first image of a conversation, read ${GUIDE}.`,
    };
  });

  pi.registerTool({
    name: "generate_image",
    label: "generate_image",
    description:
      `Create an image from a description, with the image model ${IMAGE_MODEL}. It is loaded only for this request: ` +
      "it takes from a few seconds to a few minutes. The image is saved in images/ of your working directory and sent to the person.",
    promptSnippet: "generate_image: create an image from a description",
    promptGuidelines: [
      `Before calling generate_image, read ${GUIDE} once in the conversation: how to turn a short request into a good prompt (in English, descriptive sentences), and which size to choose.`,
      "After generate_image, say in one sentence what you made and the choices you made, so the person can correct them; do not describe the file path.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "Detailed description of the image, in English" }),
      width: Type.Optional(Type.Integer({ description: "Width in pixels, multiple of 32 (default 1024)" })),
      height: Type.Optional(Type.Integer({ description: "Height in pixels, multiple of 32 (default 1024)" })),
      negative: Type.Optional(Type.String({ description: "What the image must not contain (ignored by some fast models)" })),
      seed: Type.Optional(Type.Integer({ description: "Same seed and prompt give the same image; omit for a new one" })),
    }),
    async execute(_id: string, args: any, signal?: AbortSignal) {
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: true });
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) return fail("prompt: the description of the image.");
      const size = `${Number(args.width) || 1024}x${Number(args.height) || 1024}`;
      const started = Date.now();
      try {
        const res = await fetch(`${VAULT}/model/${encodeURIComponent(PROVIDER)}/images/generations`, {
          method: "POST",
          // La passerelle remplace ce leurre par la vraie clé du fournisseur.
          headers: { "content-type": "application/json", authorization: "Bearer dot-vault" },
          body: JSON.stringify({ model: IMAGE_MODEL, prompt, size, n: 1, response_format: "b64_json", ...(args.negative ? { negative_prompt: args.negative } : {}), ...(Number.isInteger(args.seed) ? { seed: args.seed } : {}) }),
          signal: AbortSignal.any([AbortSignal.timeout(15 * 60_000), ...(signal ? [signal] : [])]),
        });
        const body: any = await res.json().catch(() => ({}));
        const b64 = body?.data?.[0]?.b64_json;
        if (!res.ok || !b64) {
          const why = body?.error?.message ?? body?.error ?? `${res.status}`;
          log("image.failed", { model: IMAGE_MODEL, status: res.status, error: String(why).slice(0, 300) });
          return fail(`Image not generated: ${why}. ${res.status === 404 ? `Does the server of provider « ${PROVIDER} » serve images (POST /images/generations), and is ${IMAGE_MODEL} one of its image models?` : ""}`);
        }
        const dir = join(WORKSPACE, "images");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}${body.seed !== undefined ? `-${body.seed}` : ""}.png`);
        const bytes = Buffer.from(b64, "base64");
        writeFileSync(file, bytes);
        const seconds = Math.round((Date.now() - started) / 1000);
        log("image.generated", { model: body.model ?? IMAGE_MODEL, size: body.size ?? size, seconds });
        let sent = "";
        try {
          if (shared.sendFile) {
            await shared.sendFile(file);
            sent = " It was sent to the person.";
          }
        } catch (error: any) {
          sent = ` It could not be sent to the person (${String(error?.message ?? error).slice(0, 100)}): use send_file.`;
        }
        const warnings = Array.isArray(body.warnings) && body.warnings.length ? ` Warning from the image server: ${body.warnings.join(" ")}` : "";
        const text = `Image saved to images/${file.split("/").pop()} (${body.size ?? size}, model ${body.model ?? IMAGE_MODEL}${body.seed !== undefined ? `, seed ${body.seed}` : ""}, ${seconds} s).${sent}${warnings}`;
        const image = vision ? [{ type: "image" as const, data: bytes.toString("base64"), mimeType: "image/png" }] : [];
        return { content: [{ type: "text" as const, text }, ...image], details: undefined, isError: false };
      } catch (error: any) {
        log("image.failed", { model: IMAGE_MODEL, error: String(error?.message ?? error).slice(0, 300) });
        return fail(`Image not generated: ${error?.message ?? error}`);
      }
    },
  });
}
