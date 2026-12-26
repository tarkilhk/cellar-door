"use client";

import { useState, useEffect, useCallback } from "react";
import { Key, Plus, Trash2, Copy, Check, Lock, Eye, EyeOff, Bot } from "lucide-react";
import { useTier } from "@/hooks/use-tier";
import { useAuth } from "@/components/auth-provider";
import { isSingleUserMode } from "@/lib/single-user";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/custom-toast";
import { UpgradePrompt } from "@/components/tier/upgrade-prompt";
import type { ApiKeyScope } from "@/types/wine";

interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  mcpEnabled: boolean;
  lastUsed: string | null;
  createdAt: string;
}

const SCOPE_LABELS: Record<ApiKeyScope, string> = {
  read: "Read",
  "inventory:write": "Inventory edits",
  "layout:write": "Layout edits",
};

export function ApiKeysCard() {
  const { can } = useTier();
  const { getIdToken } = useAuth();
  const singleUser = isSingleUserMode();

  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [copied, setCopied] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [allowInventoryWrite, setAllowInventoryWrite] = useState(false);
  const [allowLayoutWrite, setAllowLayoutWrite] = useState(false);
  const [enableMcp, setEnableMcp] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  const hasApiAccess = singleUser || can("apiAccess");

  const fetchKeys = useCallback(async () => {
    if (!hasApiAccess) {
      setLoading(false);
      return;
    }
    try {
      const token = singleUser ? null : await getIdToken();
      if (!singleUser && !token) return;
      const { listApiKeys } = await import("@/server/actions/api-keys");
      const result = await listApiKeys(token);
      if ("keys" in result) {
        setKeys(result.keys);
      }
    } catch {
      // Silently fail
    } finally {
      setLoading(false);
    }
  }, [hasApiAccess, singleUser, getIdToken]);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  const handleGenerate = async () => {
    setGenerating(true);
    setNewKey(null);
    setCopied(false);
    setShowKey(false);
    try {
      const token = singleUser ? null : await getIdToken();
      if (!singleUser && !token) return;
      const scopes: ApiKeyScope[] = ["read"];
      if (allowInventoryWrite) scopes.push("inventory:write");
      if (allowLayoutWrite) scopes.push("layout:write");

      const { generateApiKey } = await import("@/server/actions/api-keys");
      const result = await generateApiKey(token, {
        name: keyName || undefined,
        scopes,
        mcpEnabled: enableMcp,
      });
      if ("error" in result) {
        toast.error(result.error);
      } else {
        setNewKey(result.key);
        setShowKey(true);
        setKeyName("");
        setAllowInventoryWrite(false);
        setAllowLayoutWrite(false);
        setEnableMcp(false);
        await fetchKeys();
        toast.success("API key generated");
      }
    } catch {
      toast.error("Failed to generate API key");
    } finally {
      setGenerating(false);
    }
  };

  const handleRevoke = async (keyId: string) => {
    if (
      !window.confirm(
        "Are you sure you want to revoke this API key? Any clients or assistants using it will stop working immediately."
      )
    ) {
      return;
    }
    setRevoking(keyId);
    try {
      const token = singleUser ? null : await getIdToken();
      if (!singleUser && !token) return;
      const { revokeApiKey } = await import("@/server/actions/api-keys");
      const result = await revokeApiKey(token, keyId);
      if (!result.success) {
        toast.error(result.error || "Failed to revoke key");
      } else {
        toast.success("API key revoked");
        await fetchKeys();
      }
    } catch {
      toast.error("Failed to revoke API key");
    } finally {
      setRevoking(null);
    }
  };

  const handleCopy = async () => {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  if (!hasApiAccess) {
    return (
      <Card className="border-dashed border-muted-foreground/25">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Lock className="h-5 w-5 text-muted-foreground" />
            REST API &amp; MCP Access
          </CardTitle>
          <CardDescription>
            Programmatic access to your wine collection, cellar layout, and MCP assistants
          </CardDescription>
        </CardHeader>
        <CardContent>
          <UpgradePrompt
            feature="REST API & MCP Access"
            variant="banner"
            requiredTier="PREMIUM"
          />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Key className="h-5 w-5 text-primary" />
          API &amp; MCP Keys
        </CardTitle>
        <CardDescription>
          Create scoped Bearer tokens for REST API clients and MCP assistants (read-only by default).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* New key reveal */}
        {newKey && (
          <div className="rounded-lg border border-primary/30 bg-primary/5 p-4 space-y-2">
            <p className="text-sm font-semibold text-primary">
              New API key created — copy it now!
            </p>
            <p className="text-xs text-muted-foreground">
              This key will only be shown once. Store it securely.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-xs bg-muted rounded px-3 py-2 font-mono break-all select-all">
                {showKey ? newKey : newKey.slice(0, 11) + "\u2022".repeat(32)}
              </code>
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0"
                onClick={() => setShowKey(!showKey)}
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0 gap-1.5"
                onClick={handleCopy}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-green-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-xs text-muted-foreground"
              onClick={() => setNewKey(null)}
            >
              Dismiss
            </Button>
          </div>
        )}

        {/* Existing keys */}
        {loading ? (
          <div className="text-sm text-muted-foreground">Loading keys...</div>
        ) : keys.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No API keys yet. Generate a read-only or scoped key below.
          </p>
        ) : (
          <div className="space-y-2">
            {keys.map((apiKey) => (
              <div
                key={apiKey.id}
                className="flex items-start justify-between gap-2 rounded-md border px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium truncate">{apiKey.name}</span>
                    <code className="text-xs text-muted-foreground font-mono">
                      {apiKey.prefix}
                    </code>
                    {apiKey.mcpEnabled && (
                      <Badge variant="outline" className="text-[10px] gap-1 py-0">
                        <Bot className="h-2.5 w-2.5" />
                        MCP
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {apiKey.scopes.map((scope) => (
                      <Badge
                        key={scope}
                        variant="secondary"
                        className="text-[10px] font-normal py-0"
                      >
                        {SCOPE_LABELS[scope] ?? scope}
                      </Badge>
                    ))}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Created {new Date(apiKey.createdAt).toLocaleDateString()}
                    {apiKey.lastUsed && (
                      <> &middot; Last used {new Date(apiKey.lastUsed).toLocaleDateString()}</>
                    )}
                  </div>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  className="shrink-0 h-8 px-2"
                  disabled={revoking === apiKey.id}
                  onClick={() => handleRevoke(apiKey.id)}
                  title="Revoke key"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}

        {/* Generate new key */}
        {keys.length < 5 && (
          <div className="space-y-3 rounded-lg border border-border/70 p-3 bg-muted/20">
            <div className="flex flex-col sm:flex-row sm:items-end gap-2">
              <div className="flex-1">
                <label className="text-xs text-muted-foreground mb-1 block">
                  Key name (optional)
                </label>
                <input
                  type="text"
                  value={keyName}
                  onChange={(e) => setKeyName(e.target.value)}
                  placeholder="e.g., Hermes Assistant"
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  maxLength={50}
                />
              </div>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5 shrink-0 h-9"
                disabled={generating}
                onClick={handleGenerate}
              >
                <Plus className="h-3.5 w-3.5" />
                {generating ? "Generating..." : "Generate Key"}
              </Button>
            </div>

            <div className="space-y-1.5 text-xs">
              <p className="font-medium text-muted-foreground">
                Permissions (read-only by default):
              </p>
              <label className="flex items-center gap-2 text-muted-foreground">
                <input type="checkbox" checked disabled className="rounded" />
                <span>Read cellar, bottles, and layout</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowInventoryWrite}
                  onChange={(e) => setAllowInventoryWrite(e.target.checked)}
                  className="rounded border-border"
                />
                <span>Allow inventory edits (add, move, update, consume bottles)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowLayoutWrite}
                  onChange={(e) => setAllowLayoutWrite(e.target.checked)}
                  className="rounded border-border"
                />
                <span>Allow layout edits (walls, zones, sections, shelf names &amp; sizes)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer pt-1 border-t border-border/60">
                <input
                  type="checkbox"
                  checked={enableMcp}
                  onChange={(e) => setEnableMcp(e.target.checked)}
                  className="rounded border-border"
                />
                <span>Enable native MCP assistant endpoint (<code>/api/mcp</code>)</span>
              </label>
            </div>
          </div>
        )}
        {keys.length >= 5 && (
          <p className="text-xs text-muted-foreground">
            Maximum of 5 API keys reached. Revoke an existing key to create a new one.
          </p>
        )}

        {/* API & MCP quick reference */}
        <div className="pt-2 border-t space-y-1.5 text-xs text-muted-foreground">
          <p>
            Authenticate with:{" "}
            <code className="bg-muted px-1.5 py-0.5 rounded text-[11px] font-mono">
              Authorization: Bearer cd_...
            </code>
          </p>
          <p>
            REST endpoints:{" "}
            <code className="bg-muted px-1 py-0.5 rounded text-[11px] font-mono">/api/v1/layout</code>
            {" · "}
            <code className="bg-muted px-1 py-0.5 rounded text-[11px] font-mono">/api/v1/layout/walls</code>
            {" · "}
            <code className="bg-muted px-1 py-0.5 rounded text-[11px] font-mono">/api/v1/layout/sections/:id</code>
            {" · "}
            <code className="bg-muted px-1 py-0.5 rounded text-[11px] font-mono">/api/v1/wines</code>
            {" · "}
            <code className="bg-muted px-1 py-0.5 rounded text-[11px] font-mono">/api/v1/stats</code>
          </p>
          <p>
            MCP Streamable HTTP endpoint (opt-in):{" "}
            <code className="bg-muted px-1 py-0.5 rounded text-[11px] font-mono">/api/mcp</code>
          </p>
          <p className="text-[11px]">
            Verify access:{" "}
            <code className="bg-muted px-1.5 py-0.5 rounded font-mono break-all">
              curl -H &quot;Authorization: Bearer cd_...&quot; /api/v1/layout
            </code>
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
