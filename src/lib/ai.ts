/**
 * "Explain this": Groq's OpenAI-compatible chat API, free tier. The key stays on this device
 * (localStorage, never in backups). Only what you ask about is sent: the passage, the text
 * around it and the document's name, never the whole book.
 */
import { getPage, type PDFDoc } from './pdf';

export const AI_MODEL = 'openai/gpt-oss-120b';
const URL = 'https://api.groq.com/openai/v1/chat/completions';
const KEY = 'folio.groq';
export const GROQ_KEYS_URL = 'https://console.groq.com/keys';

export function getGroqKey(): string {
  let saved: { key?: string } = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) || '{}');
  } catch {
    /* ignore */
  }
  // development only: the key can come from a git-ignored .env.local
  const devKey = import.meta.env.DEV ? (import.meta.env.VITE_GROQ_KEY as string | undefined) : undefined;
  return saved.key || devKey || '';
}

export function setGroqKey(key: string) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ key: key.trim() }));
  } catch {
    /* ignore */
  }
}

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export class AiError extends Error {
  constructor(
    message: string,
    public kind: 'key' | 'limit' | 'network' | 'other',
  ) {
    super(message);
  }
}

/** "Please try again in 1m3.5s" -> "a minute" style wording */
function waitText(msg: string) {
  const m = /try again in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i.exec(msg);
  if (!m) return '';
  const s = (Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3] || 0);
  if (s < 60) return ` Try again in ${Math.max(1, Math.ceil(s))} seconds.`;
  if (s < 3600) return ` Try again in ${Math.ceil(s / 60)} minutes.`;
  return ` Try again in about ${Math.ceil(s / 3600)} hours.`;
}

/** Streams the reply, piece by piece. */
export async function* streamChat(messages: ChatMsg[], signal: AbortSignal): AsyncGenerator<string> {
  const key = getGroqKey();
  if (!key) throw new AiError('Add your free Groq key first.', 'key');
  let r: Response;
  try {
    r = await fetch(URL, {
      method: 'POST',
      signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: AI_MODEL,
        messages,
        stream: true,
        temperature: 0.4,
        max_completion_tokens: 1400,
        reasoning_effort: 'low',
        reasoning_format: 'hidden',
      }),
    });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new AiError('Couldn’t reach Groq. Are you online?', 'network');
  }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    let msg = '';
    try {
      msg = JSON.parse(body).error?.message ?? '';
    } catch {
      /* not JSON */
    }
    if (r.status === 401 || r.status === 403) throw new AiError('Groq didn’t accept this key. Check it at console.groq.com.', 'key');
    if (r.status === 429) {
      const daily = /per day|TPD|RPD/i.test(msg);
      throw new AiError((daily ? 'You’ve used today’s free Groq allowance.' : 'Groq’s free plan is busy for a moment.') + waitText(msg), 'limit');
    }
    throw new AiError(msg || `Groq answered with an error (${r.status}).`, 'other');
  }

  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const j = JSON.parse(data);
        if (j.error) throw new AiError(j.error.message ?? 'Groq stopped with an error.', 'other');
        const piece = j.choices?.[0]?.delta?.content;
        if (piece) yield piece;
      } catch (e) {
        if (e instanceof AiError) throw e;
      }
    }
  }
}

export const SYSTEM_PROMPT = `You are the reading companion inside Folio, a calm reading app. The reader selected a passage they want to understand.
- Explain in plain, simple language, like a patient friend who has read the book. Short sentences. Define any jargon you use.
- Use the surrounding text to get the meaning right in context (who "he" is, what "this" refers to, the argument being made).
- Stay faithful to the text. Don't invent facts about the book; if the context isn't enough to be sure, say so briefly.
- Keep it short: about 80 to 160 words unless the reader asks for more. Light Markdown only (a short list or bold is fine; no headings, no tables).
- Answer follow-up questions in the same spirit.`;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

/** The first message: the passage, with the text around it for context. */
export function firstMessage(passage: string, context: string, where: string, ask = 'Explain this in simple terms.') {
  return `From ${where}.\n\nThe passage:\n"""\n${clip(passage.trim(), 2500)}\n"""\n\nThe text around it, for context:\n"""\n${clip(context.trim(), 4000)}\n"""\n\n${ask}`;
}

/** A window of text around the passage (about `chars` long), so the request stays small. */
export function around(full: string, passage: string, chars = 3600) {
  const text = full.replace(/\s+/g, ' ').trim();
  if (text.length <= chars) return text;
  const probe = passage.replace(/\s+/g, ' ').trim().slice(0, 40);
  const at = Math.max(0, text.indexOf(probe));
  const start = Math.max(0, Math.min(text.length - chars, at - chars / 2));
  return (start > 0 ? '…' : '') + text.slice(start, start + chars) + (start + chars < text.length ? '…' : '');
}

/** The text of a PDF page and its neighbours (for context). */
export async function pdfContext(doc: PDFDoc, page: number, passage: string) {
  const textOf = async (n: number) => {
    if (n < 1 || n > doc.numPages) return '';
    try {
      const tc = await (await getPage(doc, n)).getTextContent();
      return tc.items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : ' ') : '')).join('');
    } catch {
      return '';
    }
  };
  const [prev, cur, next] = await Promise.all([textOf(page - 1), textOf(page), textOf(page + 1)]);
  return around(`${prev.slice(-1200)}\n${cur}\n${next.slice(0, 1200)}`, passage);
}
