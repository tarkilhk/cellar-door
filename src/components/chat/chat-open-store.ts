/**
 * Tiny external store so components outside CellarChat can coordinate overlay
 * visibility without pulling in the chat component graph:
 * - `chatOpen`: hides the bottom-right "Add wine" camera FAB while the chat
 *   panel is open so they don't collide on phones with a 3-button nav bar.
 * - `chatFabSuppressed`: hides the closed chat FAB while a page is in a dense
 *   editing mode (e.g. Cellar Edit Mode) so it doesn't cover right-edge controls
 *   like temperature-zone delete buttons.
 *
 * Deliberately dependency-free (no React imports) for useSyncExternalStore.
 */
let chatOpen = false;
const listeners = new Set<() => void>();

let chatFabSuppressed = false;
const fabListeners = new Set<() => void>();

export function setChatPanelOpen(open: boolean): void {
  if (chatOpen === open) return;
  chatOpen = open;
  listeners.forEach((l) => l());
}

export function subscribeChatPanelOpen(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getChatPanelOpen(): boolean {
  return chatOpen;
}

export function setChatFabSuppressed(suppressed: boolean): void {
  if (chatFabSuppressed === suppressed) return;
  chatFabSuppressed = suppressed;
  fabListeners.forEach((l) => l());
}

export function subscribeChatFabSuppressed(listener: () => void): () => void {
  fabListeners.add(listener);
  return () => fabListeners.delete(listener);
}

export function getChatFabSuppressed(): boolean {
  return chatFabSuppressed;
}
