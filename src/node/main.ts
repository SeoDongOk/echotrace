// An agent node process (e.g. on a Raspberry Pi):
//   NODE_NAME=node-c ORCHESTRATOR_URL=http://<mac>:3000 ECHOTRACE_NODE_TOKEN=... AGENT_MODEL=... \
//   node --import ./dist/instrument.js dist/node/main.js
import { createModel } from '../agents/model.js';
import { startNode } from './server.js';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const node = await startNode({
  node: process.env.NODE_NAME ?? 'node-c',
  orchestratorUrl: required('ORCHESTRATOR_URL').replace(/\/$/, ''),
  token: required('ECHOTRACE_NODE_TOKEN'),
  model: createModel(),
  port: Number(process.env.PORT ?? 3001),
  host: process.env.HOST ?? '0.0.0.0',
});
await node.ready;
console.log(`[echotrace-node] ${process.env.NODE_NAME ?? 'node-c'} on ${node.url}, invalidation feed connected`);
