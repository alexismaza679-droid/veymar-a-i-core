import type { VeymarMode } from "@/components/mode-selector";

export function getActiveModel(mode: VeymarMode, hasGroqKey: boolean): {
  id: string;
  provider: "Groq" | "Lovable";
} {
  if (mode === "groq") {
    return { id: "llama-3.3-70b-versatile", provider: "Groq" };
  }
  // A saved Groq key only applies to the explicitly selected Groq mode.
  return { id: "openai/gpt-6-astra", provider: "Lovable" };
}
