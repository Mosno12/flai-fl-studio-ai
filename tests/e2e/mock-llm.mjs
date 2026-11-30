// OpenAI-compatible mock for offline e2e: /v1/models + streaming plan.
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_LLM_PORT ?? 11661);
const plan = {
  goal: 'trap 140, мрачный: каркас + микс',
  styleId: 'trap_dark',
  seed: 4242,
  items: [
    { title: 'Инвентарь плагинов', tool: 'instrument_inventory', args: {}, destructive: false },
    { title: 'Каркас trap 140', tool: 'project_scaffold', args: { styleId: 'trap_dark', seed: 4242, bpm: 140 }, destructive: false },
    { title: 'Сведение по стилю', tool: 'mix_apply', args: { styleId: 'trap_dark' }, destructive: false },
    { title: 'Проверка микса', tool: 'mix_verify', args: { render: false }, destructive: false },
  ],
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mock-plan-1' }, { id: 'mock-plan-2' }] }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      if (payload.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const text = JSON.stringify(plan);
      const step = 400;
      for (let i = 0; i < text.length; i += step) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + step) } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.writeHead(404).end();
});
server.listen(PORT, '127.0.0.1', () => console.log(`mock-llm http://127.0.0.1:${PORT}/v1`));
