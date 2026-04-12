import type { Env } from "@handler/shared";

export async function verifyCanvas(env: Env): Promise<void> {
  const url = `${env.CANVAS_API_BASE.replace(/\/+$/, "")}/users/self`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${env.CANVAS_API_TOKEN}` },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Canvas API check failed (${res.status} ${res.statusText}). Verify CANVAS_API_TOKEN and CANVAS_API_BASE.\n${body}`,
    );
  }

  const user = (await res.json()) as { id?: number; name?: string };
  console.log(`        connected as ${user.name ?? "unknown"} (id=${user.id ?? "?"})`);
}
