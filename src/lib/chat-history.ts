import type { UIMessage } from "ai";

// Failed historical replies must not become empty assistant turns or duplicate React keys.
export function normalizeChatHistory(messages: UIMessage[]): UIMessage[] {
  const seen = new Set<string>();
  return messages.filter((m) => m && ["user", "assistant", "system"].includes(m.role) &&
    Array.isArray(m.parts) && m.parts.some((p) =>
      p.type === "text" ? !!p.text.trim() : p.type === "file" ||
        ("state" in p && p.state === "output-available")))
    .map((m, index) => {
      const id = m.id && !seen.has(m.id) ? m.id : `history-${index}-${m.role}`;
      seen.add(id);
      return { ...m, id };
    });
}

export function imageSize(aspectRatio?: string | null): string {
  switch (aspectRatio) {
    case "16:9": return "1792x1008";
    case "9:16": return "1008x1792";
    case "3:4": return "1008x1344";
    case "4:3": return "1344x1008";
    default: return "1024x1024";
  }
}

export function chatErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (lower.includes("invalid api key") || lower.includes("invalid_api_key"))
    return "Groq rechazó la clave configurada. Elige Rápido, Pro o Experto para usar el nuevo núcleo de IA; Groq necesita una clave válida en Personalizar.";
  if (lower.includes("payment") || lower.includes("credits") || lower.includes("402"))
    return "No hay créditos de IA disponibles. El propietario debe añadir créditos para continuar con este modelo.";
  if (lower.includes("rate limit") || lower.includes("429"))
    return "El servicio alcanzó su límite temporal. Conservé tu mensaje; espera un momento antes de reintentar.";
  if (lower.includes("unauthorized") || lower.includes("401"))
    return "Tu sesión o la autorización del servicio no es válida. Vuelve a iniciar sesión y comprueba la configuración.";
  if (lower.includes("permission") || lower.includes("403"))
    return "Este modelo no está autorizado para el proyecto. El propietario debe revisar el acceso a IA.";
  return "No pude completar la respuesta. Tu mensaje sigue aquí; puedes reintentar. Si ya aparece texto, consérvalo.";
}