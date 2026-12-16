/**
 * Local development seed: a demo admin, a demo project allowed on the demo
 * host (http://localhost:5174), and a few sample updates. Never run this
 * against a production database.
 */
import { renderMarkdown } from "../content/markdown.js";
import type { Project } from "../repo/projects.js";
import { hashPassword } from "../security/passwords.js";
import { openTenant } from "./tenant.js";

const DEMO_EMAIL = process.env.SEED_ADMIN_EMAIL ?? "demo@example.com";
const DEMO_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? "demo-password-123";

const { repos } = openTenant();
const { admins, projects, entries } = repos;

const adminId = admins.byEmail(DEMO_EMAIL)?.id ?? admins.create(DEMO_EMAIL, await hashPassword(DEMO_PASSWORD));

let project: Project | undefined = projects.list().find((p) => p.slug === "demo-app");
if (!project) {
  const id = projects.create("Demo App", "demo-app");
  const p = projects.byId(id)!;
  projects.update(id, { ...p, allowedOrigins: ["http://localhost:5174"] });
  const day = 86_400_000;
  const samples = [
    { title: "Dark mode is here", category: "new" as const, ago: 0.1, summary: "Switch themes from your profile menu, or follow your OS setting.",
      body: "We've rebuilt every screen with **dark mode** support.\n\n- Follows your system preference by default\n- Override it under *Profile → Appearance*\n- Charts and exports keep their print-friendly colours\n\n![Dark mode](https://images.unsplash.com/photo-1555066931-4365d14bab8c?w=800)\n\nRead the [design notes](https://example.com/blog/dark-mode)." },
    { title: "Faster CSV exports", category: "improvement" as const, ago: 3, summary: "Exports of 100k+ rows now finish up to 6× faster.",
      body: "Large exports are now streamed instead of built in memory.\n\n| Rows | Before | After |\n|---|---|---|\n| 10k | 4s | 1s |\n| 100k | 41s | 7s |" },
    { title: "Fixed: duplicate notifications", category: "fix" as const, ago: 8, summary: "Some users received the same email twice after editing a report.",
      body: "A retry in our mail queue could fire twice when a report was edited within a few seconds of saving. That's fixed, and we've added an idempotency key to every notification." },
  ];
  for (const s of samples) {
    entries.create(id, adminId, {
      title: s.title, summary: s.summary, body_md: s.body, body_html: renderMarkdown(s.body),
      category: s.category, status: "published", published_at: Date.now() - s.ago * day,
    });
  }
  project = projects.byId(id)!;
}

console.log(`Seeded tenant "${repos.tenant.slug}". Sign in at /${repos.tenant.slug}/login as ${DEMO_EMAIL} (password from SEED_ADMIN_PASSWORD, default in src/cli/seed.ts).`);
console.log(`Demo project public key: ${project!.publicKey}`);
console.log(`Try it: npm run demo, then open http://localhost:5174/?key=${project!.publicKey}&variant=launcher`);
