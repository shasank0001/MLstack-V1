import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ResearcherProfileBundle {
  name: string;
  directory: string;
  profile_yaml_path: string;
  skill_md_path: string;
  agents_shim_path: string;
  profile_yaml: string;
  skill_md: string;
  agents_shim: string;
}

export function researcherProfileDirectory(): string {
  return fileURLToPath(new URL('../../profiles/researcher', import.meta.url));
}

export function loadResearcherProfile(): ResearcherProfileBundle {
  const dir = researcherProfileDirectory();
  const profilePath = join(dir, 'profile.yaml');
  const skillPath = join(dir, 'SKILL.md');
  const agentsPath = join(dir, 'AGENTS.md');
  for (const p of [profilePath, skillPath, agentsPath]) {
    if (!existsSync(p)) throw new Error(`Missing bundled researcher profile file: ${p}`);
  }
  return {
    name: 'researcher',
    directory: dir,
    profile_yaml_path: profilePath,
    skill_md_path: skillPath,
    agents_shim_path: agentsPath,
    profile_yaml: readFileSync(profilePath, 'utf8'),
    skill_md: readFileSync(skillPath, 'utf8'),
    agents_shim: readFileSync(agentsPath, 'utf8'),
  };
}
