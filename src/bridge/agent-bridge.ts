import { appendFileSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { atomicWrite } from "../jobs/store.js";
import { expireQuestion, QUESTION_EXPIRED_INSTRUCTION } from '../jobs/question-expiry.js';
import {
  claimQuestionAsync,
  readAnswerFile,
  releaseQuestionAsync,
} from "../jobs/question-claim.js";

const askSchema = z.object({
  question: z.string().trim().min(1).max(20000),
  options: z.array(z.string().max(500)).max(50).optional(),
  timeoutSec: z.number().positive().max(86400).default(1800),
});
const noteSchema = z.object({ note: z.string().trim().min(1).max(20000) });

export function createBridge(home?: string, jobId?: string) {
  if (!home || !jobId) {
    const server = new Server(
      { name: "agent-bridge", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
      throw new McpError(ErrorCode.MethodNotFound, "No worker job environment");
    });
    return server;
  }
  if (!/^[a-zA-Z0-9-]+$/.test(jobId))
    throw new Error("AGENT_JOB_ID is invalid");
  const dir = join(resolve(home), "jobs", jobId);
  if (!statSync(dir).isDirectory())
    throw new Error("AGENT_JOB_ID directory is missing");
  const server = new Server(
    { name: "agent-bridge", version: "1" },
    { capabilities: { tools: {} } },
  );
  let asking = false;
  const questionPath = join(dir, "question.json");
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "ask_orchestrator",
        description:
          "Ask the orchestrator a question and wait for its answer. It may be shown to the user. Omit timeoutSec unless a short deadline is essential: the orchestrator may take minutes to answer. Expiry stops the turn and pauses the job until answered.",
        inputSchema: {
          type: "object",
          properties: {
            question: { type: "string" },
            options: { type: "array", items: { type: "string" } },
            timeoutSec: { type: "number", default: 1800, maximum: 86400 },
          },
          required: ["question"],
        },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      {
        name: "report_progress",
        description:
          "Send the orchestrator a milestone note and return immediately.",
        inputSchema: {
          type: "object",
          properties: { note: { type: "string" } },
          required: ["note"],
        },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.name === "report_progress") {
      const { note } = noteSchema.parse(request.params.arguments);
      appendFileSync(
        join(dir, "notes.ndjson"),
        JSON.stringify({ ts: Date.now(), note }) + "\n",
      );
      return { content: [{ type: "text", text: "Progress reported." }] };
    }
    if (request.params.name !== "ask_orchestrator")
      throw new McpError(ErrorCode.MethodNotFound, "Unknown bridge tool");
    const { question, options, timeoutSec } = askSchema.parse(
      request.params.arguments,
    );
    if (asking)
      throw new McpError(
        ErrorCode.InvalidRequest,
        "A question is already awaiting an answer",
      );
    const id = randomUUID();
    if (
      !(await claimQuestionAsync(dir, {
        owner: "bridge",
        id,
        ts: Date.now(),
        timeoutMs: timeoutSec * 1000,
      }))
    )
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Another question is already awaiting an answer",
      );
    asking = true;
    const answerPath = join(dir, `answer-${id}.json`);
    try {
      atomicWrite(
        questionPath,
        JSON.stringify({ id, question, options, askedAt: Date.now() }),
      );
      const { text, expired } = await new Promise<{ text: string; expired: boolean }>((resolveAnswer, reject) => {
        let timer: NodeJS.Timeout;
        let deadline: NodeJS.Timeout;
        const expiresAt = Date.now() + timeoutSec * 1000;
        const cleanup = () => {
          clearInterval(timer);
          clearTimeout(deadline);
          extra.signal.removeEventListener('abort', abort);
        };
        const abort = () => {
          cleanup();
          reject(new McpError(ErrorCode.InvalidRequest, 'Bridge question cancelled'));
        };
        const check = () => {
          try {
            const answer = readAnswerFile(answerPath);
            if (answer !== undefined) {
              cleanup();
              resolveAnswer({ text: answer, expired: false });
            } else if (Date.now() >= expiresAt && expireQuestion(dir, id)) {
              cleanup();
              resolveAnswer({ text: QUESTION_EXPIRED_INSTRUCTION, expired: true });
            }
          } catch (error) {
            // A temporarily unreadable decision is not proof of expiry. Keep polling.
            if (['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
            cleanup();
            reject(error);
          }
        };
        timer = setInterval(check, 2000);
        deadline = setTimeout(check, timeoutSec * 1000);
        extra.signal.addEventListener('abort', abort, { once: true });
        if (extra.signal.aborted) abort();
        else check();
      });
      // Keep the tool call outstanding while the owning manager interrupts/kills the worker.
      // Returning to a live worker would permit another tool call before the next sampler tick.
      if (expired) {
        let managed = true;
        try { statSync(join(dir, 'meta.json')); }
        catch (error) { managed = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
        // Metadata can settle before tree termination is confirmed. Never release an expired
        // call back to a managed worker, even during cancellation; its owner kills this process.
        if (managed) await new Promise<never>((_, reject) => {
          const abort = () => reject(new McpError(ErrorCode.InvalidRequest, 'Expired question cancelled'));
          extra.signal.addEventListener('abort', abort, { once: true });
          if (extra.signal.aborted) abort();
        });
      }
      return { content: [{ type: "text", text }] };
    } finally {
      asking = false;
      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            if (JSON.parse(readFileSync(questionPath, "utf8")).id === id)
              unlinkSync(questionPath);
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT") break;
            if (!["EBUSY", "EPERM"].includes(code ?? "") || attempt === 4)
              throw error;
            await new Promise((resolve) =>
              setTimeout(resolve, 50 * (attempt + 1)),
            );
          }
        }
      } catch (error) {
        process.stderr.write(`Bridge question cleanup: ${String(error)}\n`);
      } finally {
        await releaseQuestionAsync(dir, id);
      }
    }
  });
  return server;
}

async function main() {
  const { AGENTS_JOBS_HOME: home, AGENT_JOB_ID: id } = process.env;
  const server = createBridge(home, id);
  process.stdin.once("end", () => void server.close());
  process.stdin.once("close", () => void server.close());
  process.stdout.once("error", () => void server.close());
  await server.connect(new StdioServerTransport());
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main().catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
}
