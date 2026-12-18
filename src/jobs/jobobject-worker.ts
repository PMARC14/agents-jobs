import { parentPort } from 'node:worker_threads';
import { jobWrapper, jobWrapperIssue } from './jobobject.js';
import { spawnStats } from './spawn-stats.js';

parentPort?.postMessage({ exe: jobWrapper(), issue: jobWrapperIssue(), count: spawnStats.count });
