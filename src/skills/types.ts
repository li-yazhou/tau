export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
}

export interface LoadedSkill extends SkillMetadata {
  readonly body: string;
}

export interface SkillRegistry {
  list(): readonly SkillMetadata[];
  get(name: string): SkillMetadata | undefined;
  load(name: string): LoadedSkill | undefined;
  buildPromptIndex(): string;
}
