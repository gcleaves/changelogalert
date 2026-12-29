import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DB = DatabaseSync;

export interface OpenOptions {
  /**
   * The tenant that data from before tenants existed moves into, and the first
   * tenant of a new database. From DEFAULT_TENANT_SLUG / DEFAULT_TENANT_NAME.
   */
  defaultTenant?: { slug: string; name: string };
}

type Migration = string | ((db: DB, opts: OpenOptions) => void);

/**
 * Ordered schema migrations. Each runs once, inside a transaction, and its
 * index is recorded in PRAGMA user_version. Append; never edit a shipped one.
 */
const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE admins (
    id            INTEGER PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    last_login_at INTEGER
  );

  CREATE TABLE sessions (
    id_hash      TEXT PRIMARY KEY,          -- SHA-256 of the cookie value; raw id never stored
    admin_id     INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    csrf_token   TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_admin ON sessions(admin_id);

  CREATE TABLE projects (
    id               INTEGER PRIMARY KEY,
    slug             TEXT NOT NULL UNIQUE,
    name             TEXT NOT NULL,
    public_key       TEXT NOT NULL UNIQUE,  -- safe to embed in pages
    identity_secret  TEXT NOT NULL,         -- server-side only, signs user ids
    require_identity INTEGER NOT NULL DEFAULT 0,
    allowed_origins  TEXT NOT NULL DEFAULT '[]',
    theme            TEXT NOT NULL DEFAULT '{}',
    labels           TEXT NOT NULL DEFAULT '{}',
    custom_css       TEXT NOT NULL DEFAULT '',
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  );

  CREATE TABLE entries (
    id           INTEGER PRIMARY KEY,
    project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    summary      TEXT NOT NULL DEFAULT '',
    body_md      TEXT NOT NULL DEFAULT '',
    body_html    TEXT NOT NULL DEFAULT '',  -- rendered + sanitized at write time
    category     TEXT NOT NULL DEFAULT 'new',
    status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
    published_at INTEGER,                   -- future value = scheduled
    author_id    INTEGER REFERENCES admins(id) ON DELETE SET NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX entries_feed ON entries(project_id, status, published_at DESC);

  CREATE TABLE entry_views (
    entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_key   TEXT NOT NULL,
    seen_at    INTEGER NOT NULL,
    opened_at  INTEGER,
    PRIMARY KEY (entry_id, user_key)
  ) WITHOUT ROWID;
  CREATE INDEX entry_views_user ON entry_views(project_id, user_key);
  `,
  // 2: Keycloak sign-in. Admins may have no password; they're matched on the
  // OIDC subject. SQLite can't drop NOT NULL, so the table is rebuilt.
  `
  CREATE TABLE admins_new (
    id            INTEGER PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT,                     -- NULL: signs in through Keycloak only
    oidc_subject  TEXT UNIQUE,              -- "<issuer> <sub>"
    name          TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL,
    last_login_at INTEGER
  );
  INSERT INTO admins_new (id, email, password_hash, created_at, last_login_at)
    SELECT id, email, password_hash, created_at, last_login_at FROM admins;
  DROP TABLE admins;
  ALTER TABLE admins_new RENAME TO admins;
  ALTER TABLE sessions ADD COLUMN id_token TEXT;  -- for Keycloak sign-out
  `,
  // 3: API tokens for the MCP endpoint. Only a hash of each token is stored.
  `
  CREATE TABLE api_tokens (
    id           INTEGER PRIMARY KEY,
    admin_id     INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,      -- SHA-256 of the token
    prefix       TEXT NOT NULL,             -- first characters, to tell tokens apart
    scope        TEXT NOT NULL CHECK (scope IN ('read','write')),
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX api_tokens_admin ON api_tokens(admin_id);
  `,
  // 4: Tenants. Projects and admins belong to a tenant; project slugs and admin
  // emails are unique per tenant only. Existing data moves into the default
  // tenant. Sessions are dropped: everyone signs in again on the tenant's URL.
  (db, opts) => {
    db.exec(`
      CREATE TABLE tenants (
        id          INTEGER PRIMARY KEY,
        slug        TEXT NOT NULL UNIQUE,      -- the first path segment: /<slug>/...
        name        TEXT NOT NULL,
        disabled_at INTEGER,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );`);
    const { n } = db.prepare("SELECT (SELECT COUNT(*) FROM projects) + (SELECT COUNT(*) FROM admins) AS n").get() as { n: number };
    let tenantId: number | null = null;
    if (n > 0) {
      if (!opts.defaultTenant) {
        throw new Error("This database has projects or admins from before tenants existed. Set DEFAULT_TENANT_SLUG (e.g. DEFAULT_TENANT_SLUG=acme) to the tenant they should move into, then start again.");
      }
      const now = Date.now();
      tenantId = Number(db.prepare("INSERT INTO tenants (slug, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(opts.defaultTenant.slug, opts.defaultTenant.name, now, now).lastInsertRowid);
    }
    db.exec(`
      CREATE TABLE projects_new (
        id               INTEGER PRIMARY KEY,
        tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        slug             TEXT NOT NULL,
        name             TEXT NOT NULL,
        public_key       TEXT NOT NULL UNIQUE,
        identity_secret  TEXT NOT NULL,
        require_identity INTEGER NOT NULL DEFAULT 0,
        allowed_origins  TEXT NOT NULL DEFAULT '[]',
        theme            TEXT NOT NULL DEFAULT '{}',
        labels           TEXT NOT NULL DEFAULT '{}',
        custom_css       TEXT NOT NULL DEFAULT '',
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        UNIQUE (tenant_id, slug)
      );
      CREATE TABLE admins_new (
        id            INTEGER PRIMARY KEY,
        tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        email         TEXT NOT NULL COLLATE NOCASE,
        password_hash TEXT,
        oidc_subject  TEXT,
        name          TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL,
        last_login_at INTEGER,
        UNIQUE (tenant_id, email),
        UNIQUE (tenant_id, oidc_subject)
      );`);
    if (tenantId !== null) {
      db.prepare(`
        INSERT INTO projects_new (id, tenant_id, slug, name, public_key, identity_secret, require_identity, allowed_origins, theme, labels, custom_css, created_at, updated_at)
        SELECT id, ?, slug, name, public_key, identity_secret, require_identity, allowed_origins, theme, labels, custom_css, created_at, updated_at FROM projects`).run(tenantId);
      db.prepare(`
        INSERT INTO admins_new (id, tenant_id, email, password_hash, oidc_subject, name, created_at, last_login_at)
        SELECT id, ?, email, password_hash, oidc_subject, name, created_at, last_login_at FROM admins`).run(tenantId);
    }
    db.exec(`
      DROP TABLE projects;
      ALTER TABLE projects_new RENAME TO projects;
      CREATE INDEX projects_tenant ON projects(tenant_id);
      DROP TABLE admins;
      ALTER TABLE admins_new RENAME TO admins;
      DROP TABLE sessions;
      CREATE TABLE sessions (
        id_hash      TEXT PRIMARY KEY,
        tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        admin_id     INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        csrf_token   TEXT NOT NULL,
        id_token     TEXT,
        created_at   INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX sessions_admin ON sessions(admin_id);`);
  },
  // 5: Managing a tenant's admins: disabling them, one-time links to set a
  // password (invite / reset), and an audit log of security-relevant events.
  `
  ALTER TABLE admins ADD COLUMN disabled_at INTEGER;
  CREATE TABLE user_links (
    token_hash  TEXT PRIMARY KEY,                -- SHA-256; the link itself is shown once
    admin_id    INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    purpose     TEXT NOT NULL CHECK (purpose IN ('invite', 'reset')),
    created_by  INTEGER REFERENCES admins(id) ON DELETE SET NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL
  );
  CREATE INDEX user_links_admin ON user_links(admin_id);
  CREATE TABLE audit_log (
    id          INTEGER PRIMARY KEY,
    tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,  -- NULL: a platform event
    actor       TEXT NOT NULL,                   -- "user:12", "cli", "system"
    actor_label TEXT NOT NULL DEFAULT '',        -- the actor's email at the time
    action      TEXT NOT NULL,                   -- "user.invited", "token.created", ...
    detail      TEXT NOT NULL DEFAULT '{}',      -- JSON
    ip          TEXT,
    at          INTEGER NOT NULL
  );
  CREATE INDEX audit_log_tenant ON audit_log(tenant_id, at);
  `,
  // 6: Each tenant chooses how its admins sign in. auth_mode NULL keeps the
  // server's default: the environment's Keycloak for the default tenant,
  // passwords for the others. New provider settings wait in oidc_pending until
  // they've been tested. Secrets are encrypted (src/security/secretBox.ts).
  `
  ALTER TABLE tenants ADD COLUMN auth_mode TEXT CHECK (auth_mode IN ('password', 'oidc'));
  ALTER TABLE tenants ADD COLUMN oidc TEXT;                 -- JSON settings (no secret)
  ALTER TABLE tenants ADD COLUMN oidc_secret TEXT;          -- encrypted client secret
  ALTER TABLE tenants ADD COLUMN oidc_pending TEXT;         -- JSON: settings, who saved them, test result
  ALTER TABLE tenants ADD COLUMN oidc_pending_secret TEXT;
  ALTER TABLE admins ADD COLUMN source TEXT;                -- how they joined: invited, domain, claim
  ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password', 'oidc'));
  UPDATE sessions SET method = 'oidc' WHERE id_token IS NOT NULL;
  `,
  // 7: The operator console (/platform): operators sign in with the server's
  // Keycloak and have their own sessions. A renamed tenant's old slug
  // redirects to the new one for a while.
  `
  CREATE TABLE operators (
    id            INTEGER PRIMARY KEY,
    email         TEXT NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    oidc_subject  TEXT NOT NULL UNIQUE,          -- "<issuer> <sub>"
    created_at    INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE platform_sessions (
    id_hash      TEXT PRIMARY KEY,               -- SHA-256 of the cookie value
    operator_id  INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    csrf_token   TEXT NOT NULL,
    id_token     TEXT,
    created_at   INTEGER NOT NULL,              -- always a sign-in with credentials typed (max_age=0)
    last_seen_at INTEGER NOT NULL
  );
  CREATE TABLE tenant_slug_redirects (
    old_slug    TEXT PRIMARY KEY,
    tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    expires_at  INTEGER NOT NULL
  );
  `,
  // 8: Clients (at the tenant's own provider) whose access tokens are accepted on
  // the tenant's /mcp: AI assistants signing people in.
  `
  ALTER TABLE tenants ADD COLUMN mcp_clients TEXT NOT NULL DEFAULT '[]';
  `,
  // 9: "Show again": views from before this time no longer count as seen (they
  // still count in the statistics).
  `
  ALTER TABLE entries ADD COLUMN shown_again_at INTEGER;
  `,
  // 10: Updates that never show as new (past improvements added later): the
  // widget lists them as already seen.
  `
  ALTER TABLE entries ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
  `,
  // 11: Reach. Per update: a call-to-action link (and click counts), pinning,
  // an end date, and when publish notifications went out. Per project: a public
  // changelog page and webhooks. Updates already live count as notified, so
  // adding a webhook later never sends old ones.
  `
  ALTER TABLE entries ADD COLUMN cta_label TEXT;
  ALTER TABLE entries ADD COLUMN cta_url TEXT;
  ALTER TABLE entries ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE entries ADD COLUMN expires_at INTEGER;
  ALTER TABLE entries ADD COLUMN notified_at INTEGER;
  UPDATE entries SET notified_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE status = 'published' AND published_at <= CAST(strftime('%s', 'now') AS INTEGER) * 1000;
  ALTER TABLE entry_views ADD COLUMN clicked_at INTEGER;
  ALTER TABLE projects ADD COLUMN public_page INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE projects ADD COLUMN webhooks TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE projects ADD COLUMN webhook_secret TEXT;
  ALTER TABLE projects ADD COLUMN webhook_status TEXT;
  `,
  // 12: Segmentation and collections. An update's audience (JSON rules on the
  // attributes the host app sends; NULL is everyone). A collection is one feed
  // of several projects of a tenant, with its own key, origins and secret; its
  // look comes from one of the tenant's projects. Collection and project slugs
  // share one namespace per tenant, as both name a public page.
  `
  ALTER TABLE entries ADD COLUMN audience TEXT;
  CREATE TABLE collections (
    id               INTEGER PRIMARY KEY,
    tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    slug             TEXT NOT NULL,
    name             TEXT NOT NULL,
    public_key       TEXT NOT NULL UNIQUE,
    identity_secret  TEXT NOT NULL,
    require_identity INTEGER NOT NULL DEFAULT 0,
    allowed_origins  TEXT NOT NULL DEFAULT '[]',
    style_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    public_page      INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    UNIQUE (tenant_id, slug)
  );
  CREATE TABLE collection_projects (
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (collection_id, project_id)
  );
  CREATE INDEX collection_projects_project ON collection_projects (project_id);
  `,
  // 13: Languages. A project's updates are written in its language; it can have
  // others, with a translation per update and widget texts per language (only
  // those changed from the built-in ones are stored).
  `
  ALTER TABLE projects ADD COLUMN language TEXT NOT NULL DEFAULT 'en';
  ALTER TABLE projects ADD COLUMN languages TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE projects ADD COLUMN label_translations TEXT NOT NULL DEFAULT '{}';
  CREATE TABLE entry_translations (
    entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    locale     TEXT NOT NULL,
    title      TEXT NOT NULL,
    summary    TEXT NOT NULL DEFAULT '',   -- empty: the original's
    body_md    TEXT NOT NULL DEFAULT '',   -- empty: the original's
    body_html  TEXT NOT NULL DEFAULT '',
    cta_label  TEXT,                       -- empty: the language's default button text
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (entry_id, locale)
  ) WITHOUT ROWID;
  `,
  // 14: Development workflows. API tokens can be limited to drafts (for AI
  // agents and CI). An update can carry a reference to where it came from (a
  // pull request or issue URL), unique per project so a second run finds the
  // first one's draft, and the release it ships in, to publish a release's
  // drafts together when it's deployed. SQLite can't change a CHECK, so
  // api_tokens is rebuilt.
  `
  CREATE TABLE api_tokens_new (
    id           INTEGER PRIMARY KEY,
    admin_id     INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    prefix       TEXT NOT NULL,
    scope        TEXT NOT NULL CHECK (scope IN ('read','draft','write')),
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_used_at INTEGER
  );
  INSERT INTO api_tokens_new SELECT id, admin_id, name, token_hash, prefix, scope, created_at, expires_at, last_used_at FROM api_tokens;
  DROP TABLE api_tokens;
  ALTER TABLE api_tokens_new RENAME TO api_tokens;
  CREATE INDEX api_tokens_admin ON api_tokens(admin_id);
  ALTER TABLE entries ADD COLUMN external_ref TEXT;
  ALTER TABLE entries ADD COLUMN release TEXT;
  CREATE UNIQUE INDEX entries_external_ref ON entries(project_id, external_ref) WHERE external_ref IS NOT NULL;
  CREATE INDEX entries_release ON entries(project_id, release) WHERE release IS NOT NULL;
  `,
  // 15: API tokens can be limited to some of the tenant's projects. The flag
  // is kept apart from the list, so a token whose projects are all deleted
  // reaches nothing rather than everything.
  `
  ALTER TABLE api_tokens ADD COLUMN limited INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE api_token_projects (
    token_id   INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (token_id, project_id)
  ) WITHOUT ROWID;
  CREATE INDEX api_token_projects_project ON api_token_projects(project_id);
  `,
];

/** The schema version this code migrates databases to. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDatabase(file: string, opts: OpenOptions = {}): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  migrate(db, opts);
  // A new database gets its first tenant straight away.
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM tenants").get() as { n: number };
  if (n === 0 && opts.defaultTenant) {
    const now = Date.now();
    db.prepare("INSERT INTO tenants (slug, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(opts.defaultTenant.slug, opts.defaultTenant.name, now, now);
  }
  return db;
}

function migrate(db: DB, opts: OpenOptions): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (row.user_version >= MIGRATIONS.length) return;
  // Rebuilding a table means dropping it, which with foreign keys on would
  // cascade into the tables that reference it. Switch them off (only possible
  // outside a transaction) and check every reference before each commit.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    for (let v = row.user_version; v < MIGRATIONS.length; v++) {
      transaction(db, () => {
        const m = MIGRATIONS[v]!;
        if (typeof m === "string") db.exec(m); else m(db, opts);
        const broken = db.prepare("PRAGMA foreign_key_check").all();
        if (broken.length) throw new Error(`Migration ${v + 1} broke ${broken.length} foreign key reference(s)`);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function transaction<T>(db: DB, fn: () => T): T {
  // Inside another transaction, a savepoint: all or nothing with the outer one.
  if (db.isTransaction) {
    db.exec("SAVEPOINT nested");
    try {
      const out = fn();
      db.exec("RELEASE nested");
      return out;
    } catch (err) {
      // If SQLite already rolled the whole transaction back, keep the original error.
      try { db.exec("ROLLBACK TO nested; RELEASE nested"); } catch { /* outer transaction gone */ }
      throw err;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
