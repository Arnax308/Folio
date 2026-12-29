import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, ArrowUpRight, KeyRound, Sparkles, Square, X } from 'lucide-react';
import { AiError, firstMessage, getGroqKey, GROQ_KEYS_URL, setGroqKey, streamChat, SYSTEM_PROMPT, type ChatMsg } from '../../lib/ai';
import { getDoc, getMarkdown, patchDoc, saveMarkdown, uid } from '../../lib/db';
import { createMarkdown } from '../../lib/importer';
import { renderMarkdown, wordCount } from '../../lib/markdown';
import { openExternal } from '../../lib/desktop';
import { toast } from './ui';

/** What to explain, and where it came from (for the context sent along, and for saving the chat). */
export interface ExplainRequest {
  passage: string;
  /** The text around the passage (fetched when the panel opens). */
  context: () => Promise<string>;
  doc: { id: string; name: string; kind: 'pdf' | 'md' };
  page?: number;
  /** The first question; "Explain this in simple terms." by default. */
  ask?: string;
}

/* A tiny store, so any reader (or the dictionary card) can open the panel. */
let current: (ExplainRequest & { n: number }) | null = null;
let seq = 0;
const listeners = new Set<(r: typeof current) => void>();
export function openExplain(r: ExplainRequest) {
  current = { ...r, n: ++seq };
  listeners.forEach((l) => l(current));
}
const closeExplain = () => {
  current = null;
  listeners.forEach((l) => l(null));
};

export function ExplainHost() {
  const [r, setR] = useState(current);
  useEffect(() => {
    listeners.add(setR);
    return () => void listeners.delete(setR);
  }, []);
  return r ? <ExplainPanel key={r.n} req={r} /> : null;
}

const FOLLOW_UPS = [
  { label: 'Simpler', ask: 'Say that even more simply, as if to a 12-year-old.' },
  { label: 'An example', ask: 'Give me a concrete, everyday example of this.' },
  { label: 'Why it matters', ask: 'Why does this matter here? How does it fit the author’s larger argument?' },
  { label: 'Key terms', ask: 'Define the key terms in this passage, briefly.' },
];

const where = (r: ExplainRequest) => (r.page ? `page ${r.page} of “${r.doc.name}”` : `“${r.doc.name}”`);

/* ------------------------------ Saving the chat ------------------------------ */
// Each document gets one note, "Explained — <name>", with every conversation as a section.
function chatSection(id: string, r: ExplainRequest, msgs: ChatMsg[]) {
  const date = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const link =
    r.doc.kind === 'pdf' && r.page
      ? `[p. ${r.page}](<${`${r.doc.name}.pdf#page=${r.page}`.replace(/</g, '%3C').replace(/>/g, '%3E')}>)`
      : `[${r.doc.name}](<${`${r.doc.name}.md`.replace(/</g, '%3C').replace(/>/g, '%3E')}>)`;
  const quote = r.passage.replace(/\s+/g, ' ').trim();
  let out = `<!-- chat:${id} -->\n## ${r.page ? `p. ${r.page}` : 'Passage'} · ${date}\n\n> ${quote.length > 700 ? quote.slice(0, 700) + '…' : quote}\n>\n> — ${link}\n`;
  msgs.forEach((m, i) => {
    if (m.role === 'system') return;
    // the first question went with the context; the note keeps just the question
    const text = i === 1 ? (r.ask ?? 'Explain this in simple terms.') : m.content.trim();
    out += m.role === 'user' ? `\n**You:** ${text}\n` : `\n${text}\n`;
  });
  return out;
}

