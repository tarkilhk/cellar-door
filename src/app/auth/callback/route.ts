import { NextRequest, NextResponse } from "next/server";
import { completeOpenAIOAuth } from "@/lib/ai/openai-oauth";

/**
 * Direct OAuth loopback callback for local / 127.0.0.1 Cellar Door instances.
 *
 * When Cellar Door is accessed at http://127.0.0.1:<port>, OpenAI redirects
 * straight here after Sign in with ChatGPT. We validate the pending PKCE state,
 * exchange the authorization code for tokens, and redirect back to /admin.
 *
 * Remote / Docker deployments accessed via a custom domain use the inline
 * callback-URL paste step in /admin instead.
 */
export async function GET(request: NextRequest) {
  const adminUrl = new URL("/admin", request.url);
  try {
    await completeOpenAIOAuth(request.url);
    adminUrl.searchParams.set("openai_oauth", "connected");
    return NextResponse.redirect(adminUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "OpenAI sign-in failed";
    adminUrl.searchParams.set("openai_oauth_error", msg.slice(0, 200));
    return NextResponse.redirect(adminUrl);
  }
}
