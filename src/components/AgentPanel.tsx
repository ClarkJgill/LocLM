import { open } from "@tauri-apps/plugin-dialog";
import { useMemo, useRef, useState } from "react";
import { runAgent } from "../lib/agentLoop";
import { setWorkspace } from "../lib/api";
import { pickCodingModel } from "../lib/recommend";
import type { HardwareInfo } from "../types/hardware";
import type { ModelLibraryEntry } from "../types/models";
import type { ServerStatus } from "../types/server";
import type { WorkspaceSession } from "../types/workspace";

type AgentStep =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "thought"; text: string }
  | { id: string; kind: "tool"; name: string; input: string; output: string }
  | { id: string; kind: "answer"; text: string }
  | { id: string; kind: "error"; text: string };

interface AgentPanelProps {
  workspace: WorkspaceSession | null;
  onWorkspaceChange: (workspace: WorkspaceSession | null) => void;
  hw: HardwareInfo | null;
  server: ServerStatus | null;
  library: ModelLibraryEntry[];
  activeModelId: string | null;
  loadingModel: boolean;
  onRun: (id: string, contextLength: number) => Promise<void>;
  onDownloadAndRun: (id: string, contextLength: number) => Promise<void>;
}

function formatCtx(tokens: number): string {
  if (tokens >= 1024) return `${Math.round(tokens / 1024)}k`;
  return String(tokens);
}

function formatExtra(mb: number): string {
  if (mb >= 1024) return `~${(mb / 1024).toFixed(1)} GB extra VRAM`;
  return `~${mb} MB extra VRAM`;
}

