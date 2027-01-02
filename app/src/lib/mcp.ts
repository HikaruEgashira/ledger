// MCP tools without a model: `codex app-server` calls them with the sign-in Codex already holds.
import { tmpdir } from "node:os";

export interface Mcp { call(server: string, tool: string, args: Record<string, unknown>): Promise<string>; close(): void }

/** The Codex binary of a runner command, or null for another runner. */
export const codexBinary = (command: string[]): string | null => command.find((a) => /(^|\/)codex$/.test(a)) ?? null;

/** A connector names a server loosely ("slack"); the configured server whose name contains it is the one. */
export function resolveServer(names: string[], want: string): string {
  const hits = names.filter((n) => n.toLowerCase().includes(want.toLowerCase()));
  const exact = hits.find((n) => n.toLowerCase() === want.toLowerCase());
  if (exact) return exact;
  if (hits.length !== 1) throw new Error(`${hits.length ? "several MCP servers match" : "no MCP server matches"} ${want}${hits.length ? `: ${hits.join(", ")}` : ""}`);
  return hits[0]!;
}

const CALL_MS = 90_000;
export async function openMcp(codex: string): Promise<Mcp> {
  const list = Bun.spawnSync([codex, "mcp", "list", "--json"], { stderr: "ignore" });
  const names = (JSON.parse(list.stdout.toString()) as { name: string; enabled?: boolean }[]).filter((s) => s.enabled !== false).map((s) => s.name);
  const p = Bun.spawn([codex, "app-server"], { cwd: tmpdir(), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  const fail = (why: string) => { for (const w of waiting.values()) w.reject(new Error(why)); waiting.clear(); };
  void (async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of p.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.method || m.id === undefined) continue;
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) w?.reject(new Error(String(m.error.message ?? JSON.stringify(m.error)))); else w?.resolve(m.result);
      }
    }
  })().catch((e) => fail(String(e))).finally(() => fail("codex app-server ended"));
  let id = 0;
  const send = (o: object) => { p.stdin.write(`${JSON.stringify(o)}\n`); p.stdin.flush(); };
  const request = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const n = ++id, timer = setTimeout(() => { waiting.delete(n); reject(new Error(`${method} timed out`)); }, CALL_MS);
    waiting.set(n, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    send({ id: n, method, params });
  });
  const close = () => { p.kill(); };
  try {
    await request("initialize", { clientInfo: { name: "ledger", version: "1" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    const threadId = (await request("thread/start", { ephemeral: true, sandbox: "read-only", approvalPolicy: "never" })).thread.id;
    const once = async (server: string, tool: string, args: object) => {
      const r = await request("mcpServer/tool/call", { threadId, server, tool, arguments: args });
      const text = (r.content ?? []).map((c: any) => c.text ?? "").join("\n");
      if (r.isError) throw new Error(`${tool}: ${text.slice(0, 300)}`);
      return text;
    };
    return {
      close,
      async call(server, tool, args) {
        const name = resolveServer(names, server);
        // Reads only, so a dropped connection or a rate limit is worth one more try.
        try { return await once(name, tool, args); } catch { await Bun.sleep(3000); return once(name, tool, args); }
      },
    };
  } catch (e) { close(); throw e; }
}
