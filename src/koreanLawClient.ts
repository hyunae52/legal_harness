import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { dirname, isAbsolute } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { sourceToolLabel } from "./sourceAccounting.js";
import { positiveLimit } from './resourceBudgets.js';

export function assertNoOutputPath(args: unknown): void {
  const hasKey = (v: unknown) => Boolean(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some(k => k.toLowerCase() === 'outputpath'));
  if (hasKey(args) || (args && typeof args === 'object' && !Array.isArray(args) && hasKey((args as Record<string, unknown>).params))) {
    throw new LawMcpError(400, "INVALID_INPUT", "Local file output (outputPath) is disabled on the remote server.");
  }
}

export class LawMcpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly result?: CallToolResult,
  ) {
    super(message);
    this.name = "LawMcpError";
  }
}

export interface LawMcpOptions {
  server: StdioServerParameters;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  maxConcurrentCalls: number;
  releaseVersion?: string;
  /** The NTS public-data provider does not use a law.go.kr OC credential. */
  credentialPolicy?: 'law_oc' | 'none';
  providerName?: string;
}

type Connection = {
  client: Client;
  transport: StdioClientTransport;
  tools: Tool[];
  ready: boolean;
  retiring?: Promise<void>;
};

function remainingBeforeDispatch(deadline: number) {
  const ms = Math.ceil(deadline - performance.now());
  if (!(ms > 0)) throw new LawMcpError(504, 'MCP_TIMEOUT', 'Legal retrieval expired before dispatch.');
  return ms;
}

/** With both identifiers the provider caches by MST but resolves the history by
 * lawId. Reject the ambiguous input before it can affect a later MST-only read. */
export function assertStatuteSelector(tool: string, args: Record<string, unknown>) {
  if (sourceToolLabel(tool, args) !== 'get_law_text') return;
  const selector = tool === 'execute_tool' ? args.params as Record<string, unknown> | undefined : args;
  if (selector?.efYd && selector.mst && selector.lawId)
    throw new LawMcpError(400, 'INVALID_INPUT', 'efYd 조회에는 mst와 lawId 중 하나만 지정하세요.');
}

/** One managed child process per Express worker. No upstream modules are imported. */
export class KoreanLawClient {
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private retiring?: Promise<void>;
  private stopped = false;
  private activeCalls = 0;

  constructor(private readonly options: LawMcpOptions) {}

  get releaseVersion(): string | undefined {
    return this.options.releaseVersion ?? this.connection?.client.getServerVersion()?.version;
  }
  get requestTimeoutMs() { return this.options.requestTimeoutMs; }

  private async retire(connection: Connection): Promise<void> {
    if (connection.retiring) return connection.retiring;
    connection.ready = false;
    if (this.connection === connection) this.connection = undefined;
    const retiring = Promise.resolve().then(async () => {
      await connection.client.close().catch(() => undefined);
      // Also handles spawn failures before the SDK attaches its transport.
      await connection.transport.close().catch(() => undefined);
    });
    connection.retiring = retiring;
    this.retiring = retiring;
    await retiring;
    if (this.retiring === retiring) this.retiring = undefined;
  }

