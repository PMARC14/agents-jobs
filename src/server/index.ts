#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  SetLevelRequestSchema,
  CallToolRequest,
  ListToolsRequest,
  SetLevelRequest,
  Tool,
  CallToolResult,
  CreateTaskResult,
} from '@modelcontextprotocol/sdk/types.js';
import { installRequestErrorReporting, trafficLog } from './traffic-log.js';
import { Logger } from './logger.js';
import { PROTOCOL, ToolArguments } from './types.js';

import {
  getToolDefinitions,
  executeTool,
  toolExists,
  jobManagers,
  connectors,
  managerForTool,
} from './tools.js';
import { ProgressReporter } from './progress.js';
import { executeJobWatch, needsJobWatch } from './job-watch-progress.js';
import { registerMcpTasks, TaskStdioTransport } from './mcp-tasks.js';
import { SERVER_CAPABILITIES as capabilities, SERVER_INFO, takeEarlyInput } from './discover.js';
import { registerResources } from './resources.js';
import { linkViewer, supportsApps } from './mcp-apps.js';
import { toolErrorResult } from './errors.js';
import { JobError } from '../jobs/errors.js';
import {
  configureClients,
  hiddenForCurrentClient,
  hiddenForRequest,
  refusalForRequest,
  setClientName,
} from './self-connector.js';

const server = new Server(SERVER_INFO, { capabilities });
installRequestErrorReporting(server);
const prefixOf = (id: string) => connectors.find(entry => entry.id === id)?.prefix;
// Requests can arrive before notifications/initialized, so the initialize name is read lazily.
configureClients({
  prefixes: connectors.map(entry => entry.prefix),
  initializeName: () => server.getClientVersion()?.name,
});
server.oninitialized = () => {
  const name = server.getClientVersion()?.name;
  setClientName(name);
  Logger.debug(
    `client: ${name ?? 'unknown'}; hidden tools: ${[...hiddenForCurrentClient(prefixOf)].join(', ') || 'none'}`
  );
};
const mcpTasks = registerMcpTasks(
  server,
  connectors.map(entry => entry.prefix),
  Object.fromEntries(connectors.map(entry => [entry.prefix, jobManagers[entry.id]])),
  {
    capabilities,
    stopRefused: params => refusalForRequest('agent_stop', prefixOf, params),
  }
);

registerResources(server, Object.values(jobManagers)[0]!.store);

function startProgressUpdates(operationName: string, progressToken?: string | number) {
  // Per-request state
  const state = {
    isProcessing: true,
    currentOperationName: operationName,
    latestOutput: '',
  };

  const reporter = new ProgressReporter(progressToken, async params => {
    try {
      await server.notification({ method: PROTOCOL.NOTIFICATIONS.PROGRESS, params });
    } catch (error) {
      Logger.error('Failed to send progress notification:', error);
    }
  });

  void reporter.send(`Starting ${operationName}`);

  // Keep client alive with periodic updates
  const progressInterval = setInterval(async () => {
    if (state.isProcessing && progressToken !== undefined) {
      // Include latest output if available
      const baseMessage = `${operationName} is working`;
      const outputPreview = state.latestOutput.slice(-150).trim(); // Last 150 chars
      const message = outputPreview
        ? `${baseMessage}\n📝 Output: ...${outputPreview}`
        : baseMessage;

      await reporter.send(message);
    } else if (!state.isProcessing) {
      clearInterval(progressInterval);
    }
  }, PROTOCOL.KEEPALIVE_INTERVAL); // Every 25 seconds

  return { interval: progressInterval, progressToken, state, reporter };
}

async function stopProgressUpdates(
  progressData: {
    interval: NodeJS.Timeout;
    reporter: ProgressReporter;
    progressToken?: string | number;
    state?: any;
  },
  success: boolean = true
): Promise<void> {
  const operationName = progressData.state?.currentOperationName || ''; // Get from state
  if (progressData.state) {
    progressData.state.isProcessing = false;
  }
  clearInterval(progressData.interval);

  // Sent before the result: a client drops progress for a request that has been answered.
  await progressData.reporter.send(
    success ? `${operationName} completed successfully` : `${operationName} failed`
  );
}
// logging/setLevel
server.setRequestHandler(
  SetLevelRequestSchema,
  async (request: SetLevelRequest): Promise<Record<string, never>> => {
    Logger.setLevel(request.params.level);
    Logger.debug(`Log level updated to '${request.params.level}' via client request.`);
    return {};
  }
);

// tools/list
server.setRequestHandler(
  ListToolsRequestSchema,
  async (_request: ListToolsRequest): Promise<{ tools: Tool[] }> => {
    const hidden = hiddenForRequest(prefixOf, _request.params);
    const tools = getToolDefinitions().filter(tool => !hidden.has(tool.name)) as unknown as Tool[];
    const apps = supportsApps(_request.params, server.getClientCapabilities());
    return { tools: apps ? linkViewer(tools) : tools };
  }
);

