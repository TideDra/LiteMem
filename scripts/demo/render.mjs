// Render the checked-in clients against synthetic data, with all network access blocked.
// Requires Node 26, Playwright Core + Chromium and DSH's installed React bundle.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const output = join(root, "docs/images");
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const dsh = process.env.DSH_ROOT || join(
  execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@deepseek-ai/dsh",
);
const reactDir = join(dsh, "node_modules/@deepseek-ai/dsh-client-ui-react/lib");
const icon = readFileSync(join(root, "adapters/dsh/icon.svg"), "utf8");
const browser = await chromium.launch();
const stage = mkdtempSync(join(tmpdir(), "litemem-demo-"));
mkdirSync(output, { recursive: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1080, height: 660 }, deviceScaleFactor: 2, locale: "en-US", timezoneId: "UTC",
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => { errors.push(e); console.error(e); });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(readFileSync(join(import.meta.dirname, "stage.html"), "utf8").replace("{{icon}}", icon));
  for (const chunk of ["rolldown-runtime", "react", "react-dom", "react-dom-client"]) {
    await page.addScriptTag({ path: join(reactDir, "client." + chunk + ".js") });
  }
  for (const bundle of ["dsh", "dsh-manager"]) {
    await page.addScriptTag({ path: join(root, "adapters", bundle, "client.js") });
  }
  await page.addScriptTag({ path: join(import.meta.dirname, "fixtures.js") });
  const frame = async (name) => {
    const card = await page.locator("article").boundingBox();
    if (!card || card.y < 0 || card.y + card.height > page.viewportSize().height) {
      throw new Error("Turn preview exceeds the canvas");
    }
    await page.screenshot({ path: join(stage, name + ".png"), scale: "css", animations: "disabled" });
  };
  await frame("0");
  await page.locator("#error").evaluate((node) => { node.hidden = false; });
  await page.evaluate(() => window.step(1));
  await frame("1");
  await page.evaluate(() => window.step(2));
  await page.locator(".litemem-dock-trigger").click();
  await page.locator(".litemem-dock-card .litemem-tail-row").click();
  await page.mouse.move(0, 0);
  await frame("2");
  await page.evaluate(() => window.step(3));
  await page.locator(".litemem-tail .litemem-tail-trigger").click();
  await page.locator('[data-section="writes"]').waitFor();
  await page.mouse.move(0, 0);
  await frame("3");
  await page.locator(".litemem-tail").screenshot({ path: join(output, "turn.png") });

  await page.setViewportSize({ width: 1136, height: 796 });
  await page.evaluate(() => window.showManager());
  await page.locator(".lmm-card").first().click();
  await page.locator(".lmm-detail-actions").first().waitFor();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(output, "manager.png") });
  if (errors.length) throw errors[0];

  // Four stills, two seconds per frame, with longer reading time for the last two.
  execFileSync("ffmpeg", [
    "-v", "error", "-threads", "1", "-framerate", "1/2", "-i", join(stage, "%d.png"),
    "-filter_complex_threads", "1", "-filter_complex",
    "setpts='if(gte(N,3),PTS+1,PTS)',split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
    "-threads", "1", "-loop", "0", "-final_delay", "400", "-y", join(output, "watcher.gif"),
  ]);
} finally {
  await browser.close();
  rmSync(stage, { recursive: true, force: true });
}
