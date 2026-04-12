import { Worker } from "bullmq";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, type Env } from "@handler/shared";
import { callSonnetJson } from "../anthropic.js";
import { graphFetch } from "../graph-client.js";
import { extractHtml } from "../html.js";
import { logJob } from "../jobs-log.js";
import {
  QUEUE_INGEST_EMAIL,
  getRedis,
  type IngestEmailJobData,
} from "../queues.js";

// ---------------------------------------------------------------------------
// ingest-email — BullMQ job.
//
// Triggered by the /webhooks/graph endpoint when Microsoft Graph notifies us
// about a new inbox message. For each notification:
//
// 1. Fetch the message from Graph using the `resource` path.
// 2. Pass {sender, subject, body} to Sonnet for classification.
// 3. Route:
//      - low confidence         → discard (logged; Telegram alert wired in a
//                                  later part)
//      - not deadline-relevant  → ignore (logged)
//      - deadline-relevant      → logged for downstream pickup; scheduling +
//                                 calendar writes are not implemented yet
//
// Handler only cares about deadline-relevant content not already in Canvas:
// registrar exam schedules / room assignments, professor emails with date
// changes, UofT admin academic-calendar changes. Everything else is ignored.
// ---------------------------------------------------------------------------

const MAX_BODY_CHARS_TO_SONNET = 8_000;

type EmailCategory =
  | "registrar_exam_schedule"
  | "professor_date_change"
  | "admin_calendar_change"
  | "irrelevant";

type Confidence = "high" | "medium" | "low";

export interface EmailClassification {
  relevant: boolean;
  confidence: Confidence;
  category: EmailCategory;
  summary: string;
  extracted_dates?: Array<{ label: string; iso_date: string }>;
}

interface GraphMessage {
  id: string;
  subject: string | null;
  bodyPreview: string | null;
  body: { contentType: "text" | "html"; content: string } | null;
  from: { emailAddress: { name?: string; address?: string } } | null;
  sender: { emailAddress: { name?: string; address?: string } } | null;
  receivedDateTime: string | null;
}

