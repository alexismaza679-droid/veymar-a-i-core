import { streamResponse, generateImage, GatewayError, type ResponsesInputItem } from "@lovable.dev/ai-gateway";
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from "ai";
import { z } from "zod";
import { chatErrorMessage, imageSize, normalizeChatHistory } from "./chat-history";
import type { VeymarMode } from "./ai-gateway";

const timeInput = z.object({ timeZone: z.string().nullable().optional() });
const imageInput = z.object({ prompt: z.string().min(1), aspectRatio: z.string().nullable().optional() });

export function logChatError(error: unknown) {
  // Never log request bodies, attachments, headers or provider credentials.
  console.error("[VEYMAR] inference failed", error instanceof GatewayError
    ? { code: error.code, status: error.httpStatus, outcome: error.outcome, ids: error.ids }
    : { name: error instanceof Error ? error.name : "ApplicationError" });
}

export function toResponsesInput(messages: UIMessage[]): ResponsesInputItem[] {
  const out: ResponsesInputItem[] = [];
  const history = normalizeChatHistory(messages).slice(-8);
  for (const [index, message] of history.entries()) {
    if (message.role === "assistant") {
      const text = message.parts.map((part) => part.type === "text" ? part.text :
        part.type.startsWith("tool-") ? "[Herramienta utilizada en un turno anterior]" : "").join("\n");
      if (text.trim()) out.push({ role: "assistant", content: text });
      continue;
    }
    const content: ({ type: "input_text"; text: string } |
      { type: "input_image"; image_url: string; detail: "auto" } |
      { type: "input_file"; file_data: string; filename: string })[] = [];
    for (const part of message.parts) {
      if (part.type === "text" && part.text.trim()) content.push({ type: "input_text", text: part.text });
      if (part.type !== "file") continue;
      if (index !== history.length - 1) {
        content.push({ type: "input_text", text: `[Adjunto anterior: ${part.filename ?? part.mediaType}]` });
      } else if (part.mediaType.startsWith("image/")) {
        content.push({ type: "input_image", image_url: part.url, detail: "auto" });
      } else if (part.mediaType === "application/pdf") {
        content.push({ type: "input_file", file_data: part.url, filename: part.filename ?? "documento.pdf" });
      } else {
        throw new Error("Este modelo no analiza audio directamente. Usa Studio para música o envía una transcripción.");
      }
    }
    if (content.length) out.push({ role: message.role, content });
  }
  return out;
}

export async function executeChatTool(name: string, input: unknown, freeMode: boolean): Promise<Record<string, unknown>> {
  if (name === "getCurrentTime") {
    const { timeZone } = timeInput.parse(input);
    const now = new Date();
    let zone = timeZone || "UTC";
    let formatted: string;
    try {
      formatted = new Intl.DateTimeFormat("es-ES", { dateStyle: "full", timeStyle: "medium", timeZone: zone }).format(now);
    } catch {
      zone = "UTC";
      formatted = now.toUTCString();
    }
    return { iso: now.toISOString(), formatted, timeZone: zone };
  }
  if (name !== "generateImage") throw new Error("Herramienta no disponible");
  const { prompt, aspectRatio } = imageInput.parse(input);
  if (freeMode) {
    // A constructed public URL is not proof that an image was generated.
    return { ok: false, error: "El generador gratuito anterior no garantiza imágenes. Desactiva Imágenes gratis en Personalizar para usar GPT Image 2.5 Sunburst (consume créditos)." };
  }
  const image = await generateImage({
    model: "openai/gpt-image-2.5-sunburst",
    prompt: `${prompt}\nRespeta exactamente los sujetos, cantidades, colores, texto y estilo solicitados. No agregues elementos no pedidos. Composición cuidada y detalles nítidos.`,
    size: imageSize(aspectRatio), quality: "high", n: 1, output_format: "webp",
  });
  const item = image.data?.[0];
  const imageUrl = item?.b64_json ? `data:image/webp;base64,${item.b64_json}` : item?.url;
  if (!imageUrl) throw new Error("El servicio no devolvió una imagen");
  return { ok: true, imageUrl, prompt, model: "openai/gpt-image-2.5-sunburst" };
}

