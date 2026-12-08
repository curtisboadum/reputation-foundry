import type { Config } from "./config.ts";
import { lintReply } from "./policy.ts";
import type { ReviewRow } from "./types.ts";

const POSITIVE: Record<string, number> = {
  excellent: 2,
  amazing: 2,
  fantastic: 2,
  brilliant: 2,
  great: 1.4,
  good: 1,
  happy: 1.2,
  helpful: 1.2,
  friendly: 1.2,
  professional: 1.1,
  quick: 0.8,
  fast: 0.8,
  clean: 0.8,
  recommend: 1.2,
  impressed: 1.5,
  perfect: 1.8,
  lovely: 1.1,
  smooth: 0.9,
  honest: 1,
  reliable: 1.1,
  thorough: 1,
  polite: 1,
  responsive: 1,
};

const NEGATIVE: Record<string, number> = {
  terrible: -2,
  awful: -2,
  horrible: -2,
  disgusting: -2,
  worst: -2,
  bad: -1,
  poor: -1.2,
  slow: -0.9,
  late: -0.9,
  rude: -1.5,
  unprofessional: -1.5,
  dirty: -1.2,
  expensive: -0.8,
  overpriced: -1.2,
  broken: -1.2,
  damaged: -1.2,
  ignored: -1.3,
  waiting: -0.7,
  waited: -0.7,
  refund: -1,
  complaint: -1,
  scam: -2,
  liar: -2,
  never: -0.6,
  disappointing: -1.3,
  disappointed: -1.3,
  unacceptable: -1.7,
  careless: -1.3,
  messy: -1,
};

const NEGATORS = new Set(["not", "no", "never", "hardly", "barely", "isn't", "wasn't", "didn't", "don't", "very"]);

export type Sentiment = { label: "positive" | "neutral" | "negative"; score: number };

export function scoreSentiment(text: string, rating = 3): Sentiment {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  let total = 0;
  let hits = 0;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const value = POSITIVE[word] ?? NEGATIVE[word];
    if (value === undefined) continue;
    hits += 1;
    const previous = words.slice(Math.max(0, i - 3), i);
    const negated = previous.some((w) => NEGATORS.has(w));
    total += negated ? -value * 0.8 : value;
  }
  const lexical = hits === 0 ? 0 : Math.max(-1, Math.min(1, total / Math.max(3, hits * 1.5)));
  const prior = Math.max(-1, Math.min(1, (rating - 3) / 2));
  const score = Math.max(-1, Math.min(1, lexical * 0.6 + prior * 0.4));
  const label = score > 0.15 ? "positive" : score < -0.15 ? "negative" : "neutral";
  return { label, score: Number(score.toFixed(3)) };
}

export const TOPICS: Record<string, RegExp> = {
  wait_time: /\b(wait|waited|waiting|late|delay|delayed|on time|arrival|arrived)\b/i,
  price: /\b(price|pricing|cost|expensive|cheap|quote|invoice|bill|overpriced|value)\b/i,
  communication: /\b(call|phone|email|text|message|contact|communicat|update|informed|response|responded)\b/i,
  quality: /\b(quality|workmanship|finish|repair|fixed|broken|damaged|install|result)\b/i,
  cleanliness: /\b(clean|mess|dirty|dust|tidy|rubbish|debris)\b/i,
  staff: /\b(staff|team|technician|installer|plumber|electrician|reception|manager|friendly|rude)\b/i,
  booking: /\b(book|booking|appointment|schedule|reschedule|cancel)\b/i,
  parking: /\b(parking|park|access|location|directions)\b/i,
  safety: /\b(safe|safety|danger|hazard|injur|exposed|gas leak|electrical shock)\b/i,
};

export function extractTopics(text: string): string[] {
  const found: string[] = [];
  for (const [topic, pattern] of Object.entries(TOPICS)) {
    if (pattern.test(text)) found.push(topic);
  }
  return found.length > 0 ? found : ["other"];
}

