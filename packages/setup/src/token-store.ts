import { createSupabase, encrypt } from "@handler/shared";

export async function storeEncryptedToken(provider: string, token: unknown): Promise<void> {
  const supabase = createSupabase();
  const payload = encrypt(JSON.stringify(token));
  const { error } = await supabase
    .from("oauth_tokens")
    .upsert(
      { provider, encrypted_token: payload, updated_at: new Date().toISOString() },
      { onConflict: "provider" },
    );
  if (error) {
    throw new Error(`Failed to store ${provider} token: ${error.message}`);
  }
}
