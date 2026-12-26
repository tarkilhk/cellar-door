/**
 * Client-safe default AI model identifiers.
 * Kept free of server/SDK imports so admin UI components can display defaults
 * without pulling provider SDKs or Prisma into the browser bundle.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_OPENAI_OAUTH_MODEL = "gpt-5.4-mini";
