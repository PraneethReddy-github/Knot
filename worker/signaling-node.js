import { createServer } from 'node:http';
import { attachSignaling } from './signaling-server.js';

const port = Number(process.env.PORT ?? 8787);
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ service: 'knot-signaling', ...signaling.status() }));
});
const signaling = attachSignaling(server);

server.listen(port, '0.0.0.0', () => {
  console.log(`Knot signaling server running on ws://localhost:${port}/ws`);
});
