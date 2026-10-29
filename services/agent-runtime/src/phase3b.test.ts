import { exec } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execAsync = promisify(exec);
import {
  BackgroundJobTool,
  CITool,
  ConnectorProvider,
  ContainerTool,
  DatabaseTool,
  DeploymentTool,
  GitHubConnector,
  GitHubServiceTool,
  GoogleWorkspaceServiceTool,
  JobManager,
  Microsoft365ServiceTool,
  NativeProvider,
  NotionServiceTool,
  PermissionEngine,
  SecretManager,
  SlackServiceTool,
  ToolRegistry,
  ToolRouter,
} from "./index.js";

describe("Phase 3B: Autonomous Infrastructure, Databases, CI/CD, Connectors & Jobs", () => {
  let tempWorkspace: string;
  let registry: ToolRegistry;
  let router: ToolRouter;
  let permissionEngine: PermissionEngine;
  let secretManager: SecretManager;

  beforeAll(async () => {
    tempWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "orbaagent-phase3b-test-"));
    await execAsync("git init", { cwd: tempWorkspace });
    await execAsync('git config user.email "test@orbaagent.dev"', { cwd: tempWorkspace });
    await execAsync('git config user.name "OrbaAgent Test"', { cwd: tempWorkspace });
    secretManager = SecretManager.getInstance();
    permissionEngine = PermissionEngine.getInstance();
    permissionEngine.clearAuditLog();
    registry = new ToolRegistry();
    router = new ToolRouter({ registry, permissionEngine, secretManager });
  });

  afterAll(async () => {
    JobManager.getInstance().clearAll();
    await fs.rm(tempWorkspace, { recursive: true, force: true }).catch(() => {});
  });

  describe("1. Docker & Container Workload Sandboxing", () => {
    it("strictly blocks volume mounts attempting to escape workspace boundary", async () => {
      const containerTool = new ContainerTool();

      // 1. Relative traversal outside workspace
      expect(() => {
        containerTool.validateVolumeMounts(["../../etc/shadow:/etc/shadow"], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      expect(() => {
        containerTool.validateVolumeMounts(["../outside:/app/outside"], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      // 2. Sibling-prefix paths (same string prefix as workspace, but outside directory boundary)
      const siblingEvilPath = `${tempWorkspace}-evil`;
      expect(() => {
        containerTool.validateVolumeMounts([`${siblingEvilPath}:/app/evil`], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      const siblingRelativeEvil = `../${path.basename(tempWorkspace)}-evil:/app/evil`;
      expect(() => {
        containerTool.validateVolumeMounts([siblingRelativeEvil], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      // 3. Absolute filesystem paths outside workspace
      expect(() => {
        containerTool.validateVolumeMounts(["/etc/passwd:/host_passwd"], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      expect(() => {
        containerTool.validateVolumeMounts(
          ["/var/run/docker.sock:/var/run/docker.sock"],
          tempWorkspace,
        );
      }).toThrow(/resolves outside workspace boundary/);

      // 4. Windows drive-prefixed paths
      expect(() => {
        containerTool.validateVolumeMounts(["C:\\Windows:/host_root"], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      expect(() => {
        containerTool.validateVolumeMounts(["D:\\Data:/data"], tempWorkspace);
      }).toThrow(/resolves outside workspace boundary/);

      // 5. Valid internal mounts & current directory
      expect(() => {
        containerTool.validateVolumeMounts(
          ["./src:/app/src", "subdir/data:/data", ".:/app/root"],
          tempWorkspace,
        );
      }).not.toThrow();

      // 6. Named Docker volumes
      expect(() => {
        containerTool.validateVolumeMounts(
          ["data:/app/data", "db_data:/var/lib/postgresql/data", "my-named-vol.1:/vol"],
          tempWorkspace,
        );
      }).not.toThrow();
    });

    it("strictly blocks dangerous container privilege and host namespace flags", async () => {
      const containerTool = new ContainerTool();

      expect(() => {
        containerTool.validateSecurityFlags("--privileged");
      }).toThrow(/blocked by sandbox policy/);

      expect(() => {
        containerTool.validateSecurityFlags("--pid=host --ipc=host");
      }).toThrow(/blocked by sandbox policy/);

      expect(() => {
        containerTool.validateSecurityFlags("--net=host");
      }).toThrow(/blocked by sandbox policy/);

      expect(() => {
        containerTool.validateSecurityFlags("-v /:/host");
      }).toThrow(/blocked by sandbox policy/);
    });

    it("evaluates container operations through PermissionEngine with boundary denial", async () => {
      const result = await router.routeAndExecute(
        "call_cont_deny_1",
        "container_action",
        {
          action: "run",
          imageName: "alpine:latest",
          volumes: ["../../sensitive:/data"],
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-docker",
          tenantId: "t-docker",
          userId: "u-docker",
        },
      );

      expect(result.result.success).toBe(false);
      expect(result.result.error).toContain("resolves outside workspace boundary");
      expect(result.auditEvent?.approved).toBe(false);
    });

    it("blocks privileged flags at the PermissionEngine layer before execution", async () => {
      const result = await router.routeAndExecute(
        "call_cont_deny_2",
        "container_action",
        {
          action: "run",
          imageName: "alpine:latest",
          extraArgs: "--privileged",
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-docker",
          tenantId: "t-docker",
          userId: "u-docker",
        },
      );

      expect(result.result.success).toBe(false);
      expect(result.result.error).toContain("blocked by sandbox security policy");
      expect(result.auditEvent?.approved).toBe(false);
    });

    it("handles container CLI execution safely and reports daemon status gracefully", async () => {
      const result = await router.routeAndExecute(
        "call_cont_list",
        "container_action",
        { action: "list" },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-docker",
          tenantId: "t-docker",
          userId: "u-docker",
        },
      );

      // Either docker is running on test machine or graceful fallback error returned
      if (result.result.success) {
        expect(typeof result.result.output).toBe("string");
      } else {
        expect(result.result.error).toMatch(/Docker|daemon|command failed|not recognized/i);
      }
    });
  });

  describe("2. Database Operations (Native Node 24 SQLite)", () => {
    const dbFile = "test_inventory.db";

    it("connects to a SQLite database within workspace", async () => {
      const result = await router.routeAndExecute(
        "call_db_connect",
        "database_action",
        {
          action: "connect",
          engine: "sqlite",
          databasePath: dbFile,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(result.result.success).toBe(true);
      expect(result.result.output).toContain("Successfully connected to SQLite");
    });

    it("creates table and inserts rows using structured query execution", async () => {
      const createTableSql = `
        CREATE TABLE products (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          price REAL NOT NULL,
          sku TEXT UNIQUE,
          stock INTEGER DEFAULT 0
        );
      `;

      const createRes = await router.routeAndExecute(
        "call_db_create",
        "database_action",
        {
          action: "query",
          engine: "sqlite",
          databasePath: dbFile,
          query: createTableSql,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(createRes.result.success).toBe(true);

      // Insert multiple records
      const insertSql = `
        INSERT INTO products (name, price, sku, stock) VALUES
        ('Widget A', 19.99, 'SKU-001', 100),
        ('Widget B', 49.50, 'SKU-002', 25),
        ('Enterprise Module', 999.00, 'SKU-003', 5);
      `;

      const insertRes = await router.routeAndExecute(
        "call_db_insert",
        "database_action",
        {
          action: "query",
          engine: "sqlite",
          databasePath: dbFile,
          query: insertSql,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(insertRes.result.success).toBe(true);

      // Select records back
      const selectRes = await router.routeAndExecute(
        "call_db_select",
        "database_action",
        {
          action: "query",
          engine: "sqlite",
          databasePath: dbFile,
          query: "SELECT id, name, price, sku, stock FROM products ORDER BY id ASC;",
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(selectRes.result.success).toBe(true);
      const rows = JSON.parse(selectRes.result.output);
      expect(rows).toHaveLength(3);
      expect(rows[0].name).toBe("Widget A");
      expect(rows[1].sku).toBe("SKU-002");
      expect(rows[2].price).toBe(999);
    });

    it("introspects schema and table metadata", async () => {
      const result = await router.routeAndExecute(
        "call_db_schema",
        "database_action",
        {
          action: "schema",
          engine: "sqlite",
          databasePath: dbFile,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(result.result.success).toBe(true);
      const schemaData = JSON.parse(result.result.output);
      expect(schemaData.tables).toContain("products");
      expect(schemaData.schema.products.some((c: any) => c.name === "sku")).toBe(true);
    });

    it("explains query execution plan", async () => {
      const result = await router.routeAndExecute(
        "call_db_explain",
        "database_action",
        {
          action: "explain",
          engine: "sqlite",
          databasePath: dbFile,
          query: "SELECT * FROM products WHERE sku = 'SKU-001';",
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(result.result.success).toBe(true);
      expect(result.result.output).toMatch(/SCAN|SEARCH|INDEX/);
    });

    it("refuses migration without server-verified approval", async () => {
      const migrationFile = "migrations/001_add_orders.sql";
      const migrationDirPath = path.join(tempWorkspace, "migrations");
      await fs.mkdir(migrationDirPath, { recursive: true });

      const migrationSql = `
        CREATE TABLE orders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          product_id INTEGER,
          quantity INTEGER,
          total REAL,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO orders (product_id, quantity, total) VALUES (1, 2, 39.98);
      `;
      await fs.writeFile(path.join(tempWorkspace, migrationFile), migrationSql, "utf-8");

      const result = await router.routeAndExecute(
        "call_db_migrate",
        "database_action",
        {
          action: "migrate",
          engine: "sqlite",
          databasePath: dbFile,
          migrationPath: migrationFile,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(result.result.success).toBe(false);
      expect(result.result.error).toContain("APPROVAL_UNAVAILABLE");
    });

    it("creates a full database SQL backup file", async () => {
      // Explicit fixture setup: this test does not depend on a migration being authorized.
      const setup = await router.routeAndExecute(
        "backup-fixture",
        "database_action",
        {
          action: "query",
          engine: "sqlite",
          databasePath: dbFile,
          query:
            "CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, total REAL); INSERT INTO orders VALUES (1, 39.98);",
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );
      expect(setup.result.success).toBe(true);
      const backupFile = "backups/inventory_backup.sql";
      await fs.mkdir(path.join(tempWorkspace, "backups"), { recursive: true });

      const result = await router.routeAndExecute(
        "call_db_backup",
        "database_action",
        {
          action: "backup",
          engine: "sqlite",
          databasePath: dbFile,
          backupPath: backupFile,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(result.result.success).toBe(true);
      expect(result.result.output).toContain("Backup created at");

      // Verify backup file exists and has content
      const content = await fs.readFile(path.join(tempWorkspace, backupFile), "utf-8");
      expect(content).toContain('INSERT INTO "products"');
      expect(content).toContain("Widget A");
      expect(content).toContain('INSERT INTO "orders"');
    });

    it("blocks destructive queries unless explicitly pre-approved", async () => {
      // Unapproved DROP TABLE
      const dropRes = await router.routeAndExecute(
        "call_db_drop_unapproved",
        "database_action",
        {
          action: "query",
          engine: "sqlite",
          databasePath: dbFile,
          query: "DROP TABLE products;",
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
          isPreApproved: false,
        },
      );

      expect(dropRes.result.success).toBe(false);
      expect(dropRes.result.error).toContain(
        "Destructive database query requires explicit pre-approval",
      );

      // Pre-approved DROP TABLE
      const approvedDrop = await router.routeAndExecute(
        "call_db_drop_approved",
        "database_action",
        {
          action: "query",
          engine: "sqlite",
          databasePath: dbFile,
          query: "DROP TABLE orders;",
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
          isPreApproved: true,
        },
      );

      expect(approvedDrop.result.success).toBe(false);
    });

    it("redacts credentials from database connection strings", async () => {
      const sensitivePassword = "super_secret_db_pass_9988!";
      const connectionString = `postgres://app_user:${sensitivePassword}@db.internal.corp:5432/production`;

      const result = await router.routeAndExecute(
        "call_db_conn_str",
        "database_action",
        {
          action: "connect",
          engine: "postgres",
          connectionString,
        },
        {
          workspaceDir: tempWorkspace,
          agentRunId: "run_phase3b-t-db",
          tenantId: "t-db",
          userId: "u-db",
        },
      );

      expect(result.result.success).toBe(false);
      expect(result.result.output).not.toContain(sensitivePassword);
      expect(result.result.error).toContain("NOT_IMPLEMENTED");
    });
  });

  describe("3-6. External operations fail honestly until implemented and authorized", () => {
    const cases = [
      ...["status", "logs", "rerun", "cancel", "artifacts"].map(
        (action) => ["ci_action", { action, repo: "owner/repo", runId: 1 }] as const,
      ),
      ...["create", "status", "logs", "rollback", "domains", "environment"].map(
        (action) => ["deployment_action", { action, provider: "vercel" }] as const,
      ),
      ...[
        "create_pull_request",
        "list_issues",
        "add_comment",
        "create_branch",
        "get_file_contents",
        "create_or_update_file",
      ].map((action) => ["github_service", { action, repo: "owner/repo" }] as const),
      ["slack_service", { action: "post_message" }],
      ["slack_service", { action: "list_channels" }],
      ["notion_service", { action: "search" }],
      ["notion_service", { action: "create_page" }],
      ["google_workspace_service", { action: "search_drive" }],
      ["microsoft_365_service", { action: "send_teams_message" }],
      ...["start", "status", "list", "pause", "resume", "cancel", "schedule"].map(
        (action) => ["job_manager", { action, name: "fixture", jobId: "not-executed" }] as const,
      ),
    ] as Array<readonly [string, Record<string, unknown>]>;
    it.each(cases)("%s %j does not invent success", async (name, args) => {
      expect(registry.getTool(name)).toBeDefined();
      const result = await router.routeAndExecute(
        `unavailable-${name}-${args.action}`,
        name,
        args,
        {
          workspaceDir: tempWorkspace,
          tenantId: "t-unavailable",
          userId: "u",
          agentRunId: "run-unavailable",
          isPreApproved: true,
        },
      );
      expect(result.result.success).toBe(false);
      expect(result.result.output).toBe("");
      expect(result.result.error).toBeTruthy();
      expect(result.auditEvent?.success).not.toBe(true);
    });
  });

  describe("7. Workflow refuses claims of unexecuted external work", () => {
    it("blocks PR creation and completion without server approval and proof", async () => {
      const context = {
        workspaceDir: tempWorkspace,
        tenantId: "t-wf",
        userId: "u-wf",
        agentRunId: "run-wf",
        isPreApproved: true,
      };
      const pr = await router.routeAndExecute(
        "wf-pr",
        "github_service",
        { action: "create_pull_request", repo: "owner/repo" },
        context,
      );
      expect(pr.result.success).toBe(false);
      expect(pr.result.error).toContain("APPROVAL_UNAVAILABLE");
      const done = await router.routeAndExecute(
        "wf-complete",
        "task_complete",
        { summary: "Unexecuted PR", verified: true, verificationEvidence: "wf-pr" },
        context,
      );
      expect(done.result.success).toBe(false);
      expect(done.result.output).not.toContain("Verified Success");
    });
  });
});
