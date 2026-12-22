#!/usr/bin/env node
if (process.argv[2] === 'hook' && process.argv[3] === 'agy-pretool') {
  const { main } = await import('./hooks/agy-pretool.js');
  await main();
} else if (process.argv[2] === 'usage-refresh') {
  // One probe per connector through the machine-wide cache; a fresh snapshot makes this a no-op.
  const force = process.argv.slice(3).includes('--force');
  const { connectors } = await import('./connectors/index.js');
  const { runUsageRefresh } = await import('./jobs/usage-refresh.js');
  process.exit(await runUsageRefresh(connectors, { force }));
} else if (
  (process.env.AGENT_JOB_ID || process.env.AGENTS_JOBS_PROBE === '1') &&
  process.env.AGENTS_JOBS_ALLOW_NESTED !== '1'
) {
  // Inside a worker job or a headless probe (usage), advertise zero orchestrator tools and avoid initializing stores, timers, or wake holds.
  const [
    { Server },
    { StdioServerTransport },
    { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError },
  ] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const server = new Server({ name: 'agents', version: '3.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async () => {
    throw new McpError(
      ErrorCode.MethodNotFound,
      'Orchestrator tools are disabled inside a worker job (set AGENTS_JOBS_ALLOW_NESTED=1 to override)'
    );
  });
  process.stderr.write(
    'agents: AGENT_JOB_ID or AGENTS_JOBS_PROBE is set, so this server exposes no tools (worker or probe session). Set AGENTS_JOBS_ALLOW_NESTED=1 to override.\n'
  );
  let disconnected = false;
  const disconnect = () => {
    if (disconnected) return;
    disconnected = true;
    void server.close();
  };
  process.stdin.once('end', disconnect);
  process.stdin.once('close', disconnect);
  process.stdout.once('error', disconnect);
  await server.connect(new StdioServerTransport());
} else {
  // Answer server/discover while the server modules load (a cold start can pass a client's probe bound).
  const { startEarlyDiscover } = await import('./server/discover.js');
  await startEarlyDiscover();
  await new Promise(resolve => setImmediate(resolve)); // Let the reply reach the pipe first.
  await import('./server/index.js');
}
