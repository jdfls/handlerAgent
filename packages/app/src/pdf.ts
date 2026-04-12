// Lightweight PDF text extraction.
import pdfParse from "pdf-parse";

/**
 * Extract plain text from a PDF buffer. Errors are swallowed into an empty
 * string — failing one PDF should never crash ingest-course.
 */
export async function extractPdfText(buf: Buffer): Promise<string> {
  try {
    const result = await pdfParse(buf);
    return (result.text ?? "").replace(/\s+\n/g, "\n").trim();
  } catch (err) {
    console.warn("[pdf] extraction failed:", err instanceof Error ? err.message : err);
    return "";
  }
}
