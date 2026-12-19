import cors from "@fastify/cors";
import { ChatCompletionRequestSchema } from "@orbaagent/shared";
import { verifyAdminAuthorization } from "@orbaagent/shared/admin-auth";
import Fastify from "fastify";
import { ModelGateway } from "./gateway.js";
import { listAvailableModels } from "./registry.js";

export function createModelGatewayServer(gateway = new ModelGateway()) {
  const server = Fastify({ logger: false });

  // Configure strict CORS origin controls
  const allowedOrigins = (
    process.env.ALLOWED_ORIGINS ||
    "http://localhost:3000,https://orbaagent.dev,https://www.orbaagent.dev"
  )
    .split(",")
    .map((o) => o.trim());

  server.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) {
        cb(null, true);
      } else {
        cb(new Error("CORS origin not allowed"), false);
      }
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  });

  // Authentication middleware for administrative and gateway endpoints
  const verifyAuth = (authHeader?: string): boolean => verifyAdminAuthorization(authHeader);

  const providers = ["ionos", "ollama", "openrouter"] as const;
  const configured = (provider: typeof providers[number]) =>
    (provider !== "openrouter" || process.env.ORBA_OPENROUTER_ENABLED === "true") &&
    gateway.router.isProviderConfigured(provider);

  server.get("/health", async () => {
    const models = listAvailableModels();
    const diagnostics = Object.fromEntries(providers.map(provider => {
      const health = gateway.router.getProviderHealth(provider);
      const enabled = configured(provider);
      const eligibleModels = enabled && health.isAuthenticated && health.isHealthy
        ? models.filter(model => model.provider === provider && gateway.router.getModelFailures(model.id) < 3).length : 0;
      return [provider, {configured:enabled, authenticated:enabled && health.isAuthenticated,
        isHealthy:enabled && health.isHealthy, eligibleModels}];
    }));
    return {status:Object.values(diagnostics).some(value => value.eligibleModels > 0) ? "ok" : "degraded",
      service:"model-gateway",timestamp:new Date().toISOString(),providers:diagnostics};
  });

  server.get("/health/models", async () => {
    const healthTracker = gateway.router.getHealthTracker();
    const records = healthTracker.getAllRecords();

    const modelDiagnostics = records.filter(rec => rec.provider !== "langdock").map((rec) => {
      const provider = rec.provider as typeof providers[number];
      const health = gateway.router.getProviderHealth(provider);
      const isProviderAuth = configured(provider) && health.isAuthenticated;
      const isProviderHealthy = health.isHealthy;

      const eligible = isProviderAuth && isProviderHealthy && rec.status === "AVAILABLE";
      const cooldownRemainingMs =
        rec.cooldownUntil && rec.cooldownUntil > Date.now() ? rec.cooldownUntil - Date.now() : 0;

      return {
        modelId: rec.modelId,
        displayName: rec.displayName,
        provider: rec.provider,
        status: rec.status,
        eligible,
        authenticated: isProviderAuth,
        failureCount: rec.failureCount,
        cooldownRemainingMs,
        lastFailureTime: rec.lastFailureTime
          ? new Date(rec.lastFailureTime).toISOString()
          : undefined,
        lastSuccessTime: rec.lastSuccessTime
          ? new Date(rec.lastSuccessTime).toISOString()
          : undefined,
        lastErrorType: rec.lastErrorType,
        latencyMs: rec.latency,
      };
    });

    return {
      timestamp: new Date().toISOString(),
      totalModels: modelDiagnostics.length,
      eligibleModelsCount: modelDiagnostics.filter((m) => m.eligible).length,
      models: modelDiagnostics,
    };
  });

  server.get("/v1/models", async (request, reply) => {
    if (!verifyAuth(request.headers.authorization)) {
      return reply.status(401).send({ error: "Unauthorized access to internal model registry" });
    }
    return { models: listAvailableModels() };
  });

  server.get("/v1/audit/logs", async (request, reply) => {
    if (!verifyAuth(request.headers.authorization)) {
      return reply.status(401).send({ error: "Unauthorized access to audit logs" });
    }
    return { logs: gateway.auditLogs };
  });

  server.post("/v1/chat/completions", async (request, reply) => {
    if (!verifyAuth(request.headers.authorization)) {
      return reply.status(401).send({ error: "Unauthorized access to model gateway" });
    }

    const parseResult = ChatCompletionRequestSchema.safeParse(request.body);

    if (!parseResult.success) {
      return reply.status(400).send({
        error: "Invalid ChatCompletionRequest",
        details: parseResult.error.format(),
      });
    }

    const chatReq = parseResult.data;

    if (chatReq.stream) {
      reply.raw.setHeader("Content-Type", "text/event-stream");
      reply.raw.setHeader("Cache-Control", "no-cache");
      reply.raw.setHeader("Connection", "keep-alive");

      for await (const event of gateway.streamChat(chatReq)) {
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      }

      reply.raw.write("data: [DONE]\n\n");
      return reply.raw.end();
    }

    const response = await gateway.chat(chatReq);
    return reply.status(200).send(response);
  });

  return server;
}