function folderName(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

let stepSeq = 0;
function nextId(): string {
  stepSeq += 1;
  return `step-${stepSeq}`;
}

export function AgentPanel({
  workspace,
  onWorkspaceChange,
  hw,
  server,
  library,
  activeModelId,
  loadingModel,
  onRun,
  onDownloadAndRun,
}: AgentPanelProps) {
  const [steps, setSteps] = useState<AgentStep[]>([]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [picking, setPicking] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const liveThoughtRef = useRef<string | null>(null);
  const historyRef = useRef<Array<{ role: "user" | "assistant"; content: string }>>(
    [],
  );
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const coding = useMemo(() => pickCodingModel(library), [library]);
  const ctx = hw?.recommended.codingContextLength ?? 16384;
  const extra = hw?.recommended.codingKvMb ?? 0;
  const ready =
    server?.phase === "ready" &&
    !!server.baseUrl &&
    (server.contextLength ?? 0) >= ctx;
  const active = library.find((e) => e.model.id === activeModelId);
  const attachedName =
    library.find((e) => e.model.id === workspace?.modelId)?.model.name ??
    active?.model.name;

  async function chooseFolder() {
    setPicking(true);
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: "Choose a project folder",
      });
      if (typeof picked !== "string") return;
      const saved = await setWorkspace({
        path: picked,
        modelId: workspace?.modelId ?? activeModelId,
        contextLength: ctx,
      });
      onWorkspaceChange(saved);
    } finally {
      setPicking(false);
    }
  }

  async function attach(id: string) {
    if (!workspace) return;
    const entry = library.find((e) => e.model.id === id);
    const saved = await setWorkspace({
      path: workspace.path,
      modelId: id,
      contextLength: ctx,
    });
    onWorkspaceChange(saved);
    if (entry?.downloaded) {
      await onRun(id, ctx);
    } else {
      await onDownloadAndRun(id, ctx);
    }
  }

  async function send() {
    const text = input.trim();
    if (!text || running || !ready || !server?.baseUrl || !workspace) return;
    setInput("");
    setRunning(true);
    const thoughtId = nextId();
    liveThoughtRef.current = thoughtId;
    setSteps((prev) => [
      ...prev,
      { id: nextId(), kind: "user", text },
      { id: thoughtId, kind: "thought", text: "Thinking…" },
    ]);
    const abort = new AbortController();
    abortRef.current = abort;
    let answer = "";
    try {
      await runAgent({
        baseUrl: server.baseUrl,
        workspacePath: workspace.path,
        prompt: text,
        history: historyRef.current,
        signal: abort.signal,
        onThought: (thought) => {
          const id = liveThoughtRef.current;
          if (!id) {
            const created = nextId();
            liveThoughtRef.current = created;
            setSteps((prev) => [
              ...prev,
              { id: created, kind: "thought", text: thought || "Thinking…" },
            ]);
            return;
          }
          setSteps((prev) =>
            prev.map((step) =>
              step.id === id && step.kind === "thought"
                ? { ...step, text: thought || "Thinking…" }
                : step,
            ),
          );
        },
        onTool: (name, toolInput, output) => {
          liveThoughtRef.current = null;
          setSteps((prev) => [
            ...prev,
            { id: nextId(), kind: "tool", name, input: toolInput, output },
          ]);
        },
        onAnswer: (finalText) => {
          answer = finalText;
          const live = liveThoughtRef.current;
          liveThoughtRef.current = null;
          setSteps((prev) => [
            ...prev.filter((step) => step.id !== live),
            { id: nextId(), kind: "answer", text: finalText },
          ]);
        },
      });
      historyRef.current = [
        ...historyRef.current,
        { role: "user" as const, content: text },
        { role: "assistant" as const, content: answer || "Done." },
      ].slice(-8);
    } catch (e) {
      if ((e as Error).name === "AbortError") {
        setSteps((prev) => [
          ...prev,
          { id: nextId(), kind: "error", text: "Stopped." },
        ]);
      } else {
        setSteps((prev) => [
          ...prev,
          {
            id: nextId(),
            kind: "error",
            text: e instanceof Error ? e.message : String(e),
          },
        ]);
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }

  const downloaded =
    library.find((e) => e.downloaded && e.model.id === (activeModelId ?? workspace?.modelId)) ??
    library.find((e) => e.model.id === coding?.model.id && e.downloaded) ??
    library.find((e) => e.downloaded);

  const attachTarget = downloaded ?? coding;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="font-mono text-[11px] tracking-wider text-text-muted uppercase">
            Agent
          </h2>
          <p className="truncate text-sm text-text-primary">
            {workspace
              ? folderName(workspace.path)
              : "No project folder"}
            {attachedName && ready ? ` · ${attachedName}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            onClick={() => void chooseFolder()}
            disabled={picking || running}
            className="border border-border px-2 py-1 font-mono text-[10px] tracking-wider text-text-primary uppercase disabled:opacity-40"
          >
            {workspace ? "Change folder" : "Choose folder"}
          </button>
          {steps.length > 0 && (
            <button
              type="button"
              disabled={running}
              onClick={() => {
                setSteps([]);
                historyRef.current = [];
              }}
              className="border border-border px-2 py-1 font-mono text-[10px] tracking-wider text-text-muted uppercase disabled:opacity-40"
            >
              New task
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4">
        {!workspace ? (
          <div className="mx-auto flex max-w-md flex-col gap-3 pt-8">
            <p className="font-mono text-[10px] tracking-wider text-text-muted uppercase">
              Workspace
            </p>
            <h3 className="text-lg text-text-primary">Give the agent a folder</h3>
            <p className="text-sm leading-relaxed text-text-muted">
              It can list, read, search, and edit files in that folder only.
              Attach a local model with a longer context so it can hold the
              files it reads.
            </p>
            <p className="font-mono text-[11px] text-text-muted">
              Coding context {formatCtx(ctx)} · {formatExtra(extra)} for a 7B model
            </p>
            <button
              type="button"
              disabled={picking}
              onClick={() => void chooseFolder()}
              className="border border-signal/50 bg-signal/10 px-4 py-3 font-mono text-[12px] tracking-wider text-signal uppercase disabled:opacity-40"
            >
              Choose project folder
            </button>
          </div>
        ) : steps.length === 0 ? (
          <div className="mx-auto flex max-w-md flex-col gap-3 pt-8">
            <p className="truncate font-mono text-[10px] text-text-muted" title={workspace.path}>
              {workspace.path}
            </p>
            <h3 className="text-lg text-text-primary">
              {ready ? "Tell it what to change" : "Attach a model to this folder"}
            </h3>
            <p className="text-sm leading-relaxed text-text-muted">
              {ready
                ? "The agent will think, read the project, and edit files. You can stop it at any step."
                : `Reloading at ${formatCtx(ctx)} context uses ${formatExtra(extra)} so file contents fit in the session.`}
            </p>
            {!ready && attachTarget && (
              <button
                type="button"
                disabled={loadingModel}
                onClick={() => void attach(attachTarget.model.id)}
                className="border border-signal/50 bg-signal/10 px-4 py-3 font-mono text-[12px] tracking-wider text-signal uppercase disabled:opacity-40"
              >
                {loadingModel
                  ? "Loading model…"
                  : attachTarget.downloaded
                    ? `Attach ${attachTarget.model.name}`
                    : `Download & attach ${attachTarget.model.name}`}
              </button>
            )}
            {coding && coding.model.id !== attachTarget?.model.id && (
              <p className="text-[12px] leading-snug text-text-muted">
                Coding model: {coding.model.name}
                {coding.downloaded ? " is on disk." : " is in the library."}
              </p>
            )}
          </div>
        ) : (
          <ul className="mx-auto flex max-w-2xl flex-col gap-3">
            {steps.map((step) => (
              <li key={step.id}>
                {step.kind === "user" && (
                  <div className="border border-border px-3 py-2.5">
                    <span className="font-mono text-[10px] tracking-wider text-text-muted uppercase">
                      You
                    </span>
                    <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-text-primary">
                      {step.text}
                    </p>
                  </div>
                )}
                {step.kind === "thought" && (
                  <div className="border border-border px-3 py-2.5">
                    <span className="font-mono text-[10px] tracking-wider text-text-muted uppercase">
                      {running ? "Thinking" : "Thought"}
                    </span>
                    <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-text-primary">
                      {step.text || (running ? "Thinking…" : "")}
                    </p>
                  </div>
                )}
                {step.kind === "tool" && (
                  <div className="border border-signal/30 bg-surface px-3 py-2.5">
                    <span className="font-mono text-[10px] tracking-wider text-signal uppercase">
                      {step.name}
                    </span>
                    <p className="mt-1 font-mono text-[11px] text-text-muted">
                      {step.input}
                    </p>
                    <pre className="mt-2 max-h-40 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-text-primary">
                      {step.output}
                    </pre>
                  </div>
                )}
                {step.kind === "answer" && (
                  <div className="border border-border px-3 py-2.5">
                    <span className="font-mono text-[10px] tracking-wider text-text-muted uppercase">
                      Done
                    </span>
                    <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-text-primary">
                      {step.text}
                    </p>
                  </div>
                )}
                {step.kind === "error" && (
                  <p className="font-mono text-[11px] text-signal-warn">{step.text}</p>
                )}
              </li>
            ))}
          </ul>
        )}
        <div ref={bottomRef} />
      </div>

      <div className="border-t border-border bg-surface px-4 py-3">
        <div className="mx-auto flex max-w-2xl gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
            disabled={!ready || running || !workspace}
            placeholder={
              ready
                ? "Ask the agent to change this project…"
                : "Attach a model to start"
            }
            className="min-h-[52px] flex-1 resize-none border border-border bg-bg px-3 py-2 text-sm leading-relaxed text-text-primary outline-none placeholder:text-text-muted focus:border-signal/40 disabled:opacity-50"
          />
          {running ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="self-end border border-signal-warn/50 px-3 py-2 font-mono text-[11px] tracking-wider text-signal-warn uppercase"
            >
              Stop
            </button>
          ) : (
            <button
              type="button"
              disabled={!ready || !input.trim() || !workspace}
              onClick={() => void send()}
              className="self-end border border-signal/50 px-3 py-2 font-mono text-[11px] tracking-wider text-signal uppercase disabled:opacity-40"
            >
              Run
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
