(async function () {
  const params = new URLSearchParams(location.search);
  const form = document.getElementById("cfg");
  for (const [k, v] of params) if (form.elements[k]) form.elements[k].value = v;
  const key = params.get("key");
  const variant = params.get("variant") || "launcher";
  const status = document.getElementById("status");
  if (!key) { status.textContent = "Enter a project key from the dashboard's Embed tab."; return; }

  const service = document.documentElement.dataset.service || "http://localhost:4000";
  let user;
  const userId = params.get("user");
  if (userId) {
    const r = await fetch(`/user-hash?id=${encodeURIComponent(userId)}`).then((x) => x.json());
    user = r.hash ? { id: userId, hash: r.hash } : { id: userId };
  }
  // ?attrs={"plan":"pro"}: unsigned attributes, for trying audiences (projects without identity verification).
  const attrs = params.get("attrs") || undefined;
  if (user && attrs) user.attributes = attrs;

  window.ChangelogAlert = window.ChangelogAlert || function () { (window.ChangelogAlert.q = window.ChangelogAlert.q || []).push(arguments); };
  if (variant === "inline") document.getElementById("changelog").replaceChildren();
  window.ChangelogAlert("init", {
    project: key,
    variant,
    target: variant === "inline" ? "#changelog" : variant === "launcher" ? undefined : "#whats-new",
    user,
    attributes: user ? undefined : attrs,
    onUnreadChange: (n) => { status.textContent = `Unread updates: ${n}${user ? ` (user ${user.id}${user.hash ? ", verified" : ""})` : " (anonymous visitor)"}`; },
  });
  const s = document.createElement("script");
  s.src = `${service}/widget.js`;
  s.defer = true;
  document.head.appendChild(s);
})();
