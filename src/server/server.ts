import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { DEFAULT_GEMINI_DECISION_MODEL, GEMINI_DECISION_AGENT_ID } from "../agents/gemini-decision.js";
import { DEFAULT_OPENAI_DECISION_MODEL, OPENAI_DECISION_AGENT_ID } from "../agents/openai-decision.js";
import { datasetStats, validateDataset } from "../benchmark/dataset-tools.js";
import { canonicalJson } from "../mjai/tiles.js";
import { createModelRegistry, loadModelRegistry } from "../providers/registry.js";
import { listPublishedBenchmarks, publishBenchmark } from "../publish/benchmark.js";
import { webDashboardCss, webDashboardHtml, webDashboardJs } from "./dashboard.js";
import { runHealth } from "./health.js";
import { RunManager, type CreateRunInput } from "./run-manager.js";
import { buildResearchSnapshots, buildResearchTrends, buildRunComparison } from "./research.js";
import { EXPERIMENT_TEMPLATES } from "./templates.js";

export interface WebServerOptions {
  manager: RunManager;
  host?: string;
  port?: number;
  projectRoot?: string;
}

export interface WebServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  listen(): Promise<number>;
  close(): Promise<void>;
}

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function commonHeaders(contentType: string, length: number): Record<string, string | number> {
  return {
    "Content-Type": contentType,
    "Content-Length": length,
    "Cache-Control": "no-store",
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
  };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, commonHeaders("application/json; charset=utf-8", Buffer.byteLength(body)));
  response.end(body);
}

function text(response: ServerResponse, contentType: string, body: string): void {
  response.writeHead(200, commonHeaders(contentType, Buffer.byteLength(body)));
  response.end(body);
}

function binary(response: ServerResponse, contentType: string, body: Buffer): void {
  response.writeHead(200, commonHeaders(contentType, body.byteLength));
  response.end(body);
}

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > 1_048_576) {
      const error = new Error("request body is too large") as Error & { statusCode?: number };
      error.statusCode = 413;
      throw error;
    }
    chunks.push(bytes);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("request body must be valid JSON");
  }
}

