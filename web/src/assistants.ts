// SPDX-License-Identifier: MIT

/** Assistants whose memories can be pasted in (MemoryPaste.tsx), by the name their notes carry as `agent`. */
export const ASSISTANT: Record<string, string | undefined> = { chatgpt: "ChatGPT", gemini: "Gemini" };

/** Where a note of an import (`saidBy` "file") came from: a file, or the memory of an assistant. */
export const importedFrom = (agent: string | null | undefined, file: string) => {
  const name = ASSISTANT[agent ?? ""];
  return name ? `from what ${name} remembered` : file;
};