export async function createGatewayChatResponse({ messages, system, mode, freeMode, persist }: {
  messages: UIMessage[]; system: string; mode: VeymarMode; freeMode: boolean;
  persist: (message: UIMessage) => Promise<void>;
}) {
  const input = toResponsesInput(messages);
  const tools = [
    { type: "function" as const, name: "getCurrentTime", description: "Consulta la fecha y hora reales actuales; usar cuando se pide la hora o fecha.", strict: true,
      parameters: { type: "object", properties: { timeZone: { type: ["string", "null"] } }, required: ["timeZone"], additionalProperties: false } },
    { type: "function" as const, name: "generateImage", description: "Genera una imagen cuando el usuario lo solicita. Conserva todos sus detalles explícitos.", strict: true,
      parameters: { type: "object", properties: { prompt: { type: "string" }, aspectRatio: { type: ["string", "null"] } }, required: ["prompt", "aspectRatio"], additionalProperties: false } },
  ];
  let completed = false;
  const stream = createUIMessageStream({
    originalMessages: messages,
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageId: crypto.randomUUID() });
      const executed = new Map<string, Record<string, unknown>>();
      for (let step = 0; step < 4; step++) {
        writer.write({ type: "start-step" });
        const textId = `text-${step}`;
        let hasText = false;
        let finished = false;
        let refused = false;
        const calls: { name: string; arguments: string; call_id: string }[] = [];
        const response = await streamResponse({ model: "openai/gpt-6-astra", instructions: system,
          input, tools, parallel_tool_calls: false,
          reasoning: { effort: mode === "think" || mode === "expert" ? "high" : "low" },
        });
        for await (const event of response) {
          if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
            if (!hasText) { writer.write({ type: "text-start", id: textId }); hasText = true; }
            if (event.type === "response.refusal.delta") refused = true;
            writer.write({ type: "text-delta", id: textId, delta: event.delta });
          } else if (event.type === "response.output_item.done" && event.item.type === "function_call") {
            calls.push(event.item);
          } else if (event.type === "response.completed") {
            finished = true;
          } else if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") {
            throw new Error("El servicio no pudo completar la respuesta");
          }
        }
        if (hasText) writer.write({ type: "text-end", id: textId });
        if (!finished) throw new Error("La transmisión terminó sin confirmar la respuesta");
        if (refused || calls.length === 0) {
          if (!hasText) throw new Error("El modelo devolvió una respuesta vacía");
          writer.write({ type: "finish-step" });
          completed = true;
          writer.write({ type: "finish", finishReason: "stop" });
          return;
        }
        for (const call of calls) {
          const args: unknown = JSON.parse(call.arguments);
          writer.write({ type: "tool-input-available", toolName: call.name, toolCallId: call.call_id, input: args });
          const key = `${call.name}:${call.arguments}`;
          const output = executed.get(key) ?? await executeChatTool(call.name, args, freeMode);
          executed.set(key, output);
          writer.write({ type: "tool-output-available", toolCallId: call.call_id, output });
          input.push({ type: "function_call", name: call.name, arguments: call.arguments, call_id: call.call_id });
          // Do not send generated image bytes back into the next model request.
          const summary = { ...output };
          if (summary.imageUrl) summary.imageUrl = "[Imagen entregada al usuario]";
          input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(summary) });
        }
        writer.write({ type: "finish-step" });
      }
      throw new Error("Demasiados pasos de herramientas; solicita una tarea a la vez");
    },
    onError: (error) => { logChatError(error); return chatErrorMessage(error); },
    onFinish: async ({ responseMessage, isAborted }) => {
      if (completed && !isAborted && normalizeChatHistory([responseMessage]).length) await persist(responseMessage);
    },
  });
  return createUIMessageStreamResponse({ stream, headers: { "Cache-Control": "no-store", "X-Veymar-Model": "openai/gpt-6-astra" } });
}
