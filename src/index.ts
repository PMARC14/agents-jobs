#!/usr/bin/env node
if (process.argv[2] === 'hook' && process.argv[3] === 'agy-pretool') {
  const { main } = await import('./hooks/agy-pretool.js');
  await main();
} else if (process.argv[2] === 'usage-refresh') {
  // One probe per connector through the machine-wide cache; a fresh snapshot makes this a no-op.
  const { connectors } = await import('./connectors/index.js');
  await Promise.allSettled(connectors.map(entry => entry.usage({ refresh: false, tallies: false, automatic: true })));
  process.exit(0);
} else {
  await import('./server/index.js');
}
