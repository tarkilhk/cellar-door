"use client";

import { useState, useCallback } from "react";
import {
  CheckCircle2,
  XCircle,
  Loader2,
  RefreshCw,
  LogOut,
  ExternalLink,
  KeyRound,
  AlertTriangle,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { OpenAIOAuthStatus, StartOpenAIOAuthResult } from "@/lib/ai/openai-oauth";

export interface OpenAIOAuthHandlers {
  onStart: (options?: {
    redirectUri?: string;
    forceReconsent?: boolean;
    startFreshRegistration?: boolean;
  }) => Promise<{ error?: string; data?: StartOpenAIOAuthResult }>;
  onComplete: (callbackUrl: string) => Promise<{ error?: string; data?: OpenAIOAuthStatus }>;
  onImport: (jsonPayload: string) => Promise<{ error?: string; data?: OpenAIOAuthStatus }>;
  onRefresh: () => Promise<{ error?: string; data?: OpenAIOAuthStatus }>;
  onDisconnect: (options?: {
    clearClientRegistration?: boolean;
  }) => Promise<{ error?: string; data?: { status: OpenAIOAuthStatus; remoteRevoked: boolean } }>;
}

interface Props {
  status: OpenAIOAuthStatus;
  handlers: OpenAIOAuthHandlers;
  initialMessage?: { kind: "success" | "error"; text: string } | null;
}

function formatExpiry(iso: string | null): string {
  if (!iso) return "Unknown";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "Unknown";
  const diffMin = Math.round((ms - Date.now()) / 60_000);
  if (diffMin <= 0) return "Expired (will refresh on next request)";
  if (diffMin < 60) return `In ${diffMin}m (auto-refreshes)`;
  const hrs = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return `In ${hrs}h ${mins}m (auto-refreshes)`;
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function OpenAIOAuthSection({ status, handlers, initialMessage }: Props) {
  const [starting, setStarting] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [importing, setImporting] = useState(false);

  const [pendingAuthUrl, setPendingAuthUrl] = useState<string | null>(null);
  const [callbackInput, setCallbackInput] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [importJson, setImportJson] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(
    initialMessage ?? null
  );

  const isLocalLoopback =
    typeof window !== "undefined" &&
    window.location.hostname === "127.0.0.1" &&
    window.location.protocol === "http:" &&
    !!window.location.port;

  const handleStart = useCallback(
    async (opts?: { forceReconsent?: boolean; startFreshRegistration?: boolean }) => {
      setStarting(true);
      setFeedback(null);
      try {
        const redirectUri = isLocalLoopback
          ? `http://127.0.0.1:${window.location.port}/auth/callback`
          : undefined;
        const result = await handlers.onStart({
          redirectUri,
          forceReconsent: opts?.forceReconsent,
          startFreshRegistration: opts?.startFreshRegistration,
        });
        if (result.error || !result.data) {
          setFeedback({ kind: "error", text: result.error || "Failed to start OpenAI sign-in." });
          return;
        }
        if (isLocalLoopback) {
          // Local 127.0.0.1 instance — OpenAI redirects straight back to /auth/callback.
          window.location.assign(result.data.authorizeUrl);
          return;
        }
        // Remote / Docker install — open OpenAI in a new tab and let the admin paste the loopback URL.
        setPendingAuthUrl(result.data.authorizeUrl);
        setCallbackInput("");
        window.open(result.data.authorizeUrl, "_blank", "noopener,noreferrer");
      } catch {
        setFeedback({ kind: "error", text: "Failed to start OpenAI sign-in." });
      } finally {
        setStarting(false);
      }
    },
    [handlers, isLocalLoopback]
  );

  const handleComplete = useCallback(async () => {
    if (!callbackInput.trim()) return;
    setCompleting(true);
    setFeedback(null);
    try {
      const result = await handlers.onComplete(callbackInput.trim());
      if (result.error) {
        setFeedback({ kind: "error", text: result.error });
        return;
      }
      setPendingAuthUrl(null);
      setCallbackInput("");
      setFeedback({
        kind: "success",
        text: result.data?.planUsageEnabled
          ? "Connected to ChatGPT. Select 'OpenAI (ChatGPT OAuth)' in any provider slot above."
          : "Signed in, but ChatGPT plan usage was not granted. Click 'Enable plan usage' to authorize.",
      });
    } catch {
      setFeedback({ kind: "error", text: "Failed to complete OpenAI sign-in." });
    } finally {
      setCompleting(false);
    }
  }, [callbackInput, handlers]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setFeedback(null);
    try {
      const result = await handlers.onRefresh();
      if (result.error) {
        setFeedback({ kind: "error", text: result.error });
      } else {
        setFeedback({ kind: "success", text: "Access token refreshed." });
      }
    } catch {
      setFeedback({ kind: "error", text: "Failed to refresh token." });
    } finally {
      setRefreshing(false);
    }
  }, [handlers]);

  const handleDisconnect = useCallback(
    async (clearClientRegistration: boolean) => {
      setDisconnecting(true);
      setFeedback(null);
      try {
        const result = await handlers.onDisconnect({ clearClientRegistration });
        if (result.error) {
          setFeedback({ kind: "error", text: result.error });
          return;
        }
        setPendingAuthUrl(null);
        setCallbackInput("");
        const note = result.data?.remoteRevoked
          ? "Disconnected and revoked session with OpenAI."
          : "Local tokens cleared. Remote revocation was not confirmed — you can also disconnect in ChatGPT Settings.";
        setFeedback({ kind: "success", text: note });
      } catch {
        setFeedback({ kind: "error", text: "Failed to disconnect OpenAI OAuth." });
      } finally {
        setDisconnecting(false);
      }
    },
    [handlers]
  );

  const handleImport = useCallback(async () => {
    if (!importJson.trim()) return;
    setImporting(true);
    setFeedback(null);
    try {
      const result = await handlers.onImport(importJson.trim());
      if (result.error) {
        setFeedback({ kind: "error", text: result.error });
        return;
      }
      setImportJson("");
      setShowImport(false);
      setFeedback({ kind: "success", text: "OpenAI OAuth credentials imported." });
    } catch {
      setFeedback({ kind: "error", text: "Failed to import credentials." });
    } finally {
      setImporting(false);
    }
  }, [handlers, importJson]);

  const busy = starting || completing || refreshing || disconnecting || importing;

  return (
    <div className="space-y-3 rounded-lg border p-4 bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-primary shrink-0" />
          <span className="text-sm font-semibold">OpenAI OAuth (Sign in with ChatGPT)</span>
        </div>
        {status.connected && status.planUsageEnabled && (
          <span className="inline-flex items-center gap-1 rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-700 dark:bg-green-950/60 dark:text-green-400">
            <CheckCircle2 className="h-3 w-3" />
            Plan usage active
          </span>
        )}
        {status.connected && !status.planUsageEnabled && (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
            <AlertTriangle className="h-3 w-3" />
            Plan usage disabled
          </span>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        Use your ChatGPT Plus or Pro plan for text and vision operations via OpenAI&apos;s Responses API.
        Access tokens auto-refresh before expiry and are encrypted at rest.
      </p>

      {/* Connected details */}
      {status.connected && (
        <div className="rounded-md border bg-muted/30 p-3 space-y-2 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
            <div className="flex items-center justify-between sm:justify-start sm:gap-2">
              <span className="text-muted-foreground">Account:</span>
              <span className="font-medium truncate">{status.email || "Connected ChatGPT account"}</span>
            </div>
            <div className="flex items-center justify-between sm:justify-start sm:gap-2">
              <span className="text-muted-foreground">Token expiry:</span>
              <span className="tabular-nums">{formatExpiry(status.expiresAt)}</span>
            </div>
            <div className="flex items-center justify-between sm:justify-start sm:gap-2">
              <span className="text-muted-foreground">Last refreshed:</span>
              <span className="tabular-nums">{formatTimestamp(status.lastRefreshedAt)}</span>
            </div>
            <div className="flex items-center justify-between sm:justify-start sm:gap-2">
              <span className="text-muted-foreground">Usage limits:</span>
              <a
                href="https://chatgpt.com/settings/usage"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                ChatGPT Settings → Usage
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </div>
        </div>
      )}

      {/* Persisted error from background refresh or consent */}
      {status.lastError && !feedback && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <XCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          <span>{status.lastError}</span>
        </div>
      )}

      {/* Action feedback */}
      {feedback && (
        <div
          className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
            feedback.kind === "success"
              ? "border-green-500/40 bg-green-500/5 text-green-700 dark:text-green-400"
              : "border-destructive/40 bg-destructive/5 text-destructive"
          }`}
        >
          {feedback.kind === "success" ? (
            <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          ) : (
            <XCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2">
        {!status.connected && (
          <Button
            type="button"
            size="sm"
            onClick={() => handleStart()}
            disabled={busy}
          >
            {starting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                Starting...
              </>
            ) : (
              "Continue with ChatGPT"
            )}
          </Button>
        )}

        {status.connected && !status.planUsageEnabled && (
          <Button
            type="button"
            size="sm"
            onClick={() => handleStart({ forceReconsent: true })}
            disabled={busy}
          >
            {starting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                Opening...
              </>
            ) : (
              "Enable plan usage"
            )}
          </Button>
        )}

        {status.connected && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleRefresh}
              disabled={busy}
            >
              {refreshing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Refreshing...
                </>
              ) : (
                <>
                  <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                  Refresh Token
                </>
              )}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handleStart()}
              disabled={busy}
            >
              Reconnect
            </Button>

            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => handleDisconnect(false)}
              disabled={busy}
            >
              {disconnecting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Disconnecting...
                </>
              ) : (
                <>
                  <LogOut className="h-3.5 w-3.5 mr-1.5" />
                  Disconnect
                </>
              )}
            </Button>
          </>
        )}

        {!status.connected && status.hasClientId && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => handleStart({ startFreshRegistration: true })}
            disabled={busy}
            className="text-xs"
          >
            Use a different account
          </Button>
        )}

        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setShowImport((v) => !v)}
          disabled={busy}
          className="text-xs ml-auto"
        >
          <Upload className="h-3.5 w-3.5 mr-1.5" />
          {showImport ? "Hide JSON import" : "Import JSON"}
        </Button>
      </div>

      {/* Remote / Docker loopback paste step */}
      {(pendingAuthUrl || (!status.connected && status.pendingActive && !isLocalLoopback)) && (
        <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="openai-callback-url" className="text-xs font-medium">
              Finish sign-in — paste the redirected loopback URL
            </Label>
            {pendingAuthUrl && (
              <a
                href={pendingAuthUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              >
                Open sign-in tab again
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            After approving in ChatGPT, your browser will redirect to{" "}
            <code className="font-mono">http://127.0.0.1:1455/auth/callback?...</code> (the page may
            show a connection error on remote installs — that&apos;s expected). Copy the full URL from
            the address bar and paste it here.
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <Input
              id="openai-callback-url"
              type="text"
              value={callbackInput}
              onChange={(e) => setCallbackInput(e.target.value)}
              placeholder="http://127.0.0.1:1455/auth/callback?code=...&state=...&client_id=oaiapp_..."
              className="h-8 text-xs font-mono flex-1"
              disabled={completing}
            />
            <Button
              type="button"
              size="sm"
              onClick={handleComplete}
              disabled={completing || !callbackInput.trim()}
            >
              {completing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Completing...
                </>
              ) : (
                "Complete Sign-In"
              )}
            </Button>
          </div>
        </div>
      )}

      {/* Optional self-hosted VM credential JSON import */}
      {showImport && (
        <div className="space-y-2 rounded-md border bg-muted/20 p-3">
          <Label htmlFor="openai-import-json" className="text-xs font-medium">
            Import OpenAI OAuth credential JSON (self-hosted VM transfer)
          </Label>
          <p className="text-[11px] text-muted-foreground">
            Paste a credential record containing <code className="font-mono">client_id</code>,{" "}
            <code className="font-mono">access_token</code>, and{" "}
            <code className="font-mono">refresh_token</code>. This server keeps its own host ID.
          </p>
          <Textarea
            id="openai-import-json"
            value={importJson}
            onChange={(e) => setImportJson(e.target.value)}
            placeholder='{"client_id":"oaiapp_...","access_token":"...","refresh_token":"..."}'
            rows={4}
            className="text-xs font-mono"
            disabled={importing}
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setShowImport(false);
                setImportJson("");
              }}
              disabled={importing}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={handleImport}
              disabled={importing || !importJson.trim()}
            >
              {importing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  Importing...
                </>
              ) : (
                "Import Credentials"
              )}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