export const URGENT =
  /\b(injur|injur(y|ed)|hurt|hospital|ambulance|danger|unsafe|gas leak|electrical shock|fire|lawyer|solicitor|legal action|ombudsman|scam|fraud|police|child|harass)\b/i;

export type DraftContext = {
  businessName: string;
  locationName: string;
  reviewerName: string | null;
  signature: string;
  config: Config;
};

function firstNameOf(name: string | null): string {
  return (name ?? "").trim().split(/\s+/)[0] ?? "";
}

export function templateReply(review: Pick<ReviewRow, "rating" | "comment" | "reviewer_name">, ctx: DraftContext): string {
  const name = firstNameOf(review.reviewer_name);
  const greeting = name ? `Hi ${name},` : "Hi there,";
  const business = ctx.businessName;
  const rating = review.rating;

  if (rating >= 4) {
    return [
      `${greeting} thank you for taking the time to review ${business}.`,
      `We are glad the experience was a good one, and the team will appreciate your feedback.`,
      `If there is anything we can do better next time, we are always happy to hear it.`,
      ctx.signature || `— The ${business} team`,
    ].join(" ");
  }

  if (rating === 3) {
    return [
      `${greeting} thank you for the feedback, and for being honest about what could have been better.`,
      `We would like to understand more about your experience so we can improve. Please contact us directly and ask for the manager.`,
      ctx.signature || `— The ${business} team`,
    ].join(" ");
  }

  return [
    `${greeting} thank you for telling us about this. We are sorry the experience did not meet the standard we aim for.`,
    `We take this seriously and would like to look into what happened. Please contact us directly and ask for the manager so we can put it right.`,
    ctx.signature || `— The ${business} team`,
  ].join(" ");
}

type LlmDraft = { reply?: string };

export async function draftReply(
  review: Pick<ReviewRow, "rating" | "comment" | "reviewer_name">,
  ctx: DraftContext,
): Promise<{ text: string; source: "template" | "llm"; violations: string[] }> {
  const fallback = templateReply(review, ctx);
  if (ctx.config.llm.mode !== "http" || !ctx.config.llm.baseUrl) {
    return { text: fallback, source: "template", violations: lintReply(fallback) };
  }

  try {
    const response = await fetch(`${ctx.config.llm.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.config.llm.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: ctx.config.llm.model,
        temperature: 0.3,
        max_tokens: 220,
        messages: [
          {
            role: "system",
            content: [
              "You write owner replies to Google reviews for a local service business.",
              "Rules: 2-4 sentences, warm and specific, never offer money, discounts or free work,",
              "never ask the reviewer to change or remove the review, never promise a guaranteed outcome,",
              "never include URLs, emails or phone numbers, never mention an ongoing investigation,",
              "never invent facts not in the review. For 1-2 star reviews, apologise, take it seriously,",
              "and invite the customer to contact the business directly. Do not include a signature.",
              "Return JSON: {\"reply\":\"...\"}",
            ].join(" "),
          },
          {
            role: "user",
            content: JSON.stringify({
              business: ctx.businessName,
              location: ctx.locationName,
              rating: review.rating,
              reviewer: firstNameOf(review.reviewer_name),
              review: review.comment,
            }),
          },
        ],
        response_format: { type: "json_object" },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`llm_${response.status}`);
    const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    const content = payload.choices?.[0]?.message?.content ?? "";
    const parsed = JSON.parse(content) as LlmDraft;
    const text = (parsed.reply ?? "").trim();
    if (!text) throw new Error("llm_empty");
    const violations = lintReply(text);
    if (violations.length > 0) return { text: fallback, source: "template", violations };
    return { text: `${text} ${ctx.signature}`.trim(), source: "llm", violations: [] };
  } catch {
    return { text: fallback, source: "template", violations: [] };
  }
}