  private async openConnection(): Promise<Connection> {
    const client = new Client({ name: "k-tax-express", version: "2.0.0" });
    const transport = new StdioClientTransport({
      ...this.options.server,
      stderr: "pipe",
      maxBufferSize: 4 * 1024 * 1024,
    });
    // Drain diagnostics without forwarding credentials or corrupting MCP stdout.
    transport.stderr?.on("data", () => {});
    const connection: Connection = { client, transport, tools: [], ready: false };
    this.connection = connection;
    client.onclose = () => {
      connection.ready = false;
      if (this.connection === connection) this.connection = undefined;
    };
    client.onerror = () => { void this.retire(connection); };

    const deadline = performance.now() + this.options.connectTimeoutMs;
    const remaining = () => remainingBeforeDispatch(deadline);
    try {
      await client.connect(transport, { timeout: remaining() });
      if (this.releaseVersion && client.getServerVersion()?.version !== this.releaseVersion) {
        throw new Error("MCP executable version does not match the selected release");
      }
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: remaining() });
        connection.tools.push(...page.tools);
        cursor = page.nextCursor;
        if (connection.tools.length > 1000 || (cursor && (seenCursors.has(cursor) || seenCursors.size >= 20))) {
          throw new Error("Invalid upstream tool pagination");
        }
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
      if (this.stopped || this.connection !== connection) throw new Error("Connection closed during startup");
      connection.ready = true;
      return connection;
    } catch (error) {
      await this.retire(connection);
      throw new LawMcpError(503, "MCP_UNAVAILABLE", `${this.options.providerName ?? 'korean-law-mcp'} could not start or initialize.`);
    }
  }

  private async getConnection(deadline = Infinity): Promise<Connection> {
    // Hold capacity through cleanup and check the deadline before any spawn.
    await this.retiring;
    remainingBeforeDispatch(deadline);
    if (this.stopped) throw new LawMcpError(503, "MCP_CLOSED", "The legal MCP client is shutting down.");
    if (this.connection?.ready) return this.connection;
    // Startup owns its timeout, cleanup and shared promise, even when its first
    // waiter expires. An individual waiter can only stop waiting for startup.
    this.connecting ??= this.openConnection().finally(() => { this.connecting = undefined; });
    if (deadline === Infinity) return this.connecting;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.connecting, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LawMcpError(504, 'MCP_TIMEOUT', 'Legal retrieval expired during startup.')),
          remainingBeforeDispatch(deadline));
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async listTools(waitMs?: number) {
    // Do not open a new child for a discovery request that expired during retirement.
    const deadline = waitMs === undefined ? Infinity : performance.now() + waitMs;
    const connection = await this.getConnection(deadline);
    remainingBeforeDispatch(deadline);
    return { server: connection.client.getServerVersion(), tools: connection.tools };
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = this.options.requestTimeoutMs) {
    assertNoOutputPath(args);
    assertStatuteSelector(name, args);
    if (this.options.credentialPolicy !== 'none' && !this.options.server.env?.LAW_OC) {
      throw new LawMcpError(503, "MCP_NOT_CONFIGURED", "Set LAW_OC on the Express server before requesting legal data.");
    }
    // Keep this slot until work ends, even if the HTTP caller disconnects.
    if (this.activeCalls >= this.options.maxConcurrentCalls) {
      throw new LawMcpError(429, "MCP_AT_CAPACITY", "Legal retrieval is at capacity. Please retry later.");
    }
    const budgetMs = Math.min(this.options.requestTimeoutMs, Math.floor(timeoutMs));
    if (!(budgetMs > 0)) throw new LawMcpError(504, 'MCP_TIMEOUT', 'Legal retrieval expired before dispatch.');
    this.activeCalls++;
    const deadline = performance.now() + budgetMs;
    try {
      const connection = await this.getConnection(deadline);
      if (!connection.tools.some(tool => tool.name === name)) {
        throw new LawMcpError(400, "MCP_UNKNOWN_TOOL", "Tool is not advertised by the selected provider. See /api/tools.");
      }
      // Startup can settle before an overdue timer gets to run. Never issue a late RPC.
      return await this.invoke(connection, name, args, remainingBeforeDispatch(deadline));
    } finally {
      this.activeCalls--;
    }
  }

  private async invoke(connection: Connection, name: string, args: Record<string, unknown>, remaining: number) {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => reject(new McpError(ErrorCode.RequestTimeout, 'Legal retrieval deadline exceeded')), remaining);
    });
    try {
      const response = await Promise.race([connection.client.callTool({ name, arguments: args }, CallToolResultSchema, {
        timeout: remaining,
        maxTotalTimeout: remaining,
        resetTimeoutOnProgress: false,
      }), expired]);
      const result = CallToolResultSchema.parse(response);
      if (result.isError) {
        throw new LawMcpError(502, "MCP_TOOL_ERROR", "The selected provider reported a tool failure.", result);
      }
      return {
        kind: "retrieval" as const,
        tool: name,
        server: connection.client.getServerVersion(),
        retrieved_at: new Date().toISOString(),
        // Retain text, resource links, structured content and upstream metadata.
        result,
      };
    } catch (error) {
      if (error instanceof LawMcpError) throw error;
      if (error instanceof McpError && error.code === ErrorCode.InvalidParams) {
        throw new LawMcpError(400, "MCP_INVALID_ARGUMENTS", "Arguments do not match the upstream tool. See /api/tools.");
      }
      // A timed-out child may still be doing network work. Retire the process
      // before permitting a fresh connection; never automatically replay calls.
      await this.retire(connection);
      if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
        throw new LawMcpError(504, "MCP_TIMEOUT", "Legal retrieval timed out; the MCP process was reset.");
      }
      throw new LawMcpError(502, "MCP_CONNECTION_ERROR", "The legal MCP connection failed. A new request can reconnect.");
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.connection) await this.retire(this.connection);
    await this.connecting?.catch(() => undefined);
    await this.retiring;
  }
}

