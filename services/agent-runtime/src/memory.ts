export interface WorkspaceMemoryEntry {
  id: string;
  workspaceId: string;
  userId: string;
  category: "past_work" | "architecture" | "decision" | "repository" | "user_preference";
  content: string;
  createdAt: string;
}

export class AgentMemoryManager {
  private static instance: AgentMemoryManager;
  private memories: Map<string, WorkspaceMemoryEntry[]> = new Map();

  public static getInstance(): AgentMemoryManager {
    if (!AgentMemoryManager.instance) {
      AgentMemoryManager.instance = new AgentMemoryManager();
    }
    return AgentMemoryManager.instance;
  }

  public addMemory(
    workspaceId: string,
    userId: string,
    category: WorkspaceMemoryEntry["category"],
    content: string,
  ): WorkspaceMemoryEntry {
    const key = JSON.stringify([workspaceId, userId]);
    const list = this.memories.get(key) || [];
    const entry: WorkspaceMemoryEntry = {
      id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      workspaceId,
      userId,
      category,
      content,
      createdAt: new Date().toISOString(),
    };
    list.push(entry);
    this.memories.set(key, list);
    return { ...entry };
  }

  public getMemories(workspaceId: string, userId: string): WorkspaceMemoryEntry[] {
    const key = JSON.stringify([workspaceId, userId]);
    const specific = this.memories.get(key) || [];
    return specific.map((entry) => ({ ...entry }));
  }

  public generateMemoryPrompt(workspaceId: string, userId: string): string {
    const mems = this.getMemories(workspaceId, userId);
    if (mems.length === 0) return "";

    const list = mems.map((m) => `- [${m.category.toUpperCase()}] ${m.content}`).join("\n");

    return `WORKSPACE MEMORY (CURRENT PROCESS) (Past Work & Context):
${list}`;
  }
}
