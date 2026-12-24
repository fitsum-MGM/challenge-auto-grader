// Sends a made-up failing submission to Gemini. Run: npx tsx scripts/try-explainer.ts
import { buildPrompt, validate } from '../apps/worker/src/failure-explanation';
import { geminiModel } from '../apps/worker/src/gemini';

async function main() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('Set GEMINI_API_KEY first');
  const checks = [{ id: 'create-status', requirement: 'R1', status: 'failed', expected: 201, actual: 200 }];
  const files = [
    { path: 'index.js', content: "app.post('/person', (req, res) => {\n  people.push(req.body);\n  res.send(req.body);\n});" },
  ];
  const call = geminiModel(key, process.env.GEMINI_MODEL);
  const raw = await call(buildPrompt(checks, files), AbortSignal.timeout(30_000));
  console.log(validate(raw, checks, files));
}
main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
