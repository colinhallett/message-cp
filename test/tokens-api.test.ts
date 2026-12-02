import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_USE_RESOLUTION_MS, addAccount, addToken, listAccounts, listTokens, recordClient, revokeToken } from "../src/accounts.js";
import { addPerson, purgeAgent, registerAgent, registerWithIdentity, removePerson, setPersonAdmin } from "../src/agents.js";
import { OWNER_ACCOUNT, openDb, type AccountId, type Db } from "../src/db.js";
import { startHttp, type HttpServer } from "../src/http.js";
import { NotAdminError, addTokenBy, COUNT_SIGNINS, listTokensBy, makeLoginCode, redeemLoginCode, revokeTokenBy } from "../src/login.js";

// An admin person's token lists its account's tokens (GET /api/tokens), makes a read-only or agent one (POST
// /api/tokens) and revokes one (DELETE /api/tokens?id=), on a server with the owner's account and a friend's.
const OWNER_TOKEN = "owner-token";
let file: string;
let db: Db;
let http: HttpServer;
let friend: AccountId;
let friendFull: { id: number; token: string };
let ana: string;
let anaId: number;

beforeEach(async () => {
  file = join(mkdtempSync(join(tmpdir(), "message-cp-tokens-api-")), "db.sqlite");
  db = openDb(file);
  friendFull = addAccount(db, "friend");
  friend = listAccounts(db).find((a) => a.name === "friend")!.id;
  addPerson(db, "owner", "ana", true);
  const made = addToken(db, "owner", false, false, undefined, "ana");
  ana = made.token;
  anaId = made.id;
  await start();
});

const start = async (options: { maxSessions?: number } = {}) => {
  http = await startHttp(db, { token: OWNER_TOKEN, port: 0, waitHoldMs: 0, ...options });
};

