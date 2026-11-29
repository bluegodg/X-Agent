import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadPiAgentProfiles, piProfileDescriptors } from '../../src/runtime/profiles.js';
import { runtimeConfig } from '../../src/runtime/config.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
it('resolves each local Pi profile relative to its file and publishes descriptors without private configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-profiles-'));
  roots.push(root);
  const configDir = join(root, 'config');
  await mkdir(configDir);
  const file = join(configDir, 'profiles.json');
  await writeFile(
    file,
    JSON.stringify({
      profiles: {
        home: {
          revision: '3',
          agentDir: './private',
          workspaceDir: '../work',
          skillPaths: ['./skills'],
          extensionPaths: ['./extensions'],
          promptPaths: ['./prompts'],
          settings: { defaultTools: ['read', 'bash'] },
          toolPolicies: [{ pattern: 'mcp_mail_*', effect: 'external', recipientArgument: 'to' }],
        },
        research: { revision: '1', mcp: false },
      },
    }),
  );
  const profiles = await loadPiAgentProfiles({ dataDir: root, file, defaultId: 'home' });
  expect(profiles.home).toMatchObject({
    agentDir: join(configDir, 'private'),
    workspaceDir: join(root, 'work'),
    skillPaths: [join(configDir, 'skills')],
    extensionPaths: [join(configDir, 'extensions')],
    projectTrusted: true,
  });
  expect(profiles.research.agentDir).toBe(join(root, 'pi-agent-research'));
  const descriptors = piProfileDescriptors(profiles);
  expect(descriptors).toEqual([
    { id: 'home', revision: '3' },
    { id: 'research', revision: '1' },
  ]);
  expect(JSON.stringify(descriptors)).not.toMatch(/private|workspace|skillPaths|settings|toolPolicies/);
  await writeFile(file, JSON.stringify({ profiles: { home: { id: 'different' } } }));
  await expect(loadPiAgentProfiles({ dataDir: root, file, defaultId: 'home' })).rejects.toThrow(
    'key and ID differ',
  );
});
it('gives an unconfigured installation a normal independent Pi directory and rejects missing profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-profiles-'));
  roots.push(root);
  expect(await loadPiAgentProfiles({ dataDir: root })).toEqual({
    default: {
      id: 'default',
      revision: '1',
      agentDir: join(root, 'pi-agent'),
      projectTrusted: true,
      managedWork: { jobs: false, subagents: false },
    },
  });
  const file = join(root, 'empty.json');
  await writeFile(file, '{"profiles":{}}');
  await expect(loadPiAgentProfiles({ dataDir: root, file })).rejects.toThrow('not configured');
  await expect(loadPiAgentProfiles({ dataDir: root, defaultId: '../private' })).rejects.toThrow('Invalid');
  const env = runtimeConfig({
    X_AGENT_TOKEN: 'test-owner-token-for-profiles',
    X_AGENT_NEXT_DATA_DIR: root,
    X_AGENT_PI_PROFILE: 'home',
    X_AGENT_PI_PROFILES_FILE: file,
  });
  expect(env).toMatchObject({ piProfileId: 'home', piProfilesFile: file });
});
