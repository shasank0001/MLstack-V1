import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUNDLED_PROFILE_NAMES = ['researcher', 'perf-optimizer', 'data-curator'] as const;
export type ProfileName = typeof BUNDLED_PROFILE_NAMES[number];

export interface ProfileBundle {
  name: ProfileName;
  directory: string;
  profile_yaml_path: string;
  skill_md_path: string;
  agents_shim_path: string;
  profile_yaml: string;
  skill_md: string;
  agents_shim: string;
}

/** @deprecated Alias retained for v0.8 compatibility; prefer ProfileBundle. */
export type ResearcherProfileBundle = ProfileBundle;

export function profileDirectory(name: ProfileName): string {
  return fileURLToPath(new URL(`../../profiles/${name}`, import.meta.url));
}

export function researcherProfileDirectory(): string {
  return profileDirectory('researcher');
}

export function listProfiles(): { name: ProfileName; directory: string }[] {
  return BUNDLED_PROFILE_NAMES.map(name => ({ name, directory: profileDirectory(name) }));
}

export function loadProfile(name: string = 'researcher'): ProfileBundle {
  if (!(BUNDLED_PROFILE_NAMES as readonly string[]).includes(name)) {
    throw new Error(`Unknown profile "${name}". Available profiles: ${BUNDLED_PROFILE_NAMES.join(', ')}`);
  }
  const typedName = name as ProfileName;
  const dir = profileDirectory(typedName);
  const profilePath = join(dir, 'profile.yaml');
  const skillPath = join(dir, 'SKILL.md');
  const agentsPath = join(dir, 'AGENTS.md');
  for (const p of [profilePath, skillPath, agentsPath]) {
    if (!existsSync(p)) throw new Error(`Missing bundled ${typedName} profile file: ${p}`);
  }
  return {
    name: typedName,
    directory: dir,
    profile_yaml_path: profilePath,
    skill_md_path: skillPath,
    agents_shim_path: agentsPath,
    profile_yaml: readFileSync(profilePath, 'utf8'),
    skill_md: readFileSync(skillPath, 'utf8'),
    agents_shim: readFileSync(agentsPath, 'utf8'),
  };
}

export function loadResearcherProfile(): ProfileBundle {
  return loadProfile('researcher');
}