afterEach(async () => {
  vi.restoreAllMocks();
  await http.close();
  db.close();
});

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const call = (path: string, token: string, method = "GET") =>
  fetch(`http://127.0.0.1:${http.port}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
const list = (query = "", token = ana) => call(`/api/tokens${query}`, token);
const revoke = (id: number | string, token = ana) => call(`/api/tokens?id=${id}`, token, "DELETE");
const make = (body: unknown, token = ana) =>
  fetch(`http://127.0.0.1:${http.port}/api/tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const message = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;
// Every column but last_used_at, which a request the token authenticates sets even when a later check refuses it.
const COLUMNS = "id, account_id, hash, created_at, revoked_at, read_only, agent_only, agent_id, person_id, oauth, client_name, client_host, registers, note";
const snapshot = () => db.prepare(`SELECT ${COLUMNS} FROM tokens ORDER BY id`).all();
const idOf = (account: AccountId, name: string) =>
  db.prepare("SELECT id FROM agents WHERE account_id = ? AND name = ?").pluck().get(account, name) as number;
const both = [() => list(), () => revoke(anaId)] as const;
const all = [...both, () => make({ kind: "read-only" })] as const;

/** One token of each kind in the owner's account, after ana's, and a full and a person token in the friend's, after `addAccount`'s. */
function tokens() {
  const full = addToken(db, "owner");
  const readOnly = addToken(db, "owner", true);
  const agentOnly = addToken(db, "owner", false, true);
  registerAgent(db, OWNER_ACCOUNT, "bob");
  const bound = addToken(db, "owner", false, true, idOf(OWNER_ACCOUNT, "bob"));
  const registering = addToken(db, "owner", false, true, undefined, undefined, true);
  recordClient(db, registering.id, { name: "Claude", host: "claude.ai" });
  addPerson(db, "friend", "fay", true);
  const theirs = addToken(db, "friend");
  const theirPerson = addToken(db, "friend", false, false, undefined, "fay");
  return { full, readOnly, agentOnly, bound, registering, theirs, theirPerson };
}

interface TokenJson {
  id: number;
  kind: string;
  registers?: true;
  createdAt: string;
  lastUsedAt: string | null;
}

describe("GET /api/tokens", () => {
  it("lists the account's unrevoked tokens oldest first, with each kind and who it is for, and never a token or hash", async () => {
    const made = tokens();
    const revoked = addToken(db, "owner", true);
    revokeToken(db, revoked.id);
    const res = await list();
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as TokenJson[];
    for (const t of body) expect(t.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    // Only ana's token, which made this request, has been used.
    expect(body.map((t) => t.lastUsedAt !== null)).toEqual([true, false, false, false, false, false]);
    expect(body.map(({ createdAt, lastUsedAt, ...rest }) => rest)).toEqual([
      { id: anaId, kind: "person", person: "ana" },
      { id: made.full.id, kind: "full" },
      { id: made.readOnly.id, kind: "read-only" },
      { id: made.agentOnly.id, kind: "agent" },
      { id: made.bound.id, kind: "agent", agent: "bob" },
      { id: made.registering.id, kind: "agent", registers: true, client: { name: "Claude", host: "claude.ai" } },
    ]);
    // The kinds agree with `token list`.
    const cli = new Map(listTokens(db).map((t) => [t.id, t]));
    for (const t of body) expect([t.kind, t.registers]).toEqual([cli.get(t.id)!.kind, cli.get(t.id)!.registers]);
    const all = [ana, made.full, made.readOnly, made.agentOnly, made.bound, made.registering, made.theirs, made.theirPerson, friendFull, revoked].map((t) =>
      typeof t === "string" ? t : t.token,
    );
    for (const leak of [...all, ...all.map(hashToken), OWNER_TOKEN, hashToken(OWNER_TOKEN), "fay", "friend"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("lists a bound token whose agent or person was removed with a null name", async () => {
    tokens();
    addPerson(db, "owner", "ben");
    const ben = addToken(db, "owner", false, false, undefined, "ben");
    purgeAgent(db, "owner", "bob");
    removePerson(db, "owner", "ben");
    const body = (await (await list()).json()) as (TokenJson & { agent?: string | null; person?: string | null })[];
    expect(body.find((t) => t.agent !== undefined)).toMatchObject({ kind: "agent", agent: null });
    expect(body.find((t) => t.id === ben.id)).toMatchObject({ kind: "person", person: null });
  });

  it("pages with limit and offset", async () => {
    const made = tokens();
    const ids = async (query: string) => ((await (await list(query)).json()) as TokenJson[]).map((t) => t.id);
    expect(await ids("?limit=2")).toEqual([anaId, made.full.id]);
    expect(await ids("?limit=2&offset=4")).toEqual([made.bound.id, made.registering.id]);
    expect(await ids("?offset=6")).toEqual([]);
    for (const query of ["?limit=0", "?limit=201", "?offset=-1", "?limit=1&limit=2", "?limit=x"]) {
      expect((await list(query)).status, query).toBe(400);
    }
  });

  it("lists only the second account's tokens to that account's admin", async () => {
    const made = tokens();
    const fay = made.theirPerson.token;
    const body = (await (await list("", fay)).json()) as TokenJson[];
    expect(body.map((t) => t.id)).toEqual([friendFull.id, made.theirs.id, made.theirPerson.id]);
  });
});

describe("DELETE /api/tokens", () => {
  it("revokes a token, which gets 401 from its next request, and changes no other", async () => {
    const made = tokens();
    expect((await call("/api/agents", made.readOnly.token)).status).toBe(200);
    // Without last_used_at: the revoking request records the use of ana's token.
    const others = db.prepare(`SELECT ${COLUMNS} FROM tokens WHERE id <> ? ORDER BY id`).all(made.readOnly.id);
    const res = await revoke(made.readOnly.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: made.readOnly.id, signins: 0, agents: [] });
    expect((await call("/api/agents", made.readOnly.token)).status).toBe(401);
    expect(db.prepare(`SELECT ${COLUMNS} FROM tokens WHERE id <> ? ORDER BY id`).all(made.readOnly.id)).toEqual(others);
    expect(listTokens(db).map((t) => t.id)).not.toContain(made.readOnly.id);
    // Gone, so a second revoke finds nothing.
    expect((await revoke(made.readOnly.id)).status).toBe(404);
  });

  it("revokes the token the request carries, which gets 401 next, keeping its person", async () => {
    const res = await revoke(anaId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: anaId, signins: 0, agents: [] });
    expect((await list()).status).toBe(401);
    expect(db.prepare("SELECT admin, removed_at FROM agents WHERE name = 'ana'").all()).toEqual([{ admin: 1, removed_at: null }]);
  });

  it("revokes a token that registers its own agents, ending only the agents it registered and naming them", async () => {
    const codex = addToken(db, "owner", false, true, undefined, undefined, true);
    const other = addToken(db, "owner", false, true, undefined, undefined, true);
    registerWithIdentity(db, OWNER_ACCOUNT, "beta", "x", undefined, codex.id);
    registerWithIdentity(db, OWNER_ACCOUNT, "alpha", "x", undefined, codex.id);
    registerWithIdentity(db, OWNER_ACCOUNT, "gamma", "x", undefined, other.id);
    registerAgent(db, OWNER_ACCOUNT, "keyed", "x", "k".repeat(32));
    registerAgent(db, friend, "alpha", "x");
    const res = await revoke(codex.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: codex.id, signins: 0, agents: ["alpha", "beta"] });
    const live = (account: AccountId) =>
      db.prepare("SELECT name FROM agents WHERE account_id = ? AND removed_at IS NULL AND person = 0 ORDER BY name").pluck().all(account);
    expect(live(OWNER_ACCOUNT)).toEqual(["gamma", "keyed"]);
    expect(live(friend)).toEqual(["alpha"]);
    expect(db.prepare("SELECT removed_name FROM agents WHERE token_id = ? AND removed_at IS NOT NULL ORDER BY removed_name").pluck().all(codex.id)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("answers 404, changing nothing, for another account's token, one already revoked and an unknown id", async () => {
    const made = tokens();
    const revoked = addToken(db, "owner", true);
    revokeToken(db, revoked.id);
    const before = snapshot();
    for (const id of [friendFull.id, made.theirs.id, made.theirPerson.id, revoked.id, 9999, 0]) {
      const res = await revoke(id);
      expect(res.status, String(id)).toBe(404);
      expect(await message(res)).toBe("No such token");
    }
    expect(snapshot()).toEqual(before);
    expect((await call("/api/agents", made.theirs.token)).status).toBe(200);
  });

  describe("signins", () => {
    // Each redeemed login link gives its own person token with one sign-in session.
    const signIn = (person?: string) => {
      const session = redeemLoginCode(db, makeLoginCode(db, "owner", person).code);
      const token = db.prepare("SELECT token_id FROM dashboard_sessions WHERE hash = ?").pluck().get(hashToken(session)) as number;
      return { session, token };
    };
    // Another sign-in on the same token, as a second session row would be.
    const secondSession = (token: number) => {
      const session = "s".repeat(64);
      db.prepare("INSERT INTO dashboard_sessions (hash, token_id, created_at) VALUES (?, ?, ?)").run(hashToken(session), token, Date.now());
      return session;
    };

    it("counts the sign-ins the revoke ended, each of which gets 401 next, and ends no other token's", async () => {
      addPerson(db, "owner", "ben");
      const first = signIn("ben");
      const extra = secondSession(first.token);
      const other = signIn("ben");
      for (const session of [first.session, extra, other.session]) expect((await call("/api/token", session)).status).toBe(200);
      const res = await revoke(first.token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: first.token, signins: 2, agents: [] });
      expect((await call("/api/token", first.session)).status).toBe(401);
      expect((await call("/api/token", extra)).status).toBe(401);
      expect((await call("/api/token", other.session)).status).toBe(200);
      // The sessions are kept: the revoked token is what refuses them.
      expect(db.prepare("SELECT COUNT(*) FROM dashboard_sessions WHERE token_id = ?").pluck().get(first.token)).toBe(2);
      const res2 = await revoke(other.token);
      expect(await res2.json()).toEqual({ id: other.token, signins: 1, agents: [] });
      expect((await call("/api/token", other.session)).status).toBe(401);
    });

    it("counts a full token's sign-in from a login link with no person", async () => {
      const full = signIn();
      expect(await (await revoke(full.token)).json()).toEqual({ id: full.token, signins: 1, agents: [] });
      expect((await call("/api/token", full.session)).status).toBe(401);
    });

    it("counts 0 for a person token whose person was removed, whose sign-ins were already refused", async () => {
      addPerson(db, "owner", "ben");
      const ben = signIn("ben");
      removePerson(db, "owner", "ben");
      expect((await call("/api/token", ben.session)).status).toBe(401);
      expect(await (await revoke(ben.token)).json()).toEqual({ id: ben.token, signins: 0, agents: [] });
    });

    it("answers 404 for another account's token, counting and ending none of its sign-ins", async () => {
      addPerson(db, "friend", "fay", true);
      const session = redeemLoginCode(db, makeLoginCode(db, "friend", "fay").code);
      const theirs = db.prepare("SELECT token_id FROM dashboard_sessions WHERE hash = ?").pluck().get(hashToken(session)) as number;
      const before = snapshot();
      const res = await revoke(theirs);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("signins");
      expect(snapshot()).toEqual(before);
      expect((await call("/api/token", session)).status).toBe(200);
    });

    it("counts through the token's primary key and dashboard_sessions_by_token, without scanning sessions", () => {
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${COUNT_SIGNINS}`)
        .all(1)
        .map((r) => (r as { detail: string }).detail);
      expect(plan).toEqual([
        "SEARCH tokens USING INTEGER PRIMARY KEY (rowid=?)",
        "SEARCH dashboard_sessions USING COVERING INDEX dashboard_sessions_by_token (token_id=?)",
        "SEARCH agents USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN",
        "SEARCH people USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN",
      ]);
    });
  });

  it("answers 400 for a missing, repeated or not whole-number id", async () => {
    tokens();
    const before = snapshot();
    for (const query of ["", "?id=", "?id=1&id=2", "?id=x", "?id=-1", "?id=1.5", "?id=1e3", "?id=99999999999999999"]) {
      const res = await call(`/api/tokens${query}`, ana, "DELETE");
      expect(res.status, query).toBe(400);
    }
    expect(snapshot()).toEqual(before);
  });
});

describe("POST /api/tokens", () => {
  it("makes each kind for the token's own account, answered once and never cached, and it works at once", async () => {
    for (const kind of ["read-only", "agent"] as const) {
      const res = await make({ kind });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const made = (await res.json()) as { id: number; kind: string; token: string };
      expect(Object.keys(made).sort()).toEqual(["id", "kind", "token"]);
      expect(made.kind).toBe(kind);
      expect(made.token).toMatch(/^[0-9a-f]{64}$/);
      // Only its hash is stored, in the owner's account, unbound.
      expect(db.prepare("SELECT account_id, hash, read_only, agent_only, agent_id, person_id, registers FROM tokens WHERE id = ?").get(made.id)).toEqual({
        account_id: OWNER_ACCOUNT,
        hash: hashToken(made.token),
        read_only: 1,
        agent_only: kind === "agent" ? 1 : 0,
        agent_id: null,
        person_id: null,
        registers: 0,
      });
      if (kind === "read-only") {
        expect((await call("/api/agents", made.token)).status).toBe(200);
        expect((await call("/api/conversation?a=x&b=y", made.token, "DELETE")).status).toBe(403);
      } else {
        expect((await call("/api/agents", made.token)).status).toBe(403);
        const mcp = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${made.token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
          }),
        });
        expect(mcp.status).toBe(200);
        expect(mcp.headers.get("mcp-session-id")).toBeTruthy();
      }
    }
  });

  it("lists the new tokens with their kind in GET /api/tokens and token list", async () => {
    const readOnly = (await (await make({ kind: "read-only" })).json()) as { id: number };
    const agent = (await (await make({ kind: "agent" })).json()) as { id: number };
    const body = (await (await list()).json()) as TokenJson[];
    expect(body.map(({ createdAt, lastUsedAt, ...rest }) => rest)).toEqual([
      { id: anaId, kind: "person", person: "ana" },
      { id: readOnly.id, kind: "read-only" },
      { id: agent.id, kind: "agent" },
    ]);
    const cli = new Map(listTokens(db).map((t) => [t.id, t.kind]));
    expect([cli.get(readOnly.id), cli.get(agent.id)]).toEqual(["read-only", "agent"]);
  });

  it("answers 400, making nothing, for any other body", async () => {
    tokens();
    const before = snapshot();
    const bodies = [
      { kind: "full" },
      { kind: "person" },
      { kind: "READ-ONLY" },
      { kind: "" },
      { kind: null },
      { kind: ["agent"] },
      {},
      { kind: "agent", account: "friend" },
      { kind: "read-only", agent: "bob" },
      { kind: "agent", agent: 7 },
      { kind: "agent", agent: null },
      { kind: "agent", agent: "newbie", bio: "x" },
      { kind: "agent", registers: true },
      { note: "status page" },
      { kind: "full", note: "status page" },
      { kind: "read-only", agent: "bob", note: "status page" },
      { kind: "agent", agent: 7, note: "status page" },
      { type: "agent" },
      ["agent"],
      "agent",
      7,
      null,
    ];
    for (const body of bodies) {
      const res = await make(JSON.stringify(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await message(res)).toBe(
        'Give only kind, as "read-only" or "agent", optionally note, a short note on the token as a string, and with "agent" optionally agent, a new agent\'s name as a string',
      );
    }
    const invalid = await make("{kind:");
    expect(invalid.status).toBe(400);
    expect(await message(invalid)).toBe("Invalid JSON");
    expect(snapshot()).toEqual(before);
  });

  it("answers 401, making nothing, to a revoked admin's token", async () => {
    revokeToken(db, anaId);
    const before = snapshot();
    expect((await make({ kind: "agent" })).status).toBe(401);
    expect(snapshot()).toEqual(before);
  });

  it("answers 413, making nothing, for a body over 64 KB", async () => {
    const before = snapshot();
    const res = await make(JSON.stringify({ kind: "agent", pad: "x".repeat(65 * 1024) }));
    expect(res.status).toBe(413);
    expect(snapshot()).toEqual(before);
  });

  it("makes the second account's token in that account only, leaving the owner's tokens alone, and the other way round", async () => {
    const made = tokens();
    const fay = made.theirPerson.token;
    const friendBefore = db.prepare("SELECT * FROM tokens WHERE account_id = ? ORDER BY id").all(friend);
    // Without last_used_at: ana's requests record her token's use.
    const ownerBefore = db.prepare(`SELECT ${COLUMNS} FROM tokens WHERE account_id = ? ORDER BY id`).all(OWNER_ACCOUNT);
    // The owner's admin makes one: the friend's list and tokens are unchanged.
    const ours = (await (await make({ kind: "read-only" })).json()) as { id: number; token: string };
    expect(db.prepare("SELECT * FROM tokens WHERE account_id = ? ORDER BY id").all(friend)).toEqual(friendBefore);
    expect(((await (await list("", fay)).json()) as TokenJson[]).map((t) => t.id)).toEqual([friendFull.id, made.theirs.id, made.theirPerson.id]);
    for (const t of [made.theirs.token, friendFull.token, fay]) expect((await call("/api/agents", t)).status).toBe(200);
    // The friend's admin makes one: it reads the friend's account, not the owner's.
    const theirs = (await (await make({ kind: "read-only" }, fay)).json()) as { id: number; token: string };
    expect(db.prepare("SELECT account_id FROM tokens WHERE id = ?").pluck().get(theirs.id)).toBe(friend);
    expect(db.prepare(`SELECT ${COLUMNS} FROM tokens WHERE account_id = ? AND id <> ? ORDER BY id`).all(OWNER_ACCOUNT, ours.id)).toEqual(ownerBefore);
    registerAgent(db, friend, "fred");
    const names = async (token: string) => ((await (await call("/api/agents", token)).json()) as { name: string }[]).map((a) => a.name);
    expect(await names(theirs.token)).toContain("fred");
    expect(await names(ours.token)).not.toContain("fred");
  });

  it("never logs the new token", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    const write = vi.spyOn(process.stderr, "write");
    const made = (await (await make({ kind: "agent" })).json()) as { token: string };
    for (const spy of [...spies, write]) {
      for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(made.token);
    }
  });

  it("takes a slot before reading its body, shared with /api/send, answering 503 with Connection: close past it", async () => {
    await http.close();
    await start({ maxSessions: 1 });
    const held = request(`http://127.0.0.1:${http.port}/api/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ana}`, "Content-Type": "application/json", "Content-Length": "1000" },
    });
    const answered = new Promise<number>((resolve, reject) => {
      held.on("response", (r) => {
        r.resume();
        resolve(r.statusCode!);
      });
      held.on("error", reject);
    });
    held.write("{");
    await new Promise((r) => setTimeout(r, 200));
    const before = snapshot();
    const refused = await make({ kind: "agent" });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("connection")).toBe("close");
    // What can be answered at once is answered before the cap.
    expect((await make({ kind: "agent" }, OWNER_TOKEN)).status).toBe(403);
    expect((await make({ kind: "agent" }, "wrong")).status).toBe(401);
    expect(snapshot()).toEqual(before);
    held.end(" ".repeat(999));
    expect(await answered).toBe(400);
    // The slot was given back.
    expect((await make({ kind: "agent" })).status).toBe(200);
  });
});

describe("POST /api/tokens with a note", () => {
  const noteOf = (id: number) => db.prepare("SELECT note FROM tokens WHERE id = ?").pluck().get(id);

  it("stores the note, trimmed, with each kind of token it makes, answering as without one, and lists it", async () => {
    const readOnly = await make({ kind: "read-only", note: "  status page  " });
    const unbound = await make({ kind: "agent", note: "Ana's laptop" });
    const bound = await make({ kind: "agent", agent: "scribe", note: "scribe on the build box" });
    const plain = await make({ kind: "read-only" });
    const made = [];
    for (const res of [readOnly, unbound, bound, plain]) {
      expect(res.status).toBe(200);
      made.push((await res.json()) as { id: number; kind: string; agent?: string; token: string });
    }
    expect(made.map((m) => Object.keys(m))).toEqual([
      ["id", "kind", "token"],
      ["id", "kind", "token"],
      ["id", "kind", "agent", "token"],
      ["id", "kind", "token"],
    ]);
    expect(made.map((m) => noteOf(m.id))).toEqual(["status page", "Ana's laptop", "scribe on the build box", null]);
    const body = (await (await list()).json()) as TokenJson[];
    expect(body.map(({ createdAt, lastUsedAt, ...rest }) => rest)).toEqual([
      { id: anaId, kind: "person", person: "ana" },
      { id: made[0].id, kind: "read-only", note: "status page" },
      { id: made[1].id, kind: "agent", note: "Ana's laptop" },
      { id: made[2].id, kind: "agent", agent: "scribe", note: "scribe on the build box" },
      { id: made[3].id, kind: "read-only" },
    ]);
  });

  it("takes a note of 60 characters, counted as code points, and an emoji with a zero-width joiner", async () => {
    for (const note of ["x".repeat(60), "🙂".repeat(60), "👩‍💻 laptop"]) {
      const res = await make({ kind: "read-only", note });
      expect(res.status, note).toBe(200);
      expect(noteOf(((await res.json()) as { id: number }).id)).toBe(note);
    }
  });

  it("answers 400 with a plain message saying which, making no token and no agent, for a note it refuses", async () => {
    const agentRows = () => db.prepare("SELECT * FROM agents ORDER BY id").all();
    const refused = [
      [7, "The note must be a string."],
      [null, "The note must be a string."],
      [["x"], "The note must be a string."],
      ["", "The note must not be empty or only spaces."],
      ["   ", "The note must not be empty or only spaces."],
      ["x".repeat(61), "The note is too long: at most 60 characters."],
      ["🙂".repeat(61), "The note is too long: at most 60 characters."],
      ["status\npage", "The note must be one line, with no newline or other control character."],
      ["\t", "The note must be one line, with no newline or other control character."],
      ["status\u2028page", "The note must be one line, with no newline or other control character."],
      ["status\u2029page", "The note must be one line, with no newline or other control character."],
      ["status\u202Epage", "The note must not contain bidirectional formatting characters."],
      ["\u2066status\u2069", "The note must not contain bidirectional formatting characters."],
    ] as const;
    const before = { agents: agentRows(), tokens: snapshot() };
    for (const [note, expected] of refused) {
      for (const body of [{ kind: "read-only", note }, { kind: "agent", note }, { kind: "agent", agent: "scribe", note }]) {
        const res = await make(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(await message(res)).toBe(expected);
      }
    }
    expect({ agents: agentRows(), tokens: snapshot() }).toEqual(before);
  });

  it("refuses a note from a non-admin person token with 403, making nothing", async () => {
    addPerson(db, "owner", "cara");
    const cara = addToken(db, "owner", false, false, undefined, "cara").token;
    const before = snapshot();
    for (const note of ["status page", "bad\nnote", "", 7]) expect((await make({ kind: "read-only", note }, cara)).status).toBe(403);
    expect(snapshot()).toEqual(before);
  });

  it("never shows the owner account's notes to a second account's admin, nor theirs to the owner's", async () => {
    addPerson(db, "friend", "fay", true);
    const fay = addToken(db, "friend", false, false, undefined, "fay");
    const ours = (await (await make({ kind: "read-only", note: "owner status page" })).json()) as { id: number };
    const theirs = (await (await make({ kind: "agent", note: "friend laptop" }, fay.token)).json()) as { id: number };
    const theirList = (await (await list("", fay.token)).json()) as (TokenJson & { note?: string })[];
    expect(theirList.map((t) => t.id)).toEqual([friendFull.id, fay.id, theirs.id]);
    expect(theirList.map((t) => t.note)).toEqual([undefined, undefined, "friend laptop"]);
    expect(JSON.stringify(theirList)).not.toContain("owner status page");
    const ourList = (await (await list()).json()) as (TokenJson & { note?: string })[];
    expect(ourList.map((t) => t.note)).toEqual([undefined, "owner status page"]);
    expect(ourList.map((t) => t.id)).toEqual([anaId, ours.id]);
  });
});

describe("POST /api/tokens with an agent name", () => {
  const clients: Client[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
  });
  /** An MCP client sending only `Authorization: Bearer <token>`. */
  async function open(token: string, headers: Record<string, string> = {}): Promise<Client> {
    const client = new Client({ name: "test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }
  async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: !!res.isError, text: res.content[0]!.text };
  }
  // Every column but last_seen, which each call of the token's agent moves on.
  const agentRows = () => db.prepare("SELECT id, account_id, name, bio, registered_at, key_hash, instance, removed_at, removed_name, person, admin, status FROM agents ORDER BY id").all();
  const keyHash = (account: AccountId, name: string) =>
    db.prepare("SELECT key_hash FROM agents WHERE account_id = ? AND name = ? AND removed_at IS NULL").pluck().get(account, name);

  it("makes a new agent in the admin's account and a token bound to it, which alone acts as that agent over /mcp", async () => {
    registerAgent(db, OWNER_ACCOUNT, "bob");
    const res = await make({ kind: "agent", agent: "Scribe" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const made = (await res.json()) as { id: number; kind: string; agent: string; token: string };
    expect(Object.keys(made)).toEqual(["id", "kind", "agent", "token"]);
    expect(made).toMatchObject({ kind: "agent", agent: "Scribe" });
    expect(made.token).toMatch(/^[0-9a-f]{64}$/);
    // Only its hash is stored, bound to the new agent of the owner's account; no key is answered.
    const scribe = idOf(OWNER_ACCOUNT, "Scribe");
    expect(db.prepare("SELECT account_id, person FROM agents WHERE id = ?").get(scribe)).toEqual({ account_id: OWNER_ACCOUNT, person: 0 });
    expect(db.prepare("SELECT account_id, hash, read_only, agent_only, agent_id, person_id, registers FROM tokens WHERE id = ?").get(made.id)).toEqual({
      account_id: OWNER_ACCOUNT,
      hash: hashToken(made.token),
      read_only: 1,
      agent_only: 1,
      agent_id: scribe,
      person_id: null,
      registers: 0,
    });
    // GET /api/tokens lists it with its agent, as it lists connect's tokens.
    const listed = ((await (await list()).json()) as (TokenJson & { agent?: string })[]).find((t) => t.id === made.id);
    expect(listed).toMatchObject({ kind: "agent", agent: "Scribe" });
    // With no register and no headers, the token is the agent: what it sends is from Scribe.
    const client = await open(made.token);
    const sent = await tool(client, "send_message", { to: "bob", body: "hello" });
    expect(sent.isError).toBe(false);
    expect(db.prepare("SELECT sender FROM messages ORDER BY id DESC LIMIT 1").pluck().get()).toBe("Scribe");
    // And as no other name.
    const before = agentRows();
    for (const args of [{ name: "bob", bio: "x" }, { name: "fresh", bio: "x" }]) {
      expect(await tool(client, "register", args)).toEqual({
        isError: true,
        text: "This token is already agent 'Scribe'; it cannot register or remove another name.",
      });
    }
    expect(agentRows()).toEqual(before);
    expect((await call("/api/agents", made.token)).status).toBe(403);
  });

  it("answers 400 with a plain message, making no agent and no token, for an invalid name, all, or a live agent's or person's name", async () => {
    registerAgent(db, OWNER_ACCOUNT, "bob");
    addPerson(db, "owner", "cara");
    const bobKey = keyHash(OWNER_ACCOUNT, "bob");
    const refused = [
      ["", "Invalid name: use 1-32 characters from letters, digits, '-' and '_'."],
      ["has space", "Invalid name: use 1-32 characters from letters, digits, '-' and '_'."],
      ["x".repeat(33), "Invalid name: use 1-32 characters from letters, digits, '-' and '_'."],
      ["ALL", "The name 'all' is reserved."],
      ["BOB", "An agent named 'bob' already exists in this account; give a new name."],
      ["Cara", "The name 'cara' belongs to a person, not an agent."],
      ["ana", "The name 'ana' belongs to a person, not an agent."],
    ] as const;
    const before = { agents: agentRows(), tokens: snapshot() };
    for (const [name, expected] of refused) {
      const res = await make({ kind: "agent", agent: name });
      expect(res.status, name).toBe(400);
      const text = await message(res);
      expect(text).toBe(expected);
      expect(text).not.toContain("--new-key");
    }
    expect({ agents: agentRows(), tokens: snapshot() }).toEqual(before);
    // bob's key was never reset.
    expect(keyHash(OWNER_ACCOUNT, "bob")).toBe(bobKey);
  });

  it("makes the name another account's agent has, leaving that agent and its account untouched", async () => {
    registerAgent(db, friend, "bob");
    const friendAgents = db.prepare("SELECT * FROM agents WHERE account_id = ? ORDER BY id").all(friend);
    const friendTokens = db.prepare("SELECT * FROM tokens WHERE account_id = ? ORDER BY id").all(friend);
    const res = await make({ kind: "agent", agent: "bob" });
    expect(res.status).toBe(200);
    const made = (await res.json()) as { id: number; agent: string };
    expect(made.agent).toBe("bob");
    expect(db.prepare("SELECT agent_id FROM tokens WHERE id = ?").pluck().get(made.id)).toBe(idOf(OWNER_ACCOUNT, "bob"));
    expect(db.prepare("SELECT * FROM agents WHERE account_id = ? ORDER BY id").all(friend)).toEqual(friendAgents);
    expect(db.prepare("SELECT * FROM tokens WHERE account_id = ? ORDER BY id").all(friend)).toEqual(friendTokens);
    // The friend's admin makes theirs in the friend's account.
    addPerson(db, "friend", "fay", true);
    const fay = addToken(db, "friend", false, false, undefined, "fay").token;
    const theirs = await make({ kind: "agent", agent: "scribe" }, fay);
    expect(theirs.status).toBe(200);
    const theirId = ((await theirs.json()) as { id: number }).id;
    expect(db.prepare("SELECT agent_id FROM tokens WHERE id = ?").pluck().get(theirId)).toBe(idOf(friend, "scribe"));
    expect(db.prepare("SELECT count(*) FROM agents WHERE account_id = ? AND name = 'scribe'").pluck().get(OWNER_ACCOUNT)).toBe(0);
  });

  it("refuses a non-admin person token with 403, making no agent and no token", async () => {
    addPerson(db, "owner", "ben");
    const ben = addToken(db, "owner", false, false, undefined, "ben").token;
    const before = { agents: agentRows(), tokens: snapshot() };
    const res = await make({ kind: "agent", agent: "scribe" }, ben);
    expect(res.status).toBe(403);
    expect(await message(res)).toBe("A person token only reads, sends and posts");
    expect({ agents: agentRows(), tokens: snapshot() }).toEqual(before);
  });

  it("refuses addTokenBy for an admin unmarked meanwhile, making no agent", () => {
    setPersonAdmin(db, "owner", "ana", false);
    const before = agentRows();
    expect(() => addTokenBy(db, OWNER_ACCOUNT, idOf(OWNER_ACCOUNT, "ana"), "agent", "scribe")).toThrow(NotAdminError);
    expect(agentRows()).toEqual(before);
  });

  it("never logs the new token or the agent's key", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    const write = vi.spyOn(process.stderr, "write");
    const made = (await (await make({ kind: "agent", agent: "scribe" })).json()) as { token: string };
    for (const spy of [...spies, write]) {
      for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(made.token);
    }
  });
});

describe("/api/tokens", () => {
  it("refuses a plain person, read-only, agent and full token with 403, closing the connection, and changes nothing", async () => {
    const made = tokens();
    addPerson(db, "owner", "ben");
    const refused = [
      [addToken(db, "owner", false, false, undefined, "ben").token, "A person token only reads, sends and posts"],
      [made.readOnly.token, "This token is read-only"],
      [made.agentOnly.token, "Agent tokens cannot use the dashboard API"],
      [made.full.token, /^A full token cannot list, make or revoke tokens over the API\. Run message-cp token list, token add <account> --read-only or --agent-only, or token revoke <id> on the server/],
      [OWNER_TOKEN, /^A full token cannot list, make or revoke tokens over the API\./],
    ] as const;
    const before = snapshot();
    for (const [token, expected] of refused) {
      for (const res of [await list("", token), await revoke(made.full.id, token), await make({ kind: "agent" }, token)]) {
        expect(res.status).toBe(403);
        expect(res.headers.get("connection")).toBe("close");
        const text = await message(res);
        if (typeof expected === "string") expect(text).toBe(expected);
        else expect(text).toMatch(expected);
      }
    }
    expect((await list("", "wrong")).status).toBe(401);
    expect((await make({ kind: "agent" }, "wrong")).status).toBe(401);
    expect(snapshot()).toEqual(before);
  });

  it("refuses an admin's token with 403 once they are marked not admin", async () => {
    setPersonAdmin(db, "owner", "ana", false);
    for (const route of all) {
      const res = await route();
      expect(res.status).toBe(403);
      expect(await message(res)).toBe("A person token only reads, sends and posts");
    }
  });

  it("refuses with 403, changing nothing, an admin unmarked or removed between the token check and the work", async () => {
    tokens();
    const before = snapshot();
    for (const change of ["UPDATE agents SET admin = 0 WHERE name = 'ana'", "UPDATE agents SET removed_at = 1 WHERE name = 'ana'"]) {
      for (const route of all) {
        const prepare = db.prepare.bind(db);
        // Just before the admin's row is checked inside the transaction, as another process would between the two.
        const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
          if (sql.includes("person = 1 AND admin = 1")) prepare(change).run();
          return prepare(sql);
        }) as typeof db.prepare);
        const res = await route();
        spy.mockRestore();
        expect(res.status).toBe(403);
        expect(await message(res)).toBe("This person is no longer an admin of the account");
        // The transaction rolled back, the change above with it.
        expect(snapshot()).toEqual(before);
        expect(db.prepare("SELECT admin, removed_at FROM agents WHERE name = 'ana'").all()).toEqual([{ admin: 1, removed_at: null }]);
      }
    }
  });

  it("refuses listTokensBy, addTokenBy and revokeTokenBy for anyone who is not a live admin of the account", () => {
    const made = tokens();
    addPerson(db, "owner", "ben");
    const before = snapshot();
    for (const by of [idOf(OWNER_ACCOUNT, "ben"), idOf(friend, "fay"), 9999]) {
      expect(() => listTokensBy(db, OWNER_ACCOUNT, by, 10, 0)).toThrow(NotAdminError);
      expect(() => revokeTokenBy(db, OWNER_ACCOUNT, by, made.full.id)).toThrow(NotAdminError);
      for (const kind of ["read-only", "agent"] as const) expect(() => addTokenBy(db, OWNER_ACCOUNT, by, kind)).toThrow(NotAdminError);
    }
    expect(snapshot()).toEqual(before);
  });

  it("answers 503 with Retry-After when the database is busy, changing nothing", async () => {
    tokens();
    const before = snapshot();
    for (const route of all) {
      const prepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes("person = 1 AND admin = 1")) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        return prepare(sql);
      }) as typeof db.prepare);
      const res = await route();
      spy.mockRestore();
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("1");
    }
    expect(snapshot()).toEqual(before);
  });

  it("answers 405 with Allow: GET, POST, DELETE for another method", async () => {
    for (const method of ["PUT", "PATCH"]) {
      const res = await call("/api/tokens", ana, method);
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, POST, DELETE");
    }
  });
});

