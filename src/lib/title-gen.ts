/** Name a new chat from its first question without waiting on a provider. */
export function titleFromQuestion(question: string): string {
  const words = question
    .trim()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);

  if (words.length === 0) return "New chat";
  return Array.from(words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" "))
    .slice(0, 60)
    .join("");
}