export function startIngestEmailWorker(env: Env): Worker<IngestEmailJobData> {
  const worker = new Worker<IngestEmailJobData>(
    QUEUE_INGEST_EMAIL,
    async (job) => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_INGEST_EMAIL, "started");
      try {
        await runIngestEmail(env, supabase, job.data);
        await logJob(supabase, QUEUE_INGEST_EMAIL, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_INGEST_EMAIL, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 2 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[ingest-email] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

export async function runIngestEmail(
  env: Env,
  supabase: SupabaseClient,
  data: IngestEmailJobData,
): Promise<void> {
  const message = await fetchMessage(env, data.resource);
  if (!message) {
    console.warn(`[ingest-email] message not found for resource ${data.resource}`);
    return;
  }

  const senderAddress =
    message.from?.emailAddress?.address ??
    message.sender?.emailAddress?.address ??
    "unknown";
  const senderName =
    message.from?.emailAddress?.name ?? message.sender?.emailAddress?.name ?? "";
  const subject = message.subject?.trim() ?? "";
  const bodyText = extractBodyText(message).slice(0, MAX_BODY_CHARS_TO_SONNET);

  const classification = await classifyEmail(env, {
    senderAddress,
    senderName,
    subject,
    body: bodyText,
  });

  // Low confidence → discard. Telegram alert is wired up in a later part;
  // for now, log it so jobs_log captures the drop.
  if (classification.confidence === "low") {
    console.log(
      `[ingest-email] low-confidence email from ${senderAddress} — discarded`,
    );
    await logJob(
      supabase,
      QUEUE_INGEST_EMAIL,
      "success",
      `discarded (low confidence) from=${senderAddress} subject="${subject.slice(0, 120)}"`,
    );
    return;
  }

  // Not deadline-relevant → ignore silently (but log for auditability).
  if (!classification.relevant || classification.category === "irrelevant") {
    console.log(`[ingest-email] ignored email from ${senderAddress} (not relevant)`);
    return;
  }

  // Deadline-relevant. Scheduling/calendar/Telegram wiring lives in later
  // parts of the build; for now we just surface the classification so the
  // downstream job can pick it up once those parts exist.
  console.log(
    `[ingest-email] relevant email: category=${classification.category} from=${senderAddress} summary="${classification.summary.slice(0, 160)}"`,
  );
  await logJob(
    supabase,
    QUEUE_INGEST_EMAIL,
    "success",
    `classified ${classification.category} from=${senderAddress}`,
  );
}

// ---------------------------------------------------------------------------
// Graph message fetch
// ---------------------------------------------------------------------------
async function fetchMessage(env: Env, resource: string): Promise<GraphMessage | null> {
  // Notification resources come through as e.g.
  //   "Users/{userId}/Messages/{messageId}"
  // We want to fetch just the fields we care about.
  const path = resource.startsWith("/") ? resource : `/${resource}`;
  const separator = path.includes("?") ? "&" : "?";
  const select =
    "id,subject,bodyPreview,body,from,sender,receivedDateTime";
  return graphFetch<GraphMessage>(env, `${path}${separator}$select=${select}`, {
    allow404: true,
  });
}

function extractBodyText(message: GraphMessage): string {
  if (message.body?.content) {
    if (message.body.contentType === "html") {
      return extractHtml(message.body.content).text;
    }
    return message.body.content;
  }
  return message.bodyPreview ?? "";
}

// ---------------------------------------------------------------------------
// Sonnet classification
// ---------------------------------------------------------------------------
interface ClassifyInput {
  senderAddress: string;
  senderName: string;
  subject: string;
  body: string;
}

async function classifyEmail(
  env: Env,
  input: ClassifyInput,
): Promise<EmailClassification> {
  const system =
    "You classify emails for a UofT student whose assignments are already tracked via the Canvas API. " +
    "An email is DEADLINE-RELEVANT only if it contains information the Canvas API wouldn't already have: " +
    "(a) registrar_exam_schedule — final/midterm exam schedule, room assignments, time changes from the registrar; " +
    "(b) professor_date_change — professor or TA announcing a date change for a deadline, test, or exam; " +
    "(c) admin_calendar_change — UofT admin announcing an academic-calendar change (reading week shift, term extension, etc.). " +
    "Everything else (course announcements already in Canvas, generic newsletters, club/social emails, receipts, personal) is IRRELEVANT. " +
    'Return ONLY JSON: {"relevant": boolean, "confidence": "high"|"medium"|"low", "category": "registrar_exam_schedule"|"professor_date_change"|"admin_calendar_change"|"irrelevant", "summary": string, "extracted_dates": [{"label": string, "iso_date": string}]}. ' +
    'If you are not confident, use "confidence": "low" and "relevant": false. No prose, no markdown fences.';

  const user =
    `From: ${input.senderName ? `${input.senderName} <${input.senderAddress}>` : input.senderAddress}\n` +
    `Subject: ${input.subject}\n` +
    `\n` +
    `${input.body}`;

  try {
    const parsed = await callSonnetJson<Partial<EmailClassification>>(env, {
      system,
      user,
      maxTokens: 512,
    });
    return normalizeClassification(parsed);
  } catch (err) {
    console.warn(
      "[ingest-email] Sonnet classification failed:",
      err instanceof Error ? err.message : err,
    );
    // Fail-closed: treat as low confidence so we don't accidentally process
    // a misparsed email.
    return {
      relevant: false,
      confidence: "low",
      category: "irrelevant",
      summary: "",
    };
  }
}

function normalizeClassification(
  raw: Partial<EmailClassification> | null | undefined,
): EmailClassification {
  const confidence: Confidence =
    raw?.confidence === "high" || raw?.confidence === "medium" ? raw.confidence : "low";
  const category: EmailCategory =
    raw?.category === "registrar_exam_schedule" ||
    raw?.category === "professor_date_change" ||
    raw?.category === "admin_calendar_change"
      ? raw.category
      : "irrelevant";
  const relevant = raw?.relevant === true && category !== "irrelevant" && confidence !== "low";
  return {
    relevant,
    confidence,
    category,
    summary: typeof raw?.summary === "string" ? raw.summary : "",
    extracted_dates: Array.isArray(raw?.extracted_dates) ? raw.extracted_dates : undefined,
  };
}
