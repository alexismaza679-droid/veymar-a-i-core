import "@tanstack/react-start";
import { createFileRoute } from "@tanstack/react-router";
import { convertToModelMessages, streamText, tool, stepCountIs, type UIMessage } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import { buildVeymarSystemPrompt } from "@/lib/ai-gateway";
import { chatErrorMessage, normalizeChatHistory } from "@/lib/chat-history";
import { createClient } from "@supabase/supabase-js";
import { createGatewayChatResponse, executeChatTool, logChatError } from "@/lib/chat-runtime.server";

const bodySchema = z.object({
  messages: z.array(z.object({ id: z.string(), role: z.enum(["user", "assistant", "system"]), parts: z.array(z.unknown()) }).passthrough()).min(1),
  ownerName: z.string().nullable().optional(),
  mode: z.enum(["fast", "pro", "expert", "think", "groq"]).optional(),
  userApiKey: z.string().nullable().optional(),
  userProvider: z.literal("groq").nullable().optional(),
  freeMode: z.boolean().optional(),
});

export const Route = createFileRoute("/api/chat")({
  server: { handlers: {
    POST: async ({ request }: { request: Request }) => {
      try {
        const authHeader = request.headers.get("authorization");
        if (!authHeader?.startsWith("Bearer ")) return new Response("Unauthorized", { status: 401 });
        const token = authHeader.slice(7);
        const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, {
          global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false },
        });
        const { data: claims, error: claimsError } = await supabase.auth.getClaims(token);
        if (claimsError || !claims?.claims?.sub) return new Response("Unauthorized", { status: 401 });
        const userId = claims.claims.sub;
        const parsed = bodySchema.safeParse(await request.json());
        if (!parsed.success) return new Response("Mensaje inválido. Escribe de nuevo tu petición.", { status: 400 });
        const { ownerName, userApiKey, userProvider } = parsed.data;
        const messages = normalizeChatHistory(parsed.data.messages as UIMessage[]);
        if (!messages.length) return new Response("El mensaje está vacío.", { status: 400 });
        const { loadAppConfig, buildToneSuffix } = await import("@/lib/app-config.server");
        const { loadVersions, buildVersionsContext } = await import("@/lib/versions.server");
        const [cfg, versions] = await Promise.all([loadAppConfig(), loadVersions()]);
        const mode = parsed.data.mode ?? cfg.default_mode ?? "fast";
        const freeMode = parsed.data.freeMode ?? cfg.free_mode_default ?? false;
        const system = buildVeymarSystemPrompt({ now: new Date(), ownerName, mode }) + buildToneSuffix(cfg) + buildVersionsContext(versions);
        const persist = async (message: UIMessage) => {
          const { error } = await supabase.from("messages").insert({ user_id: userId, role: message.role, content: message as unknown as Record<string, unknown> });
          if (error) console.error("[VEYMAR] persist failed", { code: error.code });
        };
        const lastUser = [...messages].reverse().find((message) => message.role === "user");
        if (lastUser) await persist(lastUser);
        // Groq is opt-in: a stale server/user key must never hijack every mode.
        if (mode !== "groq") return await createGatewayChatResponse({ messages, system, mode, freeMode, persist });
        const groqKey = userProvider === "groq" && userApiKey ? userApiKey.trim() : process.env.GROQ_API_KEY;
        if (!groqKey) return new Response(chatErrorMessage(new Error("Invalid API Key")), { status: 503 });
        const history = messages.slice(-8).map((message, index, all) => ({ ...message,
          parts: message.parts.map((part) => {
            if (part.type === "file") return { type: "text" as const, text: `[Adjunto: ${part.filename ?? part.mediaType}. Groq no puede analizar este archivo; usa Pro o Experto.]` };
            if (part.type.startsWith("tool-")) return { type: "text" as const, text: "[Herramienta utilizada anteriormente]" };
            return part;
          }),
        }));
        const groq = createOpenAICompatible({ name: "groq", baseURL: "https://api.groq.com/openai/v1", headers: { Authorization: `Bearer ${groqKey}` } });
        let failed = false;
        const result = streamText({ model: groq("llama-3.3-70b-versatile"), system,
          messages: await convertToModelMessages(history), stopWhen: stepCountIs(4), maxRetries: 0,
          tools: {
            getCurrentTime: tool({ description: "Consulta la fecha y hora reales.", inputSchema: z.object({ timeZone: z.string().optional() }), execute: (args) => executeChatTool("getCurrentTime", args, freeMode) }),
            generateImage: tool({ description: "Genera una imagen que el usuario solicita, respetando todos sus detalles.", inputSchema: z.object({ prompt: z.string(), aspectRatio: z.string().optional() }), execute: (args) => executeChatTool("generateImage", args, freeMode) }),
          },
          onError: ({ error }) => { failed = true; logChatError(error); },
        });
        return result.toUIMessageStreamResponse({ originalMessages: messages,
          onError: (error) => { failed = true; return chatErrorMessage(error); },
          onFinish: async ({ responseMessage, isAborted }) => {
            if (!failed && !isAborted && normalizeChatHistory([responseMessage]).length) await persist(responseMessage);
          },
        });
      } catch (error) {
        logChatError(error);
        return new Response(chatErrorMessage(error), { status: 502 });
      }
    },
  } },
});