async function saveChat(id: string, r: ExplainRequest, msgs: ChatMsg[]) {
  const src = await getDoc(r.doc.id);
  let noteId = src?.explainId && (await getDoc(src.explainId)) ? src.explainId : undefined;
  let text = noteId ? await getMarkdown(noteId) : '';
  if (!noteId) {
    text = `# Explained — ${r.doc.name}\n\nPassages you asked Folio’s AI about, with its answers.\n`;
    const m = await createMarkdown(`Explained — ${r.doc.name}`, text);
    noteId = m.id;
    if (src) await patchDoc(src.id, { explainId: noteId });
  }
  const section = chatSection(id, r, msgs);
  const marker = `<!-- chat:${id} -->`;
  const at = text.indexOf(marker);
  if (at >= 0) {
    const next = text.indexOf('\n<!-- chat:', at + marker.length);
    text = text.slice(0, at) + section + (next >= 0 ? text.slice(next) : '');
  } else {
    text = text.replace(/\s*$/, '\n\n') + section;
  }
  await saveMarkdown(noteId, text);
  await patchDoc(noteId, { words: wordCount(text), size: text.length, updatedAt: Date.now() });
  return noteId;
}

/* ---------------------------------- Panel ---------------------------------- */
function ExplainPanel({ req }: { req: ExplainRequest }) {
  const [hasKey, setHasKey] = useState(() => !!getGroqKey());
  const [keyDraft, setKeyDraft] = useState('');
  const [msgs, setMsgs] = useState<ChatMsg[]>([]); // [system, user (with context), assistant, user, …]
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<AiError | null>(null);
  const [draft, setDraft] = useState('');
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [savedId, setSavedId] = useState<string | null>(null);
  const chatId = useMemo(() => uid(), []);
  const ctl = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const started = useRef(false);

  const send = useCallback(
    async (history: ChatMsg[]) => {
      ctl.current?.abort();
      const c = (ctl.current = new AbortController());
      setError(null);
      setStreaming(true);
      setMsgs([...history, { role: 'assistant', content: '' }]);
      let reply = '';
      try {
        for await (const piece of streamChat(history, c.signal)) {
          reply += piece;
          setMsgs([...history, { role: 'assistant', content: reply }]);
        }
        const done = [...history, { role: 'assistant' as const, content: reply.trim() || '(No answer.)' }];
        setMsgs(done);
        setSavedId(await saveChat(chatId, req, done));
      } catch (e) {
        if (c.signal.aborted) {
          // stopped: keep what arrived
          if (reply.trim()) {
            const done = [...history, { role: 'assistant' as const, content: reply.trim() + ' …' }];
            setMsgs(done);
            setSavedId(await saveChat(chatId, req, done));
          } else setMsgs(history);
          return;
        }
        setMsgs(history);
        const err = e instanceof AiError ? e : new AiError('Something went wrong.', 'other');
        setError(err);
        if (err.kind === 'key') setHasKey(false);
      } finally {
        if (ctl.current === c) setStreaming(false);
      }
    },
    [chatId, req],
  );

  // the first question goes out as soon as there's a key
  useEffect(() => {
    if (!hasKey || started.current) return;
    started.current = true;
    (async () => {
      const context = await req.context().catch(() => '');
      send([
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: firstMessage(req.passage, context, where(req), req.ask) },
      ]);
    })();
  }, [hasKey, req, send]);
  useEffect(() => () => ctl.current?.abort(), []);

  const ask = (text: string) => {
    const t = text.trim();
    if (!t || streaming) return;
    setDraft('');
    send([...msgs.filter((m) => m.content || m.role !== 'assistant'), { role: 'user', content: t }]);
  };
  const retry = () => {
    const last = msgs[msgs.length - 1];
    if (last?.role === 'user') send(msgs);
  };

  // keep the newest text in view while it streams in
  useLayoutEffect(() => {
    const l = listRef.current;
    if (l && l.scrollHeight - l.scrollTop - l.clientHeight < 160) l.scrollTop = l.scrollHeight;
  }, [msgs]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeExplain();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);

  const shown = msgs.slice(1); // not the system message
  const passage = req.passage.replace(/\s+/g, ' ').trim();

  return createPortal(
    <aside className="ex-panel" role="dialog" aria-label="Explain">
      <div className="ex-head">
        <span className="ex-icon">
          <Sparkles size={15} />
        </span>
        <div className="ex-title">
          Explain
          <span>{req.page ? `p. ${req.page} · ${req.doc.name}` : req.doc.name}</span>
        </div>
        {savedId && (
          <button className="icon-btn sm" data-tip="Saved chats for this document" aria-label="Open saved chats" onClick={() => (location.hash = `/md/${savedId}`)}>
            <ArrowUpRight size={15} />
          </button>
        )}
        <button className="icon-btn sm" aria-label="Close" onClick={closeExplain}>
          <X size={15} />
        </button>
      </div>

      <button className={'ex-quote' + (quoteOpen ? ' open' : '')} onClick={() => setQuoteOpen((o) => !o)} aria-label="Show the whole passage">
        {passage}
      </button>

      {!hasKey ? (
        <div className="ex-key">
          <div className="ex-key-icon">
            <KeyRound size={18} />
          </div>
          <div className="ex-key-title">Add a free Groq key</div>
          <p>
            Explain uses Groq’s free AI. Make a key (it takes a minute, no card) and paste it here. It stays on this device. Only the passage and
            the text around it are sent, never the whole book.
          </p>
          {error?.kind === 'key' && <p className="ex-error">{error.message}</p>}
          <form
            className="ex-key-row"
            onSubmit={(e) => {
              e.preventDefault();
              if (!keyDraft.trim()) return;
              setGroqKey(keyDraft);
              setError(null);
              setHasKey(true);
            }}
          >
            <input type="password" autoComplete="off" placeholder="gsk_…" value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} aria-label="Groq key" />
            <button className="btn btn-primary" type="submit" disabled={!keyDraft.trim()}>
              Save
            </button>
          </form>
          <button className="dict-more" onClick={() => openExternal(GROQ_KEYS_URL)}>
            Get a key at console.groq.com <ArrowUpRight size={13} />
          </button>
        </div>
      ) : (
        <>
          <div className="ex-list" ref={listRef}>
            {shown.map((m, i) =>
              m.role === 'user' ? (
                <div key={i} className="ex-msg you">
                  {i === 0 ? (req.ask ?? 'Explain this in simple terms.') : m.content}
                </div>
              ) : (
                <div key={i} className={'ex-msg ai prose' + (!m.content ? ' thinking' : '')}>
                  {m.content ? <div dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content).html }} /> : <span className="ex-dots"><i /><i /><i /></span>}
                </div>
              ),
            )}
            {error && error.kind !== 'key' && (
              <div className="ex-error">
                {error.message}
                {error.kind !== 'limit' && (
                  <button className="dict-more" onClick={retry}>
                    Try again
                  </button>
                )}
              </div>
            )}
          </div>
          {!streaming && shown.length >= 2 && (
            <div className="ex-chips">
              {FOLLOW_UPS.map((f) => (
                <button key={f.label} onClick={() => ask(f.ask)}>
                  {f.label}
                </button>
              ))}
            </div>
          )}
          <form
            className="ex-input"
            onSubmit={(e) => {
              e.preventDefault();
              ask(draft);
            }}
          >
            <textarea
              rows={1}
              value={draft}
              placeholder="Ask a follow-up…"
              onChange={(e) => {
                setDraft(e.target.value);
                e.target.style.height = '0';
                e.target.style.height = Math.min(120, e.target.scrollHeight) + 'px';
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  ask(draft);
                }
              }}
            />
            {streaming ? (
              <button type="button" className="ex-send" aria-label="Stop" onClick={() => ctl.current?.abort()}>
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button type="submit" className="ex-send" aria-label="Send" disabled={!draft.trim()}>
                <ArrowUp size={16} />
              </button>
            )}
          </form>
          <div className="ex-foot">
            Sent to Groq: this passage and the text around it. Saved as a note in your library.
            <button
              className="ex-forget"
              onClick={() => {
                setGroqKey('');
                setHasKey(!!getGroqKey());
                toast('Groq key removed from this device');
              }}
            >
              Remove key
            </button>
          </div>
        </>
      )}
    </aside>,
    document.body,
  );
}
