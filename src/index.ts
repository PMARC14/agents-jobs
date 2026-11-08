#!/usr/bin/env node
if (process.argv[2] === 'hook' && process.argv[3] === 'agy-pretool') {
  const { main } = await import('./hooks/agy-pretool.js');
  await main();
} else {
  await import('./server/index.js');
}
