'use strict';
// ReturnLoop REST API — node:http only, no dependencies.
// Routes:
//   POST /returns              create a return (state: Requested)
//   POST /returns/:id/advance  advance one workflow step { toState, token, ... }
//   GET  /returns/:id          fetch a return with its full state history
//   GET  /health               liveness check

const http = require('node:http');
const { createReturnsTable, createReturn, advanceReturn, getReturn } = require('./workflow');

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { code: 'VALIDATION' }));
      }
    });
    req.on('error', reject);
  });
}

function statusForError(err) {
  if (err.code === 'NOT_FOUND') return 404;
  if (err.code === 'INVALID_TRANSITION') return 409;
  if (err.code === 'VALIDATION') return 400;
  return 500;
}

function createServer(table = createReturnsTable()) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'returnloop' });
      }

      if (req.method === 'POST' && parts.length === 1 && parts[0] === 'returns') {
        const body = await readJsonBody(req);
        const record = createReturn(table, body);
        return sendJson(res, 201, record);
      }

      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'returns') {
        const record = getReturn(table, decodeURIComponent(parts[1]));
        if (!record) return sendJson(res, 404, { error: 'NOT_FOUND', message: 'return not found' });
        return sendJson(res, 200, record); // includes full `history` array
      }

      if (req.method === 'POST' && parts.length === 3 && parts[0] === 'returns' && parts[2] === 'advance') {
        const body = await readJsonBody(req);
        const { record, idempotentReplay, caught } = advanceReturn(table, decodeURIComponent(parts[1]), body);
        return sendJson(res, 200, { ...record, idempotentReplay: Boolean(idempotentReplay), caught: Boolean(caught) });
      }

      return sendJson(res, 404, { error: 'NOT_FOUND', message: `no route for ${req.method} ${url.pathname}` });
    } catch (err) {
      return sendJson(res, statusForError(err), { error: err.code ?? 'INTERNAL', message: err.message });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3000);
  createServer().listen(port, () => {
    console.log(`ReturnLoop listening on http://localhost:${port}`);
  });
}

module.exports = { createServer };
