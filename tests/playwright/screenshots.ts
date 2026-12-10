/**
 * README screenshots of the real product pages, taken in Chromium against the same local
 * stack as the UI suite (E2E build with test auth, 2 sync nodes + LB, API, mock AI, worker
 * + Docker sandbox). Writes docs/images/*.png.
 *
 *   cd tests/playwright && npx tsx screenshots.ts
 *
 * Grafana (docs/images/grafana.png) is captured only if the observability overlay is
 * running on :3001 (`docker compose ... -f docker-compose.observability.yml up`).
 */
process.env.NODE_ENV = "test";
import fs from "fs";
import path from "path";
import { chromium, type Page } from "@playwright/test";
import uiSetup from "./ui-global-setup";
import uiTeardown from "./ui-global-teardown";
import { appUrl, cleanupUsers, editorLineEnd, openRoom, seedRoom, seedUsers, terminalText } from "./ui-helpers";
import { prisma } from "../../services/api/src/lib/prisma";

const OUT = path.resolve(__dirname, "../../docs/images");
const ANA = { id: "shot-ana", name: "Ana Silva" };
const RAJ = { id: "shot-raj", name: "Raj Patel" };
const VIEW = { width: 1440, height: 860 };
const tag = Date.now().toString(36);

const CPP = `#include <bits/stdc++.h>
using namespace std;

using ll = long long;

// Two Sum: print the 1-based indices of the two numbers that add up to target.
void solve() {
    int n; ll target;
    cout << "n and target? " << endl;
    cin >> n >> target;
    vector<ll> a(n);
    for (auto &x : a) cin >> x;
    unordered_map<ll, int> seen;
    for (int i = 0; i < n; i++) {
        if (seen.count(target - a[i])) {
            cout << seen[target - a[i]] + 1 << " " << i + 1 << "\\n";
            return;
        }
        seen[a[i]] = i;
    }
    cout << "no pair\\n";
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    solve();
    return 0;
}
`;

const PY = `def page_offset(page, size):
    """Offset of the first item on a 1-indexed page."""
    return page * size


def paginate(items, page, size):
    start = page_offset(page, size)
    return items[start:start + size]


print(paginate(list(range(1, 51)), 1, 10))  # expected 1..10
`;

async function shot(page: Page, name: string) {
  await page.waitForTimeout(600); // let transitions settle
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log(`  docs/images/${name}.png`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  await uiSetup();
  await cleanupUsers([ANA.id, RAJ.id]).catch(() => {});
  await seedUsers([ANA, RAJ]);
  const cppRoom = `shot-cpp-${tag}`;
  const pyRoom = `shot-py-${tag}`;
  await seedRoom({ id: cppRoom, title: "Two Sum (interview prep)", language: "cpp", members: [[ANA.id, "OWNER"], [RAJ.id, "EDITOR"]], text: CPP });
  await seedRoom({ id: pyRoom, title: "Pagination bug hunt", language: "python", members: [[ANA.id, "OWNER"], [RAJ.id, "EDITOR"]], text: PY });
  await seedRoom({ id: `shot-js-${tag}`, title: "Greeter API", language: "javascript", members: [[RAJ.id, "OWNER"], [ANA.id, "VIEWER"]], text: 'console.log("hi")\n' });

  const browser = await chromium.launch();
  const ctx = async () => browser.newContext({ viewport: VIEW, colorScheme: "dark" });
  try {
    const A = await (await ctx()).newPage();

    console.log("[shots] landing, rooms");
    await A.goto(appUrl("/"));
    await A.waitForLoadState("networkidle");
    await shot(A, "landing");
    await A.goto(appUrl("/rooms", ANA));
    await A.waitForLoadState("networkidle");
    await shot(A, "rooms");

    console.log("[shots] collaboration (two users, live cursor)");
    const B = await (await ctx()).newPage();
    await openRoom(A, cppRoom, ANA);
    await openRoom(B, cppRoom, RAJ);
    await editorLineEnd(B, 13);
    await B.keyboard.press("Enter");
    await B.keyboard.type("// Raj: O(n) with a hash map", { delay: 25 });
    await A.waitForTimeout(1500);
    await shot(A, "collaboration");

    console.log("[shots] interactive run: prompt, then typed input");
    await A.getByTestId("run-button").click();
    for (let i = 0; i < 120 && !(await terminalText(A)).includes("n and target?"); i++) await A.waitForTimeout(250);
    await A.locator('[data-testid="terminal"]').click();
    for (const line of ["4 9", "2 7 11 15"]) {
      await A.keyboard.type(line, { delay: 40 });
      await A.keyboard.press("Enter");
      await A.waitForTimeout(400);
    }
    for (let i = 0; i < 80 && !/exited with code/.test(await terminalText(A)); i++) await A.waitForTimeout(250);
    await shot(A, "interactive-run");

    console.log("[shots] custom input");
    await A.getByTestId("custom-input-toggle").click();
    await A.getByTestId("custom-input").fill("5 26\n3 21 5 7 19\n");
    await A.getByTestId("run-button").click();
    await A.waitForTimeout(500);
    for (let i = 0; i < 120 && (await A.getByTestId("run-status").innerText()).startsWith("Running"); i++) await A.waitForTimeout(250);
    await shot(A, "custom-input");
    await A.getByTestId("custom-input-clear").click();

    console.log("[shots] AI fix");
    await openRoom(A, pyRoom, ANA);
    await A.getByTestId("ai-button").click();
    await A.getByTestId("ai-prompt").fill(`page 1 should start at the first item [[b6:valid:page_offset:shot${tag}]]`);
    await A.getByTestId("ai-generate").click();
    await A.getByTestId("ai-diff").waitFor({ timeout: 90_000 });
    await shot(A, "ai-fix");

    console.log("[shots] history, benchmarks, system, activity");
    await A.getByTestId("ai-reject").click().catch(() => {});
    await A.goto(appUrl(`/room/${cppRoom}`, ANA));
    await A.getByTestId("history-button").click();
    await A.waitForTimeout(1500);
    await shot(A, "history");
    for (const p of ["benchmarks", "system", "activity"]) {
      await A.goto(appUrl(`/${p}`, ANA));
      await A.waitForLoadState("networkidle");
      await A.waitForTimeout(1500);
      await shot(A, p);
    }

    const grafana = await fetch("http://localhost:3001/api/health").then((r) => r.ok).catch(() => false);
    if (grafana) {
      console.log("[shots] Grafana dashboard");
      const G = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      await G.goto("http://localhost:3001/d/codesync-overview?orgId=1&from=now-6h&to=now&kiosk&theme=dark");
      await G.waitForTimeout(8000);
      await shot(G, "grafana");
    }
  } finally {
    await browser.close();
    await cleanupUsers([ANA.id, RAJ.id]).catch(() => {});
    await uiTeardown();
    await prisma.$disconnect();
  }
}

main().then(() => process.exit(0)).catch(async (e) => {
  console.error(e);
  await uiTeardown().catch(() => {});
  process.exit(1);
});