const ConnectTimeoutSchema = z.coerce.number().int().min(100).max(60_000);
const RequestTimeoutSchema = z.coerce.number().int().min(100).max(60_000);

export const McpReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  entrypoint: z.string().refine(isAbsolute, "MCP entrypoint must be an absolute path"),
}).strict();

export function koreanLawOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): LawMcpOptions {
  // Resolve the executable path without importing/evaluating upstream source.
  const release = env.KOREAN_LAW_MCP_RELEASE_FILE
    ? McpReleaseSchema.parse(JSON.parse(readFileSync(env.KOREAN_LAW_MCP_RELEASE_FILE, "utf8")))
    : undefined;
  if (release && (env.KOREAN_LAW_MCP_COMMAND || env.KOREAN_LAW_MCP_ARGS || env.KOREAN_LAW_MCP_CWD)) {
    throw new Error("Use KOREAN_LAW_MCP_RELEASE_FILE or manual MCP command settings, not both.");
  }
  const entrypoint = release?.entrypoint ?? fileURLToPath(import.meta.resolve("korean-law-mcp"));
  const command = env.KOREAN_LAW_MCP_COMMAND || process.execPath;
  let args = [entrypoint, "--mode", "stdio"];
  if (env.KOREAN_LAW_MCP_COMMAND && !env.KOREAN_LAW_MCP_ARGS) {
    throw new Error("KOREAN_LAW_MCP_COMMAND requires KOREAN_LAW_MCP_ARGS (a JSON string array).");
  }
  if (env.KOREAN_LAW_MCP_ARGS) {
    args = z.array(z.string()).max(32).parse(JSON.parse(env.KOREAN_LAW_MCP_ARGS));
  }
  const childEnv: Record<string, string> = {};
  // Do not inherit Express's Supabase/GitHub credentials or NODE_OPTIONS.
  for (const key of ["LAW_API_PROTOCOL", "MCP_MAX_UPSTREAM_REQUESTS", "MCP_MAX_UPSTREAM_BODY_BYTES",
    "MCP_MAX_TOTAL_UPSTREAM_BODY_BYTES", "MCP_MAX_TOOL_RESPONSE_CHARS"]) {
    if (env[key]) childEnv[key] = env[key];
  }
  childEnv.LAW_OC = env.LAW_OC || env.KOREAN_LAW_API_KEY || "";
  return {
    server: {
      command,
      args,
      env: childEnv,
      // Avoid loading the application's .env in the child process.
      cwd: env.KOREAN_LAW_MCP_CWD || dirname(entrypoint),
    },
    connectTimeoutMs: ConnectTimeoutSchema.parse(env.KOREAN_LAW_MCP_CONNECT_TIMEOUT_MS || 60_000),
    requestTimeoutMs: RequestTimeoutSchema.parse(env.KOREAN_LAW_MCP_TIMEOUT_MS || 60_000),
    maxConcurrentCalls: positiveLimit(env.KOREAN_LAW_MCP_MAX_CONCURRENT_CALLS, 3),
    releaseVersion: release?.version,
  };
}

export function createKoreanLawClient(): KoreanLawClient {
  return new KoreanLawClient(koreanLawOptionsFromEnv());
}
