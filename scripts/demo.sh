#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

API_URL="${API_URL:-http://127.0.0.1:${PORT:-3000}}"
DASHBOARD_URL="${DASHBOARD_URL:-http://localhost:${DASHBOARD_PORT:-3001}}"
REVIEWER_EMAIL="${DEMO_REVIEWER_EMAIL:-reviewer@example.com}"
REVIEWER_PASSWORD="${SEED_REVIEWER_PASSWORD:-demo-reviewer-password-123}"
WEBHOOK_SECRET="${GITHUB_WEBHOOK_SECRET:?GITHUB_WEBHOOK_SECRET must be set (e.g. in .env)}"

echo "1. Checking API health at ${API_URL}/health ..."
health_ok=0
for _ in $(seq 1 15); do
  if curl -fsS "${API_URL}/health" >/dev/null 2>&1; then
    health_ok=1
    break
  fi
  sleep 1
done

if [[ "$health_ok" -ne 1 ]]; then
  echo "ERROR: API is not reachable at ${API_URL}/health. Start the stack with: docker compose up -d" >&2
  exit 1
fi
curl -fsS "${API_URL}/health"
echo ""

echo "2. Seeding sample challenges (node-crud, go-api) and reviewer user ..."
SEED_GO_TASKS_API=1 SEED_REVIEWER_PASSWORD="${REVIEWER_PASSWORD}" \
  npm run db:seed --workspace=packages/db

echo "3. Sending two HMAC-SHA256 signed pull_request webhooks and polling results ..."
API_URL="${API_URL}" \
DASHBOARD_URL="${DASHBOARD_URL}" \
REVIEWER_EMAIL="${REVIEWER_EMAIL}" \
REVIEWER_PASSWORD="${REVIEWER_PASSWORD}" \
GITHUB_WEBHOOK_SECRET="${WEBHOOK_SECRET}" \
node --input-type=module <<'EOF'
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

const apiUrl = process.env.API_URL;
const dashboardUrl = process.env.DASHBOARD_URL;
const email = process.env.REVIEWER_EMAIL;
const password = process.env.REVIEWER_PASSWORD;
const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

function signPayload(rawBody) {
  return `sha256=${createHmac('sha256', webhookSecret).update(rawBody).digest('hex')}`;
}

async function sendPullRequestWebhook({ login, prNumber, sha }) {
  const payload = {
    action: 'opened',
    number: prNumber,
    pull_request: {
      title: `Demo submission #${prNumber}`,
      head: { ref: `demo/pr-${prNumber}`, sha },
      user: { login, type: 'User' },
    },
    repository: {
      full_name: 'example-org/node-crud-challenge',
      private: false,
    },
  };
  const rawBody = JSON.stringify(payload);
  const res = await fetch(`${apiUrl}/webhooks/github`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'pull_request',
      'X-GitHub-Delivery': randomUUID(),
      'X-Hub-Signature-256': signPayload(rawBody),
    },
    body: rawBody,
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`Webhook failed (${res.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

const shaA = randomBytes(20).toString('hex');
const shaB = randomBytes(20).toString('hex');

console.log('   -> Sending strong submission webhook (alice-demo)...');
console.log('     ', await sendPullRequestWebhook({ login: 'alice-demo', prNumber: 101, sha: shaA }));

console.log('   -> Sending near-duplicate submission webhook (bob-demo)...');
console.log('     ', await sendPullRequestWebhook({ login: 'bob-demo', prNumber: 102, sha: shaB }));

const loginRes = await fetch(`${apiUrl}/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
if (!loginRes.ok) {
  throw new Error(`Login failed (${loginRes.status})`);
}
const { accessToken } = await loginRes.json();

const terminalStatuses = new Set(['completed', 'failed', 'timed_out', 'error']);
let tracked = [];

for (let attempt = 0; attempt < 30; attempt += 1) {
  const listRes = await fetch(`${apiUrl}/submissions?limit=20`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listRes.ok) {
    throw new Error(`Failed to list submissions (${listRes.status})`);
  }
  const listData = await listRes.json();
  tracked = listData.items.filter((item) => item.commitSha === shaA || item.commitSha === shaB);
  if (tracked.length === 2 && tracked.every((item) => terminalStatuses.has(item.status))) {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

console.log('\n4. Demo Submission Results:');
for (const item of tracked) {
  const detailRes = await fetch(`${apiUrl}/submissions/${item.id}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const detail = await detailRes.json();
  console.log(`\n- Candidate: ${detail.candidate.githubUsername} (PR #${detail.prNumber})`);
  console.log(`  Status: ${detail.status}`);
  if (detail.latestResult) {
    console.log(
      `  Score: ${detail.latestResult.scoreTotal} (effective: ${detail.latestResult.effectiveScore})`,
    );
    console.log(`  Breakdown: ${JSON.stringify(detail.latestResult.scoreBreakdown)}`);
  } else {
    console.log('  Result: pending or demo-mode run without result row');
  }
  if (detail.similarityFlags && detail.similarityFlags.length > 0) {
    console.log(`  Similarity Flags: ${JSON.stringify(detail.similarityFlags)}`);
  }
}

console.log(`\nDashboard URL: ${dashboardUrl}/submissions`);
console.log(`API Submissions URL: ${apiUrl}/submissions`);
EOF
