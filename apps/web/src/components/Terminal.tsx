import { useEffect, useRef } from "react";
import { API_URL, SYNC_URL, authHeaders, type GetToken } from "../lib/api";

export type RunEnd = { status: string; code: number | null };

interface TerminalProps {
  roomId: string;
  /** Active job; output for it streams in. null = idle (last output stays readable). */
  jobId: string | null;
  getToken: GetToken;
  syncUrl?: string;
  theme?: "light" | "dark";
  /**
   * The active job reads input typed here (no input was given up front). Keystrokes are
   * line-edited locally (Enter sends the line, Backspace edits it, Ctrl+D ends the input)
   * and sent over the terminal socket: sync -> Redis -> worker -> the program's stdin.
   */
  interactive?: boolean;
  onEnd?: (end: RunEnd) => void;
}

const THEMES = {
  // Match the card surface of the theme (globals.css --card), ink & signal palette.
  dark: { background: "#1b1a18", foreground: "#ede9e1", cursor: "#1b1a18", selectionBackground: "#3a2a22", red: "#f0605a", green: "#5bbe84", yellow: "#e3b067", blue: "#8ea2f5" },
  light: { background: "#fbfaf6", foreground: "#161513", cursor: "#fbfaf6", selectionBackground: "#ffd9c7", red: "#c2322e", green: "#2f7d4f", yellow: "#9a5a0c", blue: "#2b4acb" },
};

const INPUT_COLOR = "\x1b[36m"; // input typed by someone else in the room
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/**
 * Streams one execution job's output (Redis pub/sub relayed by the sync service, terminal
 * mode). Subscribes when jobId changes, tells the API it is listening (/ready rendezvous,
 * so no early output is lost), and closes on the job's "end" message.
 */
