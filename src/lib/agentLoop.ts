import { invoke } from "@tauri-apps/api/core";

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments: string;
}

interface ApiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and folders under a path inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory. Use . for the workspace root." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search",
      description: "Search file contents for a text query.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          path: { type: "string", description: "Relative directory. Use . for the whole workspace." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or replace a text file inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description:
        "Replace one exact snippet in a file. old must match the file exactly once.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old: { type: "string" },
          new: { type: "string" },
        },
        required: ["path", "old", "new"],
      },
    },
  },
];

const TAG = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;

function systemPrompt(workspacePath: string): string {
  return `You are LocLM's coding agent. You work only inside this local folder:
${workspacePath}

Call tools to inspect and edit the project. To call a tool, output a tag like this:

<tool_call>
{"name":"read_file","arguments":{"path":"src/main.ts"}}
</tool_call>

Tools:
- list_files {"path":"."}
- read_file {"path":"relative/file"}
- search {"query":"text","path":"."}
- write_file {"path":"relative/file","content":"full file text"}
- apply_patch {"path":"relative/file","old":"exact snippet","new":"replacement"}

Rules:
- Paths stay inside the workspace. Never use absolute paths or ..
- Read a file before you edit it.
- Prefer apply_patch for small edits. Use write_file for new files.
- old text in apply_patch must match the file exactly, once.
- After a tool call, stop and wait for the result. Do not invent file contents.
- When the task is done, reply in plain text with no tool call and a short summary of what changed.`;
}

export function parseToolCalls(text: string): AgentToolCall[] {
  const calls: AgentToolCall[] = [];
  for (const match of text.matchAll(TAG)) {
    try {
      const json = JSON.parse(match[1]) as {
        name?: string;
        arguments?: Record<string, unknown>;
      };
      if (!json.name) continue;
      calls.push({
        id: `text-${calls.length + 1}`,
        name: json.name,
        arguments: json.arguments ?? {},
        rawArguments: JSON.stringify(json.arguments ?? {}),
      });
    } catch {
      // ignore malformed tags
    }
  }
  return calls;
}

export function stripToolCalls(text: string): string {
  return text.replace(TAG, "").trim();
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // partial JSON while streaming
  }
  return {};
}

export function summarizeToolInput(name: string, args: Record<string, unknown>): string {
  if (name === "write_file") {
    const path = String(args.path ?? "");
    const content = String(args.content ?? "");
    return `${path} · ${content.length} chars`;
  }
  if (name === "apply_patch") {
    return String(args.path ?? "");
  }
  const text = JSON.stringify(args);
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

async function executeTool(
  root: string,
  call: AgentToolCall,
): Promise<string> {
  try {
    return await invoke<string>("run_agent_tool", {
      root,
      name: call.name,
      arguments: call.arguments,
    });
  } catch (e) {
    return `Error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

interface Turn {
  content: string;
  toolCalls: AgentToolCall[];
  toolsRejected: boolean;
}

async function streamTurn(opts: {
  baseUrl: string;
  messages: ApiMessage[];
  useTools: boolean;
  signal: AbortSignal;
  onPartial: (text: string) => void;
}): Promise<Turn> {
  const body: Record<string, unknown> = {
    messages: opts.messages,
    temperature: 0.2,
    max_tokens: 4096,
    stream: true,
  };
  if (opts.useTools) {
    body.tools = TOOLS;
    body.tool_choice = "auto";
  }

  const response = await fetch(`${opts.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: opts.signal,
  });

  if (!response.ok) {
    const text = await response.text();
    if (opts.useTools && response.status === 400) {
      return { content: "", toolCalls: [], toolsRejected: true };
    }
    throw new Error(`Agent request failed (${response.status}): ${text}`);
  }
  if (!response.body) {
    throw new Error("No response body from llama-server");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  const calls = new Map<number, { id: string; name: string; args: string }>();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const json = JSON.parse(data) as {
          choices?: Array<{
            delta?: {
              content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
        };
        const delta = json.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) {
          content += delta.content;
          opts.onPartial(stripToolCalls(content));
        }
        for (const call of delta.tool_calls ?? []) {
          const index = call.index ?? 0;
          const current = calls.get(index) ?? { id: "", name: "", args: "" };
          if (call.id) current.id = call.id;
          if (call.function?.name) current.name += call.function.name;
          if (call.function?.arguments) current.args += call.function.arguments;
          calls.set(index, current);
        }
      } catch {
        // skip malformed chunks
      }
    }
  }

  const toolCalls: AgentToolCall[] = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, call]) => call.name)
    .map(([, call], i) => ({
      id: call.id || `call-${i + 1}`,
      name: call.name,
      arguments: parseArgs(call.args),
      rawArguments: call.args,
    }));

  return { content, toolCalls, toolsRejected: false };
}

export async function runAgent(opts: {
  baseUrl: string;
  workspacePath: string;
  prompt: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  signal: AbortSignal;
  onThought: (text: string, done: boolean) => void;
  onTool: (name: string, input: string, output: string) => void;
  onAnswer: (text: string) => void;
}): Promise<void> {
  const messages: ApiMessage[] = [
    { role: "system", content: systemPrompt(opts.workspacePath) },
    ...opts.history.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: opts.prompt },
  ];

  let useTools = true;

  for (let step = 0; step < 12; step++) {
    if (opts.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const turn = await streamTurn({
      baseUrl: opts.baseUrl,
      messages,
      useTools,
      signal: opts.signal,
      onPartial: (text) => {
        if (text) opts.onThought(text, false);
      },
    });

    if (turn.toolsRejected) {
      useTools = false;
      step -= 1;
      continue;
    }

    const calls =
      turn.toolCalls.length > 0 ? turn.toolCalls : parseToolCalls(turn.content);
    const thought = stripToolCalls(turn.content);
    if (thought) opts.onThought(thought, true);

    if (calls.length === 0) {
      opts.onAnswer(thought || "Done.");
      return;
    }

    if (useTools && turn.toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: thought,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: { name: call.name, arguments: call.rawArguments || "{}" },
        })),
      });
    } else {
      messages.push({ role: "assistant", content: turn.content });
    }

    const notes: string[] = [];
    for (const call of calls) {
      if (opts.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const output = await executeTool(opts.workspacePath, call);
      const input = summarizeToolInput(call.name, call.arguments);
      opts.onTool(call.name, input, output);
      if (useTools && turn.toolCalls.length > 0) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: output,
        });
      } else {
        notes.push(`${call.name} (${input})\n${output}`);
      }
    }
    if (notes.length > 0) {
      messages.push({
        role: "user",
        content: `Tool results:\n\n${notes.join("\n\n")}`,
      });
    }
  }

  opts.onAnswer(
    "Stopped after 12 steps. Send another message if you want it to continue.",
  );
}
