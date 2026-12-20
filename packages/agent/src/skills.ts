import type { SkillManifest } from "./types.js";

export class SkillCatalog {
  private readonly skills = new Map<string, SkillManifest>();

  install(manifest: SkillManifest): SkillManifest {
    this.skills.set(manifest.id, manifest);
    return manifest;
  }

  importAgentskillsSkill(params: {
    id: string;
    name: string;
    source: string;
    description: string;
    tools: string[];
    version?: string;
  }): SkillManifest {
    return this.install({
      ...params,
      version: params.version ?? "0.0.0",
      standard: "agentskills.io"
    });
  }

  sync(manifests: SkillManifest[]): SkillManifest[] {
    return manifests.map((manifest) => this.install(manifest));
  }

  discover(query = ""): SkillManifest[] {
    const normalized = query.toLowerCase();
    return [...this.skills.values()]
      .filter((skill) => {
        if (!normalized) {
          return true;
        }
        return [skill.id, skill.name, skill.description, skill.source, ...skill.tools].some((part) =>
          part.toLowerCase().includes(normalized)
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