export function Terminal({ roomId, jobId, getToken, syncUrl, theme = "dark", interactive = false, onEnd }: TerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<any>(null);
  const fitRef = useRef<any>(null);
  const queueRef = useRef<string[]>([]); // writes before xterm finished loading
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  // Interactive input state, read by the xterm onData handler (registered once).
  const wsRef = useRef<WebSocket | null>(null);
  const acceptingRef = useRef(false);
  const lineRef = useRef("");
  const clientIdRef = useRef(Math.random().toString(36).slice(2, 12));

  const sendInput = (msg: { type: "stdin"; data: string } | { type: "eof" }) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ...msg, clientId: clientIdRef.current }));
  };

  /** Show or hide the input cursor and let xterm take keystrokes. */
  const setAccepting = (on: boolean) => {
    acceptingRef.current = on;
    lineRef.current = "";
    const term = termRef.current;
    if (!term) return;
    const t = THEMES[themeRef.current];
    term.options.disableStdin = !on;
    term.options.cursorBlink = on;
    term.options.theme = { ...t, cursor: on ? t.foreground : t.background };
    if (on) term.focus();
  };

  /** Local line editing; the program receives whole lines, like a terminal in cooked mode. */
  const onData = (data: string) => {
    if (!acceptingRef.current || data.startsWith("\x1b")) return; // arrows, function keys
    const term = termRef.current;
    for (const ch of data) {
      if (!acceptingRef.current) break;
      if (ch === "\r" || ch === "\n") {
        term?.write("\r\n");
        sendInput({ type: "stdin", data: lineRef.current + "\n" });
        lineRef.current = "";
      } else if (ch === "\x7f" || ch === "\b") {
        if (lineRef.current) {
          lineRef.current = [...lineRef.current].slice(0, -1).join("");
          term?.write("\b \b");
        }
      } else if (ch === "\x04") {
        // Ctrl+D: send what is typed so far, then end of input (the program sees EOF).
        if (lineRef.current) sendInput({ type: "stdin", data: lineRef.current });
        sendInput({ type: "eof" });
        term?.write(`${DIM}^D${RESET}\r\n`);
        setAccepting(false);
      } else if (ch >= " " || ch === "\t") {
        lineRef.current += ch;
        term?.write(ch);
      }
    }
  };

  const write = (s: string) => {
    if (termRef.current) termRef.current.write(s);
    else queueRef.current.push(s);
  };

  useEffect(() => {
    let disposed = false;
    let ro: ResizeObserver | null = null;
    (async () => {
      const [{ Terminal: XTerm }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (disposed || !containerRef.current) return;
      const term = new XTerm({
        theme: THEMES[theme],
        fontSize: 13,
        fontFamily: "'IBM Plex Mono', 'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
        convertEol: true,
        disableStdin: true,
        cursorBlink: false,
        scrollback: 5000,
      });
      term.onData((d: string) => onData(d));
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(containerRef.current);
      try { fit.fit(); } catch {}
      termRef.current = term;
      fitRef.current = fit;
      queueRef.current.splice(0).forEach((s) => term.write(s));
      ro = new ResizeObserver(() => { try { fit.fit(); } catch {} });
      ro.observe(containerRef.current);
    })();
    return () => {
      disposed = true;
      ro?.disconnect();
      termRef.current?.dispose();
      termRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (termRef.current) {
      const t = THEMES[theme];
      termRef.current.options.theme = { ...t, cursor: acceptingRef.current ? t.foreground : t.background };
    }
  }, [theme]);

  useEffect(() => {
    if (!jobId) return;
    termRef.current?.clear();
    termRef.current?.reset();
    queueRef.current = [];
    write(`\x1b[2m$ run · job ${jobId.slice(0, 8)}\x1b[0m\r\n`);

    let ended = false;
    let ws: WebSocket | null = null;
    let cancelled = false;
    const finish = (end: RunEnd) => {
      if (ended) return;
      ended = true;
      setAccepting(false);
      wsRef.current = null;
      ws?.close();
      onEndRef.current?.(end);
    };

    (async () => {
      const token = (await getToken().catch(() => null)) ?? "";
      if (cancelled) return;
      const base = syncUrl || SYNC_URL;
      ws = new WebSocket(
        `${base}?token=${encodeURIComponent(token)}&roomId=${encodeURIComponent(roomId)}&mode=terminal&jobId=${encodeURIComponent(jobId)}`
      );
      wsRef.current = ws;
      ws.onopen = async () => {
        if (interactive) {
          setAccepting(true);
          write(`${DIM}Type input when the program asks for it: Enter sends a line, Ctrl+D ends input.${RESET}\r\n`);
        }
        try {
          await fetch(`${API_URL}/execution/${encodeURIComponent(jobId)}/ready`, {
            method: "POST",
            headers: await authHeaders(getToken),
          });
        } catch {
          // The worker starts anyway after a short wait; output may then begin mid-stream.
        }
      };
      ws.onmessage = (ev) => {
        let msg: { type: string; data?: string; code?: number | null; status?: string; clientId?: string };
        try { msg = JSON.parse(ev.data); } catch { return; }
        // Input echo: the typist already sees their own keystrokes; others see it in color.
        if (msg.type === "input" && msg.data && msg.clientId !== clientIdRef.current) write(`${INPUT_COLOR}${msg.data}${RESET}`);
        else if (msg.type === "input-eof" && msg.clientId !== clientIdRef.current) write(`${DIM}^D${RESET}\r\n`);
        else if (msg.type === "stdout" && msg.data) write(msg.data);
        else if (msg.type === "stderr" && msg.data) write(`\x1b[31m${msg.data}\x1b[0m`);
        else if (msg.type === "end") {
          const ok = msg.code === 0;
          write(`\r\n\x1b[${ok ? "32" : "31"}m● exited with code ${msg.code ?? "?"}${msg.status && !ok ? ` (${msg.status})` : ""}\x1b[0m\r\n`);
          finish({ status: msg.status ?? (ok ? "passed" : "failed"), code: msg.code ?? null });
        }
      };
      ws.onerror = () => write("\r\n\x1b[31mLost the connection to the output stream.\x1b[0m\r\n");
      ws.onclose = () => {
        if (!ended && !cancelled) finish({ status: "disconnected", code: null });
      };
    })();

    return () => {
      cancelled = true;
      ended = true;
      setAccepting(false);
      wsRef.current = null;
      ws?.close();
    };
  }, [roomId, jobId]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden pl-3 pt-2" data-testid="terminal" />;
}

export default Terminal;
