/** A guide the prompt tells the assistant to read. */
export interface GuideLink { label: string; url: string }

const RAW = "https://raw.githubusercontent.com/gcleaves/changelogalert/main";

/** This repository's own guides, as Markdown. Extensions can name others (`dashboard.widgetGuides`). */
export const WIDGET_GUIDES: GuideLink[] = [
  { label: "Getting started", url: `${RAW}/docs/getting-started.md` },
  { label: "Embedding, CSP and identity verification", url: `${RAW}/README.md` },
];

/**
 * What an admin pastes into their coding assistant to have the widget added to
 * their app. It names the public key only. The identity secret is described by
 * where to find it, so it never ends up in a chat.
 */
export function assistantPrompt(o: {
  key: string; allowedOrigins: string[]; requireIdentity: boolean; publicUrl: string; kind: "project" | "collection"; guides: GuideLink[];
}): string {
  const settings = o.kind === "collection" ? "the collection's page" : "the project's Settings & style tab";
  return `Add the Changelog Alert widget to this app. It shows our product updates to the people who use the app.

Read these first. They're the reference for every option:
${o.guides.map((g) => `- ${g.label}: ${g.url}`).join("\n")}

What to use:
- Public key: ${o.key} (public, fine to have in the page)
- The simplest snippet, a "What's new" button in a corner:
  <script src="${o.publicUrl}/widget.js" data-project="${o.key}" data-variant="launcher" defer></script>
- Origins allowed to load it: ${o.allowedOrigins.length ? o.allowedOrigins.join(", ") : "none yet"}
- Identity verification: ${o.requireIdentity ? "required, so the widget only loads for signed-in users whose id our server has signed" : "optional"}

What to do:
1. Find the layout or template shared by the pages where the widget belongs, and add it there once. If the app already has a "What's new" button or a menu where one would fit, ask me whether to attach the widget to that instead (the badge variant).
2. If the app sends a Content-Security-Policy, add ${o.publicUrl} to script-src and connect-src, and https: to img-src. Extend the policy it has and keep the rest as it is. If one of those isn't in it, start it from what default-src allows, which it replaces.
3. If the app has logins, pass the signed-in user's id and its hash, so what they've read follows them between devices. The hash is the hex HMAC-SHA256 of the id, as text, made with the identity secret. Make it on the server and read the secret from an environment variable, CHANGELOG_IDENTITY_SECRET.
4. Never put the identity secret in browser code or in the repository, and don't ask me to paste it here. Tell me where to set it. I'll find it under Keys on ${settings}.

When you're done, tell me what you changed, which environment variables to set, and which addresses to add under Allowed origins on ${settings} (the app's own, and the one I develop on).`;
}
