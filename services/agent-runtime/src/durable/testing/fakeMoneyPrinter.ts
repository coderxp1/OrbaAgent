/** Test-only fake of the INSTALLED MoneyPrinterTurbo v1.3.9 API surface used by the adapter.
 * Shared by the adapter, workflow and web route tests. Records every request. */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const KEY = "test-only-key";
export const JOB = "13481cab-f52c-404d-994e-428b442cc76e";
export const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.alloc(64, 7),
]);

/** Fake of the INSTALLED v1.3.9 surface used by the adapter. Records every request. */
export class FakeInstallation {
  server!: Server;
  baseUrl = "";
  requests: { method: string; url: string; headers: Record<string, string>; body: Buffer }[] = [];
  createMode: "accept" | "reject429" | "reject400" | "http500" | "garbage" = "accept";
  state = 1;
  videoBody: Buffer = MP4;
  videoLength: number | null = null;
  tasks: { task_id: string; params: { video_subject: string; video_script: string } }[] = [];
  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  private json(res: ServerResponse, status: number, data: unknown) {
    const body = JSON.stringify({ status, message: "ok", data });
    res.writeHead(status, { "content-type": "application/json" }).end(body);
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = req.url ?? "";
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    this.requests.push({ method: req.method ?? "", url, headers, body });
    if (headers["x-api-key"] !== KEY) return this.json(res, 401, null);
    if (req.method === "POST" && url === "/api/v1/video_materials") {
      if (!headers["content-type"]?.startsWith("multipart/form-data"))
        return this.json(res, 400, null);
      return this.json(res, 200, { file: `${"a".repeat(32)}.mp4` });
    }
    if (req.method === "POST" && url === "/api/v1/musics") {
      if (!headers["content-type"]?.startsWith("multipart/form-data"))
        return this.json(res, 400, null);
      return this.json(res, 200, { file: `${"b".repeat(32)}.wav` });
    }
    if (req.method === "POST" && url === "/api/v1/videos") {
      if (this.createMode === "reject429") return this.json(res, 429, null);
      if (this.createMode === "reject400") return this.json(res, 400, null);
      if (this.createMode === "http500") return this.json(res, 500, null);
      if (this.createMode === "garbage")
        return void res.writeHead(200, { "content-type": "text/plain" }).end("not json");
      const params = JSON.parse(body.toString("utf8"));
      this.tasks.unshift({ task_id: JOB, params });
      return this.json(res, 200, { task_id: JOB, request_id: headers["x-task-id"], params });
    }
    if (req.method === "GET" && url.startsWith("/api/v1/tasks?")) {
      return this.json(res, 200, {
        tasks: this.tasks.map((t) => ({ task_id: t.task_id, state: this.state })),
        total: this.tasks.length,
        page: 1,
        page_size: 50,
      });
    }
    const task = /^\/api\/v1\/tasks\/([a-f0-9-]{36})$/.exec(url);
    if (req.method === "GET" && task) {
      if (!this.tasks.some((t) => t.task_id === task[1])) return this.json(res, 404, null);
      return this.json(res, 200, {
        task_id: task[1],
        state: this.state,
        progress: 100,
        videos: this.state === 1 ? [`/tasks/${task[1]}/final-1.mp4`] : [],
      });
    }
    const download = /^\/api\/v1\/download\/([a-f0-9-]{36})\/([A-Za-z0-9_.-]+)$/.exec(url);
    if (req.method === "GET" && download) {
      const found = this.tasks.find((t) => t.task_id === download[1]);
      if (!found) return this.json(res, 404, null);
      if (download[2] === "script.json")
        return void res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ script: found.params.video_script, params: found.params }));
      if (download[2] === "final-1.mp4") {
        const headers: Record<string, string> = { "content-type": "video/mp4" };
        if (this.videoLength !== null) headers["content-length"] = String(this.videoLength);
        res.writeHead(200, headers);
        return void res.end(this.videoBody);
      }
      return this.json(res, 404, null);
    }
    this.json(res, 404, null);
  }
}
