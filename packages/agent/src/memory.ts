import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { MemoryKind, MemoryRecord } from "./types.js";

export class InMemoryMemoryStore {
  protected readonly records = new Map<string, MemoryRecord>();

  async write(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
    const now = new Date().toISOString();
    const record: MemoryRecord = {
      ...input,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now
    };
    this.records.set(record.id, record);
    return record;
  }

  async search(query: string, kinds?: MemoryKind[]): Promise<MemoryRecord[]> {
    const normalized = query.toLowerCase();
    const allowedKinds = kinds ? new Set(kinds) : undefined;
    return [...this.records.values()].filter((record) => {
      if (allowedKinds && !allowedKinds.has(record.kind)) {
        return false;
      }
      return [record.title, record.body, ...record.tags].some((part) => part.toLowerCase().includes(normalized));
    });
  }

  async list(): Promise<MemoryRecord[]> {
    return [...this.records.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  protected put(record: MemoryRecord): void {
    this.records.set(record.id, record);
  }
}

export class JsonFileMemoryStore extends InMemoryMemoryStore {
  private loaded = false;

  constructor(private readonly filePath: string) {
    super();
  }

  override async write(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
    await this.load();
    const record = await super.write(input);
    await this.persist();
    return record;
  }

  override async search(query: string, kinds?: MemoryKind[]): Promise<MemoryRecord[]> {
    await this.load();
    return super.search(query, kinds);
  }

  override async list(): Promise<MemoryRecord[]> {
    await this.load();
    return super.list();
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    const raw = await readFile(this.filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return "[]";
      }
      throw error;
    });
    const records = JSON.parse(raw) as MemoryRecord[];
    for (const record of records) {
      this.put(record);
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(await super.list(), null, 2), "utf8");
    await rename(tmpPath, this.filePath);
  }
}
