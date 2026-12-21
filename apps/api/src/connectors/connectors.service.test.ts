import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sealConnectorSecret } from "@berry/shared";
import type { SqlExecutor } from "../db/cloud-database.service.ts";
import { ConnectorsService } from "./connectors.service.ts";

const TENANT_ID = "00000000-0000-7000-8000-000000000001";
const USER_ID = "00000000-0000-7000-8000-000000000201";
const SECOND_USER_ID = "00000000-0000-7000-8000-000000000202";
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

type TestRow = Record<string, unknown>;

function customRow(overrides: TestRow = {}): TestRow {
  return {
    id: "connector_mcp_test",
    connector_key: "custom-mcp-test",
    kind: "custom_mcp",
    provider: "mcp",
    name: "Test MCP",
    description: "Test connector",
    enabled: true,
    max_access_level: "full",
    workspace_access_mode: null,
    auth_strategy: "shared",
    transport: "streamable-http",
    endpoint_url: "http://localhost:4000/mcp",
    auth_type: "bearer",
    publication_status: "published",
    approval_status: "approved",
    requested_by: null,
    reviewed_by: null,
    reviewed_at: null,
    shared_credential_envelope: { version: 1, algorithm: "aes-256-gcm", iv: "old", ciphertext: "old", tag: "old" },
    config: {
      discoveredTools: [{ name: "old_tool", description: null, inputSchema: { type: "object" } }],
      allowedTools: ["old_tool"],
      lastDiscoveredAt: "2026-01-01T00:00:00.000Z",
    },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function googleRow(overrides: TestRow = {}): TestRow {
  return {
    id: "connector_google_workspace",
    connector_key: "google-workspace",
    kind: "app",
    provider: "google",
    name: "Google Workspace",
    description: "Google Workspace connector",
    enabled: true,
    max_access_level: "read",
    workspace_access_mode: "search_workspace",
    auth_strategy: "personal",
    transport: null,
    endpoint_url: null,
    auth_type: "oauth",
    publication_status: "published",
    shared_credential_envelope: null,
    config: {},
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function serviceHarness(initialRow: TestRow | null) {
  let row = initialRow;
  let connection: TestRow | null = null;
  const requesters = new Set<string>();
  if (typeof initialRow?.requested_by === "string") requesters.add(initialRow.requested_by);
  const executions: Array<{ sql: string; params: readonly unknown[] }> = [];
  const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  const executor: SqlExecutor = {
    execute: async (sql, params = []) => {
      executions.push({ sql, params });
      if (sql.includes("INSERT INTO organization_connectors") && sql.includes("approval_status, requested_by")) {
        row = customRow({
          id: params[0],
          connector_key: params[2],
          name: params[3],
          description: params[4],
          enabled: false,
          max_access_level: "full",
          auth_strategy: "personal",
          transport: "streamable-http",
          endpoint_url: params[5],
          auth_type: "oauth",
          publication_status: "draft",
          approval_status: "pending",
          requested_by: params[7],
          config: JSON.parse(String(params[6])),
          shared_credential_envelope: null,
        });
      } else if (sql.includes("INSERT INTO organization_connectors")) {
        row = customRow({
          ...(row ?? {}),
          id: params[0],
          connector_key: params[2],
          name: params[3],
          description: params[4],
          enabled: false,
          max_access_level: params[5],
          auth_strategy: params[6],
          transport: params[7],
          endpoint_url: params[8],
          auth_type: params[9],
          shared_credential_envelope: params[10] ? JSON.parse(String(params[10])) : null,
          publication_status: "draft",
          config: JSON.parse(String(params[11])),
        });
      }
      if (sql.includes("INSERT INTO connector_approval_requests") && typeof params[2] === "string") {
        requesters.add(params[2]);
      }
      if (sql.includes("DELETE FROM connector_connections")) connection = null;
      if (sql.includes("INSERT INTO connector_connections")) {
        connection = {
          id: params[0],
          connector_id: params[2],
          user_id: params[3],
          access_level: params[4],
          credential_envelope: JSON.parse(String(params[5])),
          account_email: params[6],
          account_subject: params[7],
          granted_scopes: params[8],
          status: "connected",
          expires_at: params[9],
          last_error_code: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        };
      }
    },
    query: async <T>(sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes("UPDATE organization_connectors") && sql.includes("approval_status='pending'")) {
        if (!row || row.id !== params[4] || row.kind !== "custom_mcp" || row.approval_status !== "pending") return [];
        row = {
          ...row,
          approval_status: params[0],
          reviewed_by: params[1],
          reviewed_at: "2026-01-02T00:00:00.000Z",
          enabled: params[2],
          publication_status: params[3],
          config: { ...(row.config as Record<string, unknown>), serverApproved: params[2] },
        };
        return [{ id: row.id }] as T[];
      }
      if (sql.includes("FROM connector_approval_requests AS request")) {
        return (row && requesters.has(String(params[0])) ? [{ id: row.id }] : []) as T[];
      }
      if (sql.includes("SELECT * FROM organization_connectors WHERE id=")) return (row ? [row] : []) as T[];
      if (sql.includes("WHERE kind='custom_mcp' AND endpoint_url=$1")) return (row && row.endpoint_url === params[0] ? [row] : []) as T[];
      if (sql.includes("SELECT * FROM organization_connectors ORDER BY")) return (row ? [row] : []) as T[];
      if (sql.includes("SELECT * FROM connector_connections")) return (connection ? [connection] : []) as T[];
      if (sql.includes("SELECT * FROM connector_provider_credentials")) return [] as T[];
      return [] as T[];
    },
  };
  const database = {
    withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor),
  };
  return {
    executions,
    queries,
    requesters,
    service: new ConnectorsService(database as never, {
      NODE_ENV: "development",
      BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY,
    }),
  };
}

describe("ConnectorsService custom MCP credential lifecycle", () => {
  it("creates member-submitted Streamable HTTP OAuth servers as pending and disabled", async () => {
    const { service, executions } = serviceHarness(null);

    const result = await service.requestCustom(TENANT_ID, USER_ID, { url: "http://localhost:5000/mcp" });

    expect(result).toMatchObject({
      kind: "custom_mcp",
      transport: "streamable-http",
      authType: "oauth",
      authStrategy: "personal",
      approvalStatus: "pending",
      publicationStatus: "draft",
      enabled: false,
      serverApproved: false,
    });
    expect(executions.some(({ sql }) => sql.includes("approval_status, requested_by"))).toBe(true);
    expect(executions.some(({ sql }) => sql.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(executions.some(({ sql }) => sql.includes("INSERT INTO connector_approval_requests"))).toBe(true);
  });

  it("scopes pending status to requesters while reusing one connector", async () => {
    const { service, executions, requesters } = serviceHarness(null);

    await service.requestCustom(TENANT_ID, USER_ID, { url: "http://localhost:5000/mcp" });

    await expect(service.listCustomRequests(TENANT_ID, USER_ID)).resolves.toHaveLength(1);
    await expect(service.listCustomRequests(TENANT_ID, SECOND_USER_ID)).resolves.toEqual([]);

    await service.requestCustom(TENANT_ID, SECOND_USER_ID, { url: "http://localhost:5000/mcp" });

    await expect(service.listCustomRequests(TENANT_ID, SECOND_USER_ID)).resolves.toHaveLength(1);
    expect(requesters).toEqual(new Set([USER_ID, SECOND_USER_ID]));
    expect(executions.filter(({ sql }) => sql.includes("INSERT INTO organization_connectors"))).toHaveLength(1);
    expect(executions.filter(({ sql }) => sql.includes("pg_advisory_xact_lock"))).toHaveLength(2);
  });

  it("reuses the organization approval when a second member adds the same server", async () => {
    const { service, executions, requesters } = serviceHarness(null);
    const input = { url: "http://localhost:5000/mcp" };
    const first = await service.requestCustom(TENANT_ID, USER_ID, input);
    await service.reviewCustomRequest(TENANT_ID, USER_ID, first.id, "approved");

    const second = await service.requestCustom(TENANT_ID, SECOND_USER_ID, input);

    expect(second).toMatchObject({
      id: first.id,
      approvalStatus: "approved",
      publicationStatus: "published",
      enabled: true,
      authStrategy: "personal",
      credentialConfigured: false,
    });
    expect(executions.filter(({ sql }) => sql.includes("INSERT INTO organization_connectors"))).toHaveLength(1);
    expect(executions.filter(({ sql }) => sql.includes("INSERT INTO connector_approval_requests"))).toHaveLength(1);
    expect(requesters.has(SECOND_USER_ID)).toBe(false);
  });

  it("does not create a duplicate when an approved server is currently unavailable", async () => {
    const { service, executions } = serviceHarness(customRow({
      endpoint_url: "http://localhost:5000/mcp",
      enabled: false,
      publication_status: "draft",
      approval_status: "approved",
    }));

    await expect(service.requestCustom(TENANT_ID, USER_ID, { url: "http://localhost:5000/mcp" }))
      .rejects.toThrow("already exists but is not available");

    expect(executions.some(({ sql }) => sql.includes("INSERT INTO organization_connectors"))).toBe(false);
    expect(executions.some(({ sql }) => sql.includes("INSERT INTO connector_approval_requests"))).toBe(false);
  });

  it("publishes an approved request to the organization catalog without sharing credentials", async () => {
    const { service, queries } = serviceHarness(customRow({
      enabled: false,
      auth_strategy: "personal",
      auth_type: "oauth",
      publication_status: "draft",
      approval_status: "pending",
      requested_by: USER_ID,
      shared_credential_envelope: null,
      config: { serverApproved: false },
    }));

    const result = await service.reviewCustomRequest(TENANT_ID, USER_ID, "connector_mcp_test", "approved");

    expect(result).toMatchObject({
      approvalStatus: "approved",
      publicationStatus: "published",
      enabled: true,
      serverApproved: true,
      authStrategy: "personal",
      credentialConfigured: false,
    });
    const transition = queries.find(({ sql }) => sql.includes("UPDATE organization_connectors"));
    expect(transition?.sql).toContain("approval_status='pending'");
    await expect(service.reviewCustomRequest(TENANT_ID, USER_ID, "connector_mcp_test", "rejected"))
      .rejects.toThrow("no longer pending");
  });

  it("admits an approved server with a live tool catalog even before tools are cached", async () => {
    const row = customRow({
      auth_type: "none",
      auth_strategy: "personal",
      shared_credential_envelope: null,
      config: { serverApproved: true },
    });
    const executor: SqlExecutor = {
      execute: async () => undefined,
      query: async <T>(sql: string) => sql.includes("enabled=true") ? [row] as T[] : [],
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { NODE_ENV: "development", BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });

    const runtime = await service.runtime(TENANT_ID, USER_ID);

    expect(runtime).toHaveLength(1);
    expect(runtime[0]).not.toHaveProperty("allowedTools");
  });

  it("exposes every discovered tool from an organization-approved server on the first model call", async () => {
    const row = customRow({
      auth_type: "none",
      auth_strategy: "personal",
      shared_credential_envelope: null,
      config: {
        serverApproved: true,
        discoveredTools: [
          { name: "calculate", description: "Calculate pricing", inputSchema: { type: "object" } },
          { name: "explain", description: "Explain pricing", inputSchema: { type: "object" } },
        ],
      },
    });
    const executor: SqlExecutor = {
      execute: async () => undefined,
      query: async <T>(sql: string) => sql.includes("enabled=true") ? [row] as T[] : [],
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { NODE_ENV: "development", BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });

    const runtime = await service.runtime(TENANT_ID, USER_ID);

    expect(runtime[0]).toMatchObject({
      defaultTools: ["calculate", "explain"],
      cachedTools: [
        expect.objectContaining({ name: "calculate" }),
        expect.objectContaining({ name: "explain" }),
      ],
    });
    expect(runtime[0]).not.toHaveProperty("allowedTools");
  });

  it("invalidates credentials and reviewed tools when the MCP authority changes", async () => {
    const { service, executions } = serviceHarness(customRow());

    const result = await service.saveCustom(TENANT_ID, USER_ID, {
      id: "connector_mcp_test",
      name: "Test MCP",
      description: "Moved server",
      url: "http://localhost:5000/mcp",
      transport: "streamable-http",
      authType: "bearer",
      authStrategy: "shared",
      maxAccessLevel: "full",
      sharedCredential: "replacement-token",
    });

    expect(executions.some(({ sql }) => sql.includes("DELETE FROM connector_oauth_states"))).toBe(true);
    expect(executions.some(({ sql }) => sql.includes("DELETE FROM connector_connections"))).toBe(true);
    expect(result.tools).toEqual([]);
    expect(result.publicationStatus).toBe("draft");
  });

  it("requires a replacement shared token when the authority changes", async () => {
    const { service, executions } = serviceHarness(customRow());

    await expect(service.saveCustom(TENANT_ID, USER_ID, {
      id: "connector_mcp_test",
      name: "Test MCP",
      url: "http://localhost:5000/mcp",
      transport: "streamable-http",
      authType: "bearer",
      authStrategy: "shared",
      maxAccessLevel: "full",
    })).rejects.toThrow("shared bearer token is required");

    expect(executions).toEqual([]);
  });

  it("stores the administrator's personal bearer token for draft discovery", async () => {
    const { service, executions } = serviceHarness(null);

    const result = await service.saveCustom(TENANT_ID, USER_ID, {
      name: "Personal MCP",
      url: "http://localhost:5000/mcp",
      transport: "streamable-http",
      authType: "bearer",
      authStrategy: "personal",
      maxAccessLevel: "full",
      personalCredential: "admin-discovery-token",
    });

    expect(executions.some(({ sql }) => sql.includes("INSERT INTO connector_connections"))).toBe(true);
    expect(result.credentialConfigured).toBe(true);
    expect(result.connectionStatus).toBe("connected");
  });

  it("skips a connector with an unreadable shared credential while preserving the stored envelope", async () => {
    const invalidEnvelope = await sealConnectorSecret("shared-token", ENCRYPTION_KEY, "wrong-context");
    const row = customRow({ shared_credential_envelope: invalidEnvelope });
    const executions: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      execute: async (sql, params = []) => { executions.push({ sql, params }); },
      query: async <T>(sql: string) => sql.includes("enabled=true") ? [row] as T[] : [],
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, {
      NODE_ENV: "development",
      BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY,
    });

    await expect(service.runtime(TENANT_ID, USER_ID)).resolves.toEqual([]);
    expect(executions.some(({ sql, params }) =>
      sql.includes("shared_credential_envelope=NULL") && params[1] === row.id
    )).toBe(false);
  });
});

describe("ConnectorsService Google authorization policy", () => {
  it("uses selected files as the default Workspace access boundary", async () => {
    const { service } = serviceHarness(null);

    const connectors = await service.list(TENANT_ID, USER_ID);

    expect(connectors.find((connector) => connector.key === "google-workspace")?.workspaceAccessMode)
      .toBe("selected_files");
  });

  it("invalidates existing tokens when Workspace access mode changes", async () => {
    let row = googleRow();
    const pickerEnvelope = await sealConnectorSecret(
      "picker-api-key",
      ENCRYPTION_KEY,
      `${TENANT_ID}:provider:google:picker-api-key`,
    );
    const executions: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      execute: async (sql, params = []) => {
        executions.push({ sql, params });
        if (sql.includes("UPDATE organization_connectors SET enabled=")) {
          row = { ...row, enabled: params[0], max_access_level: params[1], workspace_access_mode: params[2] };
        }
      },
      query: async <T>(sql: string) => {
        if (sql.includes("WHERE connector_key=$1 FOR UPDATE")) return [row] as T[];
        if (sql.includes("SELECT picker_api_key_envelope")) return [{ picker_api_key_envelope: pickerEnvelope, picker_project_number: "123456789" }] as T[];
        if (sql.includes("ORDER BY kind, name")) return [row] as T[];
        return [] as T[];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });

    await service.updateBuiltIn(TENANT_ID, USER_ID, "google-workspace", {
      enabled: true,
      maxAccessLevel: "read",
      workspaceAccessMode: "selected_files",
    });

    expect(executions.some(({ sql }) => sql.includes("DELETE FROM connector_oauth_states WHERE tenant_id=$1::uuid AND connector_id=$2"))).toBe(true);
    const invalidation = executions.find(({ sql }) => sql.includes("last_error_code=$3"));
    expect(invalidation?.sql).toContain("credential_envelope=NULL");
    expect(invalidation?.params).toEqual([TENANT_ID, "connector_google_workspace", "workspace_access_mode_changed"]);
  });

  it("requires Google Picker before Selected files can be enabled", async () => {
    const row = googleRow({ enabled: false, workspace_access_mode: "selected_files" });
    const executor: SqlExecutor = {
      execute: async () => undefined,
      query: async <T>(sql: string) => {
        if (sql.includes("WHERE connector_key=$1 FOR UPDATE")) return [row] as T[];
        return [] as T[];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });

    await expect(service.updateBuiltIn(TENANT_ID, USER_ID, "google-workspace", {
      enabled: true,
      maxAccessLevel: "read",
      workspaceAccessMode: "selected_files",
    })).rejects.toThrow("Configure a Google Picker API key and project number");
  });

  it("requires reauthorization when an administrator downgrades full access to read", async () => {
    let row = googleRow({ max_access_level: "full" });
    const executions: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      execute: async (sql, params = []) => {
        executions.push({ sql, params });
        if (sql.includes("UPDATE organization_connectors SET enabled=")) {
          row = { ...row, enabled: params[0], max_access_level: params[1], workspace_access_mode: params[2] };
        }
      },
      query: async <T>(sql: string) => {
        if (sql.includes("WHERE connector_key=$1 FOR UPDATE")) return [row] as T[];
        if (sql.includes("ORDER BY kind, name")) return [row] as T[];
        return [] as T[];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });

    await service.updateBuiltIn(TENANT_ID, USER_ID, "google-workspace", {
      enabled: true,
      maxAccessLevel: "read",
      workspaceAccessMode: "search_workspace",
    });

    const invalidation = executions.find(({ sql }) => sql.includes("admin_access_level_downgraded") || sql.includes("last_error_code=$3"));
    expect(invalidation?.sql).toContain("credential_envelope=NULL");
    expect(invalidation?.sql).toContain("granted_scopes=ARRAY[]::text[]");
    expect(invalidation?.params).toEqual([TENANT_ID, "connector_google_workspace", "admin_access_level_downgraded"]);
  });

  it("disconnects accounts outside a newly restricted hosted domain", async () => {
    const priorEnvelope = await sealConnectorSecret(
      "client-secret",
      ENCRYPTION_KEY,
      `${TENANT_ID}:provider:google:client-secret`,
    );
    const provider = {
      client_id: "client-id",
      client_secret_envelope: priorEnvelope,
      hosted_domain: null,
      picker_api_key_envelope: null,
      picker_project_number: null,
      status: "configured",
      last_tested_at: null,
    };
    const executions: Array<{ sql: string; params: readonly unknown[] }> = [];
    const executor: SqlExecutor = {
      execute: async (sql, params = []) => { executions.push({ sql, params }); },
      query: async <T>(sql: string) => sql.includes("connector_provider_credentials") ? [provider] as T[] : [],
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });

    await service.configureGoogle(TENANT_ID, USER_ID, {
      clientId: "client-id",
      hostedDomain: "aesg.com",
    });

    const invalidation = executions.find(({ sql }) => sql.includes("google_hosted_domain_changed"));
    expect(invalidation?.sql).toContain("credential_envelope=NULL");
    expect(invalidation?.sql).toContain("split_part");
    expect(invalidation?.params).toEqual([TENANT_ID, "aesg.com"]);
  });

  it("does not request incremental authorization in selected-files mode", async () => {
    const providerEnvelope = await sealConnectorSecret(
      "client-secret",
      ENCRYPTION_KEY,
      `${TENANT_ID}:provider:google:client-secret`,
    );
    const row = googleRow({ workspace_access_mode: "selected_files" });
    const provider = {
      client_id: "client-id",
      client_secret_envelope: providerEnvelope,
      hosted_domain: "aesg.com",
      picker_api_key_envelope: null,
      picker_project_number: null,
      status: "configured",
      last_tested_at: null,
    };
    const executor: SqlExecutor = {
      execute: async () => undefined,
      query: async <T>(sql: string) => {
        if (sql.includes("organization_connectors WHERE id=")) return [row] as T[];
        if (sql.includes("connector_provider_credentials")) return [provider] as T[];
        return [] as T[];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, {
      BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY,
      BERRY_AUTH_BASE_URL: "https://ai.aesg.com",
    });

    const started = await service.startGoogleOAuth(TENANT_ID, USER_ID, row.id as string, "read");
    const authorizationUrl = new URL(started.authorizationUrl);
    expect(authorizationUrl.searchParams.get("include_granted_scopes")).toBeNull();
    expect(authorizationUrl.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/drive.file");
  });

  it("does not store a Google connection when consent omits a required scope", async () => {
    const state = "oauth-state";
    const stateDigest = createHash("sha256").update(state).digest("hex");
    const verifierEnvelope = await sealConnectorSecret(
      JSON.stringify({ type: "google", verifier: "pkce-verifier" }),
      ENCRYPTION_KEY,
      `${TENANT_ID}:oauth-state:${stateDigest}`,
    );
    const providerEnvelope = await sealConnectorSecret(
      "client-secret",
      ENCRYPTION_KEY,
      `${TENANT_ID}:provider:google:client-secret`,
    );
    const executions: string[] = [];
    const executor: SqlExecutor = {
      execute: async (sql) => { executions.push(sql); },
      query: async <T>(sql: string) => {
        if (sql.includes("UPDATE connector_oauth_states SET consumed_at")) return [{
          state_digest: stateDigest,
          connector_id: "connector_google_workspace",
          user_id: USER_ID,
          access_level: "read",
          code_verifier_envelope: verifierEnvelope,
          requested_scopes: ["https://www.googleapis.com/auth/drive.file"],
          redirect_after: "/settings/connectors",
          expires_at: new Date(Date.now() + 60_000),
        }] as T[];
        if (sql.includes("organization_connectors WHERE id=")) {
          return [googleRow({ workspace_access_mode: "selected_files" })] as T[];
        }
        if (sql.includes("connector_provider_credentials")) return [{
          client_id: "client-id.apps.googleusercontent.com",
          client_secret_envelope: providerEnvelope,
          hosted_domain: null,
          picker_api_key_envelope: null,
          picker_project_number: null,
          status: "configured",
          last_tested_at: null,
        }] as T[];
        return [] as T[];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, {
      BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY,
      BERRY_AUTH_BASE_URL: "https://ai.aesg.com",
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
          scope: "openid email profile",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ email: "user@aesg.com", sub: "google-user" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }));

    try {
      await expect(service.completeGoogleOAuth(TENANT_ID, USER_ID, { state, code: "authorization-code" }))
        .rejects.toThrow("did not grant every required permission");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(executions.some((sql) => sql.includes("INSERT INTO connector_connections"))).toBe(false);
    expect(executions.some((sql) => sql.includes("DELETE FROM connector_oauth_states"))).toBe(true);
  });
});

describe("ConnectorsService internal Google session lifetime", () => {
  const TASK_ID = "00000000-0000-7000-8000-000000000301";
  const SESSION_ID = "00000000-0000-7000-8000-000000000302";
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  function harness(activeRun: boolean) {
    const runQueries: Array<readonly unknown[]> = [];
    const executor: SqlExecutor = {
      execute: async () => undefined,
      query: async <T>(sql: string, params: readonly unknown[] = []) => {
        if (sql.includes("ORDER BY kind, name") || sql.includes("SELECT * FROM organization_connectors WHERE id=")) {
          return [googleRow({ id: "builtin_google_workspace" })] as T[];
        }
        if (sql.includes("SELECT * FROM connector_connections")) {
          return [{
            id: "connection_1", connector_id: "builtin_google_workspace", user_id: USER_ID, access_level: "read",
            credential_envelope: null, account_email: "member@example.test", account_subject: "sub",
            granted_scopes: ["https://www.googleapis.com/auth/drive.readonly"], status: "connected", expires_at: null,
          }] as T[];
        }
        if (sql.includes("FROM turn_runs r")) {
          runQueries.push(params);
          return (activeRun ? [{ active: true }] : []) as T[];
        }
        return [] as T[];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { NODE_ENV: "development", BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });
    return { service, runQueries };
  }

  async function mint(service: ConnectorsService, context: { taskId?: string; sessionId?: string }) {
    const [server] = await service.runtime(TENANT_ID, USER_ID, context);
    expect(server?.credential).toBeTruthy();
    return `Bearer ${server!.credential}`;
  }

  it("binds Gmail attachment reads to the signed task and session, ignoring caller-supplied scope", async () => {
    const fileId = "00000000-0000-7000-8000-000000000303";
    const row = googleRow({ connector_key: "gmail", id: "connector_gmail", max_access_level: "full", name: "Gmail" });
    const scopes = ["https://www.googleapis.com/auth/gmail.modify"];
    const envelope = await sealConnectorSecret(
      JSON.stringify({ accessToken: "test", expiresAt: new Date(Date.now() + 3600000).toISOString(), scope: scopes }),
      ENCRYPTION_KEY, `${TENANT_ID}:connector:connector_gmail:user:${USER_ID}:credential`,
    );
    const executor: SqlExecutor = {
      execute: vi.fn(),
      query: async <T>(sql: string) => {
        if (sql.includes("organization_connectors")) return [row] as T[];
        if (sql.includes("connector_connections")) return [{
          id: "test", connector_id: "connector_gmail", user_id: USER_ID, access_level: "full",
          credential_envelope: envelope, account_email: "test@example.com", granted_scopes: scopes, status: "connected",
        }] as T[];
        return [];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { NODE_ENV: "development", BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });
    const readAttachment = vi.fn(async () => ({ name: "test.pdf", mediaType: "application/pdf", bytes: Buffer.from("%PDF-1.7\n%%EOF") }));
    const request = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "gmail_create_draft", arguments: {
        to: ["test@example.com"], body: "Review", subject: "Test", taskId: "spoof", sessionId: "spoof",
        attachments: [{ filename: "test.pdf", fileId }],
      } },
    };
    const post = vi.fn(async () => Response.json({ id: "test-draft" }));
    vi.stubGlobal("fetch", post);
    try {
      const bound = await mint(service, { taskId: TASK_ID, sessionId: SESSION_ID });
      const draft = await service.handleGoogleMcp(bound, "gmail", request, { readAttachment });
      expect(draft.body).toMatchObject({ result: { isError: false, structuredContent: { id: "test-draft" } } });
      expect(readAttachment).toHaveBeenCalledWith({
        tenantId: TENANT_ID, userId: USER_ID, taskId: TASK_ID, sessionId: SESSION_ID,
      }, fileId, 20 * 1024 * 1024);
      const unbound = await mint(service, {});
      const denied = await service.handleGoogleMcp(unbound, "gmail", request, { readAttachment });
      expect(denied.body).toMatchObject({ result: { isError: true } });
      expect(readAttachment).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["past its 20-minute lease during a 35-minute wait", 35 * 60_000],
    ["past its lease after 23 hours of an active run", 23 * 60 * 60_000],
  ])("keeps a task session usable %s while the run is active", async (_label, elapsedMs) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-14T08:00:00.000Z"));
      const { service, runQueries } = harness(true);
      const authorization = await mint(service, { taskId: TASK_ID, sessionId: SESSION_ID });
      vi.setSystemTime(new Date(Date.parse("2026-10-14T08:00:00.000Z") + elapsedMs));

      const result = await service.handleGoogleMcp(authorization, "google-workspace", listTools);

      expect(result.status).toBe(200);
      expect(runQueries).toEqual([[TENANT_ID, TASK_ID, SESSION_ID, USER_ID]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not consult run state while the lease is still valid", async () => {
    const { service, runQueries } = harness(false);
    const authorization = await mint(service, { taskId: TASK_ID, sessionId: SESSION_ID });

    await expect(service.handleGoogleMcp(authorization, "google-workspace", listTools)).resolves.toMatchObject({ status: 200 });
    expect(runQueries).toEqual([]);
  });

  it("offers a task reconnect for the failed Google grant at the current access level", async () => {
    const connectorId = "connector_google_workspace";
    const runId = "00000000-0000-7000-8000-000000000303";
    const row = googleRow({ id: connectorId });
    const scopes = ["https://www.googleapis.com/auth/drive.readonly"];
    const connection = {
      id: "connection_1", connector_id: connectorId, user_id: USER_ID,
      access_level: "full", granted_scopes: scopes, status: "reauth_required",
      credential_envelope: null, updated_at: new Date(),
    };
    let failedGrantId: string | undefined;
    const executor: SqlExecutor = {
      execute: async () => undefined,
      query: async <T>(sql: string, params: readonly unknown[] = []) => {
        if (sql.includes("FROM organization_connectors")) return [row] as T[];
        if (sql.includes("FROM connector_connections") && params[1] === USER_ID) return [connection] as T[];
        if (sql.includes("SELECT t.id FROM tasks") && params[1] === USER_ID && params[2] === TASK_ID) return [{ id: TASK_ID }] as T[];
        if (sql.includes("JOIN turn_steps") && failedGrantId) return [{ connector_id: connectorId, grant_id: failedGrantId, run_id: runId }] as T[];
        return [];
      },
    };
    const database = { withTenant: async <T>(_tenantId: string, callback: (db: SqlExecutor) => Promise<T>) => callback(executor) };
    const service = new ConnectorsService(database as never, { NODE_ENV: "development", BERRY_CONNECTOR_ENCRYPTION_KEY: ENCRYPTION_KEY });
    const authorization = await mint(service, { taskId: TASK_ID, sessionId: SESSION_ID });
    const result = await service.handleGoogleMcp(authorization, "google-workspace", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "drive_search_files", arguments: {} },
    });
    const error = (result.body as { result: { isError: boolean; structuredContent: { grantId: string } } }).result;
    expect(error).toMatchObject({
      isError: true,
      structuredContent: { code: "berry_google_reauth_required", connectorId, grantId: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });

    await expect(service.taskMcpReconnects(TENANT_ID, USER_ID, TASK_ID, false)).resolves.toEqual([]);
    failedGrantId = error.structuredContent.grantId;
    await expect(service.taskMcpReconnects(TENANT_ID, USER_ID, TASK_ID, false)).resolves.toEqual([{
      connectorId, name: "Google Workspace", taskId: TASK_ID, runId, canReconnect: true,
      connectorKey: "google-workspace", accessLevel: "read",
    }]);
    await expect(service.taskMcpReconnects(TENANT_ID, SECOND_USER_ID, TASK_ID, true)).rejects.toMatchObject({ status: 404 });
    connection.updated_at = new Date(connection.updated_at.getTime() + 1_000);
    await expect(service.taskMcpReconnects(TENANT_ID, USER_ID, TASK_ID, false)).resolves.toEqual([]);
  });

  it.each([
    ["the run has ended or access was removed", { taskId: TASK_ID, sessionId: SESSION_ID }, false, 25 * 60_000],
    ["the hard cap has passed", { taskId: TASK_ID, sessionId: SESSION_ID }, true, 25 * 60 * 60_000],
    ["the session has no task scope", {}, true, 25 * 60_000],
  ] as const)("ends an expired session when %s, without asking for a Google reconnect", async (_label, context, activeRun, elapsedMs) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-14T08:00:00.000Z"));
      const { service } = harness(activeRun);
      const authorization = await mint(service, context);
      vi.setSystemTime(new Date(Date.parse("2026-10-14T08:00:00.000Z") + elapsedMs));

      await expect(service.handleGoogleMcp(authorization, "google-workspace", listTools))
        .rejects.toThrow("This is not a Google sign-in problem");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still rejects a token with an invalid signature", async () => {
    const { service } = harness(true);
    const authorization = await mint(service, { taskId: TASK_ID, sessionId: SESSION_ID });

    await expect(service.handleGoogleMcp(`${authorization}x`, "google-workspace", listTools))
      .rejects.toThrow("Connector token signature is invalid");
  });
});
