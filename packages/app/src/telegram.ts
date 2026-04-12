import type { Env } from "@handler/shared";

/**
 * Send a plain-text message via the Telegram Bot API.
 * Never throws — notification failures must not break jobs.
 */
export async function sendTelegramAlert(env: Env, text: string): Promise<void> {
  try {
    const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "(unreadable)");
      console.error(`[telegram] send failed: ${res.status} ${body}`);
    }
  } catch (err) {
    console.error(
      "[telegram] send error:",
      err instanceof Error ? err.message : err,
    );
  }
}