function contentType(path: string): string {
  const extension = extname(path).toLowerCase();
  if (extension === ".json" || extension === ".jsonl") return "application/json; charset=utf-8";
  if (extension === ".md" || extension === ".log" || extension === ".txt") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function models(projectRoot: string): Promise<Record<string, unknown>> {
  const candidates = ["models.yaml", "models.yml", "models.example.yaml"];
  const source = (await Promise.all(candidates.map(async (name) => ({ name, found: await exists(join(projectRoot, name)) }))))
    .find(({ found }) => found)?.name;
  const registry = source ? await loadModelRegistry(join(projectRoot, source)) : createModelRegistry();
  const geminiModel = process.env.GEMINI_DECISION_MODEL?.trim() || DEFAULT_GEMINI_DECISION_MODEL;
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const geminiEntry = {
    id: GEMINI_DECISION_AGENT_ID,
    provider: "gemini",
    model: geminiModel,
    configured: geminiConfigured,
    availability: geminiConfigured ? "available" : "missing-credentials",
    adapter: "decisions",
    fingerprint: createHash("sha256")
      .update(canonicalJson({ id: GEMINI_DECISION_AGENT_ID, provider: "gemini", model: geminiModel }), "utf8")
      .digest("hex"),
  };
  const openAiDecisionModel = process.env.OPENAI_DECISION_MODEL?.trim() || DEFAULT_OPENAI_DECISION_MODEL;
  const openAiDecisionConfigured = Boolean(process.env.OPENAI_API_KEY?.trim());
  const openAiDecisionEntry = {
    id: OPENAI_DECISION_AGENT_ID,
    provider: "openai",
    model: openAiDecisionModel,
    configured: openAiDecisionConfigured,
    availability: openAiDecisionConfigured ? "available" : "missing-credentials",
    adapter: "decisions",
    fingerprint: createHash("sha256")
      .update(canonicalJson({ id: OPENAI_DECISION_AGENT_ID, provider: "openai", model: openAiDecisionModel }), "utf8")
      .digest("hex"),
  };
  return {
    registryHash: registry.hash,
    source: source ?? "built-in",
    models: [
      ...[...registry.models.values()].map((model) => {
        const configured = [model.apiKeyEnv, ...Object.values(model.headers ?? {}).map(({ env }) => env)]
          .every((name) => Boolean(process.env[name]));
        return {
          id: model.id,
          provider: model.provider,
          model: model.model,
          configured,
          availability: configured ? "available" : "missing-credentials",
          adapter: model.provider === "openai" ? "responses" : model.provider === "anthropic" ? "messages" : `chat-completions/${model.requestMode}`,
          ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
          ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
          ...(model.requestMode ? { requestMode: model.requestMode } : {}),
          fingerprint: model.fingerprint,
        };
      }),
      geminiEntry,
      openAiDecisionEntry,
    ],
  };
}

async function datasets(projectRoot: string): Promise<Array<Record<string, unknown>>> {
  const root = join(projectRoot, "datasets");
  try {
    const result: Array<Record<string, unknown>> = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isFile() || (!entry.name.endsWith(".jsonl") && !entry.name.endsWith(".jsonl.gz"))) continue;
      const path = join(root, entry.name);
      const [fileStat, bytes] = await Promise.all([stat(path), readFile(path)]);
      const base = {
        path: `datasets/${entry.name}`,
        name: entry.name,
        bytes: fileStat.size,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        role: /calibration/i.test(entry.name) ? "calibration" : /evaluation|eval/i.test(entry.name) ? "evaluation" : "general",
      };
      try {
        const stats = await datasetStats(path);
        try {
          await validateDataset(path);
          result.push({ ...base, valid: true, ...stats });
        } catch (error) {
          result.push({ ...base, valid: false, ...stats, error: error instanceof Error ? error.message : String(error) });
        }
      } catch (error) {
        result.push({ ...base, valid: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return result.sort((left, right) => String(left.path).localeCompare(String(right.path)));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function proxyLive(request: IncomingMessage, response: ServerResponse, liveUrl: string, path: string, search: string): Promise<void> {
  const target = new URL(path + search, liveUrl);
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.once("close", abort);
  try {
    const lastEventId = request.headers["last-event-id"];
    const upstream = await fetch(target, {
      method: request.method ?? "GET",
      signal: controller.signal,
      ...(typeof lastEventId === "string" ? { headers: { "Last-Event-ID": lastEventId } } : {}),
    });
    response.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream",
      "Cache-Control": "no-store",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      ...(upstream.headers.get("x-accel-buffering") ? { "X-Accel-Buffering": upstream.headers.get("x-accel-buffering")! } : {}),
    });
    if (!upstream.body) {
      response.end();
      return;
    }
    const reader = upstream.body.getReader();
    while (!response.writableEnded) {
      const chunk = await reader.read();
      if (chunk.done) break;
      response.write(Buffer.from(chunk.value));
    }
    if (!response.writableEnded) response.end();
  } catch (error) {
    if (controller.signal.aborted) return;
    throw error;
  } finally {
    request.off("close", abort);
  }
}

export function createWebServer(options: WebServerOptions): WebServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3_001;
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("web server port must be an integer from 0 to 65535");
  const server = createServer((request, response) => {
    void handle(request, response, options.manager, projectRoot).catch((error: unknown) => {
      if (response.headersSent) return response.destroy(error instanceof Error ? error : undefined);
      const status = error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : error && typeof error === "object" && "code" in error && error.code === "ENOENT" ? 404 : 400;
      json(response, status, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  let actualPort = port;
  return {
    server,
    host,
    get port() { return actualPort; },
    listen: () => new Promise<number>((resolvePromise, reject) => {
      const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("web server did not expose a TCP address"));
        actualPort = address.port;
        resolvePromise(actualPort);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    }),
    close: async () => {
      await options.manager.close();
      if (!server.listening) return;
      server.closeAllConnections?.();
      await new Promise<void>((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
    },
  };
}

async function handle(request: IncomingMessage, response: ServerResponse, manager: RunManager, projectRoot: string): Promise<void> {
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "POST") return json(response, 405, { error: "method not allowed" });
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/" || url.pathname === "/new" || url.pathname === "/compare" || url.pathname === "/published" || url.pathname === "/models" || url.pathname === "/datasets" || /^\/runs\/[^/]+$/.test(url.pathname)) {
    return text(response, "text/html; charset=utf-8", webDashboardHtml);
  }
  if (url.pathname === "/assets/web.js") return text(response, "text/javascript; charset=utf-8", webDashboardJs);
  if (url.pathname === "/assets/web.css") return text(response, "text/css; charset=utf-8", webDashboardCss);
  if (url.pathname === "/api/health") return json(response, 200, { ok: true });
  if (url.pathname === "/api/models") {
    if (method !== "GET") return json(response, 405, { error: "method not allowed" });
    return json(response, 200, await models(projectRoot));
  }
  if (url.pathname === "/api/datasets") {
    if (method !== "GET") return json(response, 405, { error: "method not allowed" });
    return json(response, 200, await datasets(projectRoot));
  }
  if (url.pathname === "/api/benchmarks") {
    if (method !== "GET") return json(response, 405, { error: "method not allowed" });
    return json(response, 200, { benchmarks: await listPublishedBenchmarks(projectRoot) });
  }
  if (url.pathname === "/api/templates") {
    if (method !== "GET") return json(response, 405, { error: "method not allowed" });
    return json(response, 200, { templates: EXPERIMENT_TEMPLATES });
  }
  if (url.pathname === "/api/research/dashboard") {
    if (method !== "GET") return json(response, 405, { error: "method not allowed" });
    const completed = (await manager.store.list()).filter((run) => run.status === "completed").slice(0, 30);
    const inputs = await Promise.all(completed.map(async (run) => ({ run, result: await manager.store.result(run.id) })));
    return json(response, 200, { snapshots: buildResearchSnapshots(inputs), trends: buildResearchTrends(inputs) });
  }
  if (url.pathname === "/api/runs/compare") {
    if (method !== "GET") return json(response, 405, { error: "method not allowed" });
    const ids = (url.searchParams.get("ids") ?? "").split(",").map((value) => value.trim()).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw new Error("compare run IDs must be unique");
    const inputs = await Promise.all(ids.map(async (id) => ({ run: await manager.store.get(id), result: await manager.store.result(id) })));
    return json(response, 200, buildRunComparison(inputs));
  }
  if (url.pathname === "/api/runs") {
    if (method === "GET") return json(response, 200, await manager.store.list());
    const input = await body(request);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("run input must be an object");
    return json(response, 202, await manager.start(input as CreateRunInput));
  }
  const liveMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/(snapshot|events|control(?:\/(?:pause|resume|step))?)$/);
  if (liveMatch) {
    const id = decodeURIComponent(liveMatch[1]!);
    const resource = liveMatch[2]!;
    const isMutation = resource !== "snapshot" && resource !== "events" && resource !== "control";
    if ((isMutation && method !== "POST") || (!isMutation && method !== "GET")) return json(response, 405, { error: "method not allowed" });
    const run = await manager.store.get(id);
    if (!run.liveUrl || run.status !== "running") return json(response, 409, { error: "live view is not available for this run" });
    const upstreamPath = resource === "snapshot" ? "/api/snapshot" : resource === "events" ? "/api/events" : `/api/${resource}`;
    await proxyLive(request, response, run.liveUrl, upstreamPath, url.search);
    return;
  }
  const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)(?:\/(cancel|replay|publish|health|report|artifacts|artifact|games))?$/);
  if (!runMatch) return json(response, 404, { error: "not found" });
  const id = decodeURIComponent(runMatch[1]!);
  const action = runMatch[2];
  if (!action && method === "GET") {
    const [run, artifacts, result, published] = await Promise.all([
      manager.store.get(id),
      manager.store.artifacts(id),
      manager.store.result(id),
      listPublishedBenchmarks(projectRoot),
    ]);
    return json(response, 200, { run, artifacts, published: published.filter((item) => item.manifest.sourceRunId === id), ...(result === undefined ? {} : { result }) });
  }
  if (action === "cancel" && method === "POST") return json(response, 200, await manager.cancel(id));
  if (action === "replay" && method === "POST") return json(response, 200, { url: await manager.startReplay(id) });
  if (action === "health" && method === "GET") {
    const run = await manager.store.get(id);
    return json(response, 200, await runHealth(manager.store, run));
  }
  if (action === "publish" && method === "POST") {
    const input = await body(request);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("publish input must be an object");
    const values = input as Record<string, unknown>;
    if (values.category !== undefined && typeof values.category !== "string") throw new Error("category must be a string");
    if (values.slug !== undefined && typeof values.slug !== "string") throw new Error("slug must be a string");
    return json(response, 201, await publishBenchmark({
      projectRoot,
      store: manager.store,
      runId: id,
      ...(typeof values.category === "string" ? { category: values.category } : {}),
      ...(typeof values.slug === "string" ? { slug: values.slug } : {}),
    }));
  }
  if (action === "report" && method === "GET") {
    const result = await manager.store.result(id);
    return result === undefined ? json(response, 404, { error: "result is not available" }) : json(response, 200, result);
  }
  if (action === "artifacts" && method === "GET") return json(response, 200, await manager.store.artifacts(id));
  if (action === "artifact" && method === "GET") {
    const path = url.searchParams.get("path");
    if (!path) throw new Error("artifact path is required");
    return binary(response, contentType(path), await manager.store.readArtifact(id, path));
  }
  if (action === "games" && method === "GET") {
    try {
      const raw = (await manager.store.readArtifact(id, "games.jsonl")).toString("utf8");
      return json(response, 200, raw.split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return json(response, 200, []);
      throw error;
    }
  }
  return json(response, 405, { error: "method not allowed" });
}