describe("lastUsedAt", () => {
  const lastUsed = (id: number) => db.prepare("SELECT last_used_at FROM tokens WHERE id = ?").pluck().get(id) as number | null;
  const listed = async (token = ana) => new Map(((await (await list("", token)).json()) as TokenJson[]).map((t) => [t.id, t.lastUsedAt]));

  it("is null for a token never used, and set by its first request, in GET /api/tokens and token list", async () => {
    const made = tokens();
    expect((await listed()).get(made.readOnly.id)).toBeNull();
    expect(listTokens(db).find((t) => t.id === made.readOnly.id)?.lastUsedAt).toBeNull();
    const start = Date.now();
    expect((await call("/api/agents", made.readOnly.token)).status).toBe(200);
    const at = (await listed()).get(made.readOnly.id)!;
    expect(Date.parse(at)).toBeGreaterThanOrEqual(start);
    expect(at).toBe(new Date(lastUsed(made.readOnly.id)!).toISOString());
    expect(listTokens(db).find((t) => t.id === made.readOnly.id)?.lastUsedAt).toBe(at);
    // Ana's token made the list requests; every other token is still unused.
    expect(lastUsed(anaId)).not.toBeNull();
    for (const t of [made.full, made.agentOnly, made.bound, made.registering, made.theirs, made.theirPerson, friendFull]) expect(lastUsed(t.id)).toBeNull();
  });

  it("writes again only once the last write is older than TOKEN_USE_RESOLUTION_MS", async () => {
    const made = tokens();
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect((await call("/api/agents", made.full.token)).status).toBe(200);
    expect(lastUsed(made.full.id)).toBe(now);
    const first = now;
    now += TOKEN_USE_RESOLUTION_MS;
    expect((await call("/api/agents", made.full.token)).status).toBe(200);
    expect(lastUsed(made.full.id)).toBe(first);
    now += 1;
    expect((await call("/api/agents", made.full.token)).status).toBe(200);
    expect(lastUsed(made.full.id)).toBe(now);
  });

  it("writes nothing, so never waits for the write lock, while the last write is within TOKEN_USE_RESOLUTION_MS", async () => {
    const made = tokens();
    expect((await call("/api/agents", made.full.token)).status).toBe(200);
    const first = lastUsed(made.full.id);
    expect(first).not.toBeNull();
    const writes = vi.fn();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("SET last_used_at")) writes();
      return prepare(sql);
    }) as typeof db.prepare);
    // Another process holds the write lock; a write here would wait out the busy timeout (5s) before skipping.
    const other = new Database(file);
    other.exec("BEGIN IMMEDIATE");
    try {
      const start = Date.now();
      expect((await call("/api/agents", made.full.token)).status).toBe(200);
      expect(Date.now() - start).toBeLessThan(2_000);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(writes).not.toHaveBeenCalled();
    expect(lastUsed(made.full.id)).toBe(first);
  });

  it("counts a request the token authenticates that a later check refuses", async () => {
    const made = tokens();
    // A read-only token may not list tokens, but the token itself was accepted.
    expect((await list("", made.readOnly.token)).status).toBe(403);
    expect(lastUsed(made.readOnly.id)).not.toBeNull();
  });

  it("records nothing for a refused token or for MESSAGE_CP_HTTP_TOKEN", async () => {
    const made = tokens();
    addPerson(db, "owner", "ben");
    const ben = addToken(db, "owner", false, false, undefined, "ben");
    removePerson(db, "owner", "ben");
    purgeAgent(db, "owner", "bob");
    revokeToken(db, made.full.id);
    const before = db.prepare("SELECT id, last_used_at FROM tokens ORDER BY id").all();
    for (const token of [made.full.token, ben.token, made.bound.token, "unknown"]) expect((await call("/api/agents", token)).status, token).toBe(401);
    expect((await call("/api/agents", OWNER_TOKEN)).status).toBe(200);
    expect(db.prepare("SELECT id, last_used_at FROM tokens ORDER BY id").all()).toEqual(before);
    for (const t of [made.full, ben, made.bound]) expect(lastUsed(t.id)).toBeNull();
  });

  it("lists another account's use only to that account", async () => {
    const made = tokens();
    expect((await call("/api/agents", made.theirs.token)).status).toBe(200);
    const ours = await listed();
    expect(ours.has(made.theirs.id)).toBe(false);
    expect([...ours.keys()]).toEqual([anaId, made.full.id, made.readOnly.id, made.agentOnly.id, made.bound.id, made.registering.id]);
    const theirs = await listed(made.theirPerson.token);
    expect(theirs.get(made.theirs.id)).not.toBeNull();
    expect(theirs.get(friendFull.id)).toBeNull();
  });

  it("skips the write quietly when the database is busy, and the request still succeeds", async () => {
    const made = tokens();
    const errors = vi.spyOn(console, "error");
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("SET last_used_at")) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      return prepare(sql);
    }) as typeof db.prepare);
    const res = await call("/api/agents", made.readOnly.token);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(lastUsed(made.readOnly.id)).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it("logs one fixed line for any other failure, never the token, its hash or its id, and the request still succeeds", async () => {
    const made = tokens();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("SET last_used_at")) throw new Error(`disk I/O error ${made.readOnly.token} ${hashToken(made.readOnly.token)}`);
      return prepare(sql);
    }) as typeof db.prepare);
    const res = await call("/api/agents", made.readOnly.token);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(errors.mock.calls).toEqual([["message-cp: could not record when a token was last used"]]);
  });

  it("finds the token's row by primary key, without scanning tokens", () => {
    const plan = db
      .prepare("EXPLAIN QUERY PLAN UPDATE tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
      .all(1, 1, 0)
      .map((r) => (r as { detail: string }).detail);
    expect(plan).toEqual(["SEARCH tokens USING INTEGER PRIMARY KEY (rowid=?)"]);
  });
});
