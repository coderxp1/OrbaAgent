/**
 * In-process fake of the Orba Voice (Voicebox) HTTP contract as exercised by the provider:
 *   GET  /                      -> 200 (auth check)
 *   GET  /profiles/{id}         -> {id, voice_type, preset_engine, preset_voice_id}
 *   POST /generate              -> {id} (async; completes on first poll unless scripted)
 *   GET  /history/{id}          -> {id, status, duration, error_message}
 *   GET  /audio/{id}            -> audio/x-wav PCM16 mono 24 kHz
 * Every route requires `X-Orba-Voice-Key`, exactly like the real launcher guard.
 */
import { randomUUID } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const VOICE_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const PROFILE_A = "8fc6461f-5f07-44a7-a4de-85348819f97c";
export const PROFILE_B = "6dcd9c78-052c-44e3-9213-bd25096ce2e5";

export function pcmWav(seconds: number, hz: number, sampleRate = 24000): Buffer {
  const frames = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1)
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / sampleRate) * 8000), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

interface Generation {
  id: string;
  profileId: string;
  text: string;
  status: "pending" | "completed" | "failed";
  audio: Buffer;
  pollsLeft: number;
}

export class FakeOrbaVoice {
  readonly server: Server;
  readonly generations = new Map<string, Generation>();
  readonly requests: { method: string; path: string; authorized: boolean }[] = [];
  profiles = new Map<
    string,
    { voice_type: string; preset_engine: string; preset_voice_id: string }
  >([
    [PROFILE_A, { voice_type: "preset", preset_engine: "kokoro", preset_voice_id: "am_michael" }],
    [PROFILE_B, { voice_type: "preset", preset_engine: "kokoro", preset_voice_id: "bf_emma" }],
  ]);
  /** Scripted behaviours for tests. */
  failLineIndex: number | null = null;
  rejectGenerateWith: number | null = null;
  hangGenerate = false;
  pendingPolls = 1;
  corruptAudio = false;
  private generateCount = 0;
  baseUrl = "";

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    const authorized = req.headers["x-orba-voice-key"] === VOICE_KEY;
    this.requests.push({ method: req.method ?? "", path: url.pathname, authorized });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!authorized) return json(401, { detail: "Unauthorized" });
    if (req.method === "GET" && url.pathname === "/") return json(200, { name: "Orba Voice" });
    let m = /^\/profiles\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const profile = this.profiles.get(m[1]);
      return profile
        ? json(200, { id: m[1], name: "x", ...profile })
        : json(404, { detail: "Not found" });
    }
    if (req.method === "POST" && url.pathname === "/generate") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        profile_id: string;
        text: string;
      };
      const index = this.generateCount;
      this.generateCount += 1;
      if (this.rejectGenerateWith !== null) return json(this.rejectGenerateWith, { detail: "bad" });
      if (this.hangGenerate) {
        // Socket closes without a response: the client cannot know whether it was accepted.
        res.destroy();
        return;
      }
      if (!this.profiles.has(body.profile_id)) return json(404, { detail: "Profile not found" });
      const id = randomUUID();
      this.generations.set(id, {
        id,
        profileId: body.profile_id,
        text: body.text,
        status: this.failLineIndex === index ? "failed" : "pending",
        audio: pcmWav(0.4 + index * 0.1, body.profile_id === PROFILE_A ? 110 : 180),
        pollsLeft: this.pendingPolls,
      });
      return json(200, { id, profile_id: body.profile_id, status: "pending" });
    }
    m = /^\/history\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const generation = this.generations.get(m[1]);
      if (!generation) return json(404, { detail: "Not found" });
      if (generation.status === "pending") {
        generation.pollsLeft -= 1;
        if (generation.pollsLeft <= 0) generation.status = "completed";
      }
      return json(200, {
        id: generation.id,
        status: generation.status,
        duration: generation.status === "completed" ? 0.5 : null,
        error_message: generation.status === "failed" ? "synthesis failed" : null,
      });
    }
    m = /^\/audio\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const generation = this.generations.get(m[1]);
      if (!generation || generation.status !== "completed")
        return json(404, { detail: "Not found" });
      const body = this.corruptAudio ? Buffer.from("not a wav file at all") : generation.audio;
      res.writeHead(200, { "content-type": "audio/x-wav", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    json(404, { detail: "Not found" });
  }
}