// tools/get
server.setRequestHandler(
  CallToolRequestSchema,
  async (request: CallToolRequest, extra): Promise<CallToolResult | CreateTaskResult> => {
    const toolName: string = request.params.name;
    const refused = refusalForRequest(toolName, prefixOf, request.params);
    if (refused) throw new JobError('unknown_tool', refused);

    if (request.params.task !== undefined) {
      return mcpTasks.call(toolName, request.params.arguments || {}, request.params._meta);
    }

    if (toolExists(toolName)) {
      // Check if client requested progress updates
      const progressToken = (request.params as any)._meta?.progressToken;

      // Start progress updates if client requested them
      const watching = needsJobWatch(toolName);
      const progressData = watching ? undefined : startProgressUpdates(toolName, progressToken);

      try {
        // Get prompt and other parameters from arguments with proper typing
        const args: ToolArguments = (request.params.arguments as ToolArguments) || {};

        Logger.toolInvocation(toolName, request.params.arguments);

        // Execute the tool using the unified registry with progress callback
        const result = watching
          ? await executeJobWatch(toolName, args, {
              progressToken,
              signal: extra.signal,
              manager: managerForTool(toolName, args),
              managerForJob: jobId => managerForTool('agent_follow', { jobId })!,
              notify: params =>
                extra.sendNotification({
                  method: PROTOCOL.NOTIFICATIONS.PROGRESS,
                  params,
                }),
            })
          : await executeTool(
              toolName,
              args,
              newOutput => {
                if (progressData?.state) {
                  progressData.state.latestOutput = newOutput;
                }
              },
              extra.signal,
              request.params._meta
            );

        // Stop progress updates
        if (progressData) await stopProgressUpdates(progressData, true);

        if (typeof result === 'string') {
          return {
            content: [
              {
                type: 'text',
                text: result,
              },
            ],
            isError: false,
          };
        } else {
          return {
            content: [
              {
                type: 'text',
                text: result.text,
              },
            ],
            structuredContent: result.structuredContent,
            isError: false,
          } as CallToolResult;
        }
      } catch (error) {
        // Stop progress updates on error
        if (progressData) await stopProgressUpdates(progressData, false);

        Logger.error(`Error in tool '${toolName}':`, error);
        trafficLog.error(`tools/call ${toolName}`, error);

        return toolErrorResult(toolName, error);
      }
    } else {
      throw new JobError('unknown_tool', `Unknown tool: ${request.params.name}`);
    }
  }
);

// Start the server
async function main() {
  Logger.debug('init agents-jobs');
  // The entry may have read stdin already to answer server/discover early (see discover.ts).
  const early = takeEarlyInput();
  for (const { request, reply } of early?.answered ?? []) {
    trafficLog.message('in', request as any);
    trafficLog.message('out', reply as any);
  }
  // A discover answered early makes this a 2026-07-28 connection, as the server's own handler would.
  if (early?.answered.some(({ reply }) => 'result' in (reply as object))) mcpTasks.markModern();
  const input = early?.input ?? process.stdin;
  const transport = new TaskStdioTransport(
    connectors.map(entry => entry.prefix),
    trafficLog,
    input,
    process.stdout
  );
  let pruneTimer: NodeJS.Timeout | undefined;
  server.onclose = () => {
    clearInterval(pruneTimer);
    mcpTasks.close();
    early?.release(); // Stop reading stdin, as the SDK does when it owns stdin.
    // The SDK aborts in-flight requests. Job processes and their queue keep running;
    // their open pipes keep this server alive until their results have been saved.
  };
  let disconnected = false;
  const disconnect = () => {
    if (disconnected) return;
    disconnected = true;
    void server.close().catch(error => Logger.error('Failed to close MCP transport:', error));
  };
  // The stdio transport does not close itself on EOF or a broken output pipe.
  input.once('end', disconnect);
  input.once('close', disconnect);
  // `on`, not `once`: a second write error (EPIPE) after the disconnect must not go unhandled.
  process.stdout.on('error', disconnect);
  await server.connect(transport);
  Logger.debug('agents-jobs listening on stdio');
  trafficLog.prune();
  pruneTimer = setInterval(() => trafficLog.prune(), 24 * 60 * 60 * 1000);
  pruneTimer.unref();
  // Discovery must be served before recovery/lock/process inspection can delay startup.
  // Job tools and task handlers await the same idempotent initialization promise.
  // A locked job record must not take the server down; each manager's start can be retried.
  const startManagers = (): Promise<unknown> =>
    Promise.all(Object.values(jobManagers).map(manager => manager.initialize())).catch(error => {
      Logger.error('Job manager start failed; retrying in 5 s:', error);
      setTimeout(() => void startManagers(), 5000).unref();
    });
  await startManagers();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    mcpTasks.close();
    void Promise.all(Object.values(jobManagers).map(manager => manager.dispose())).finally(() =>
      process.exit(0)
    );
  });
}

main().catch(error => {
  Logger.error('Fatal error:', error);
  process.exit(1);
});
