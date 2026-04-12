import * as cheerio from "cheerio";

export interface HtmlExtract {
  text: string;
  links: string[];
}

/**
 * Strip tags from Canvas-flavoured HTML and return plain text plus all
 * absolute-ish hyperlinks found in anchor tags. Relative URLs are returned
 * as-is; the caller decides whether to resolve them against a base.
 */
export function extractHtml(html: string | null | undefined): HtmlExtract {
  if (!html) return { text: "", links: [] };
  const $ = cheerio.load(html);
  const links = new Set<string>();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (href && href.trim()) links.add(href.trim());
  });
  $("script, style, noscript").remove();
  const text = $.text().replace(/\s+/g, " ").trim();
  return { text, links: Array.from(links) };
}
