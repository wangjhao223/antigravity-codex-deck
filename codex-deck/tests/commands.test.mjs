import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  expandPromptTemplate,
  getBuiltinCommands,
  listCustomPrompts,
  listSlashCommands,
  parsePromptFrontmatter,
} from '../sidecars/codex-deck/server/commands.mjs';

describe('commands dynamic discovery', () => {
  it('parses frontmatter description and argument-hint', () => {
    const raw = `---\ndescription: "快速代码审查"\nargument-hint: "<file>"\n---\n\n请审查 $1 的改动。`;
    const parsed = parsePromptFrontmatter(raw);
    assert.equal(parsed.description, '快速代码审查');
    assert.equal(parsed.argumentHint, '<file>');
    assert.equal(parsed.body, '请审查 $1 的改动。');
  });

  it('expands $ARGUMENTS, positional $1/$2, named $KEY, and appends trailing args when no placeholder exists', () => {
    assert.equal(expandPromptTemplate('检查 $ARGUMENTS', 'src/app.js'), '检查 src/app.js');
    assert.equal(expandPromptTemplate('对比 $1 与 $2', '"a b.js" c.js'), '对比 a b.js 与 c.js');
    assert.equal(expandPromptTemplate('目标: $TARGET', 'TARGET=prod'), '目标: prod');
    assert.equal(expandPromptTemplate('总结变更'), '总结变更');
    assert.equal(expandPromptTemplate('总结变更', '仅看 tests 目录'), '总结变更\n\n仅看 tests 目录');
  });

  it('dynamically scans user and project prompts with project precedence and immediate live updates', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'codex-deck-cmd-'));
    try {
      const codexHome = join(tmp, 'codex-home');
      const projectDir = join(tmp, 'repo');
      mkdirSync(join(codexHome, 'prompts'), { recursive: true });
      mkdirSync(join(projectDir, '.codex', 'prompts'), { recursive: true });

      writeFileSync(
        join(codexHome, 'prompts', 'audit.md'),
        '---\ndescription: 全局审计\n---\n全局审计正文',
        'utf8',
      );
      writeFileSync(
        join(codexHome, 'prompts', 'daily.md'),
        '每日检查清单',
        'utf8',
      );
      writeFileSync(
        join(projectDir, '.codex', 'prompts', 'audit.md'),
        '---\ndescription: 项目级审计\n---\n项目级审计正文',
        'utf8',
      );

      const first = listCustomPrompts({ codexHome, cwd: projectDir });
      assert.equal(first.length, 2);
      const audit = first.find((p) => p.shortName === 'audit');
      assert.equal(audit.scope, 'project');
      assert.equal(audit.desc, '项目级审计');
      assert.equal(audit.name, 'prompts:audit');

      // Live update on disk is visible on the very next call without restart
      writeFileSync(
        join(projectDir, '.codex', 'prompts', 'release.md'),
        '---\ndescription: 发布检查\n---\n执行发布检查',
        'utf8',
      );
      const second = listCustomPrompts({ codexHome, cwd: projectDir });
      assert.equal(second.length, 3);
      assert.ok(second.some((p) => p.shortName === 'release'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('filters built-ins by provider mode and aggregates skills + prompts dynamically', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'codex-deck-agg-'));
    try {
      mkdirSync(join(tmp, 'prompts'), { recursive: true });
      writeFileSync(join(tmp, 'prompts', 'hello.md'), 'Say hello to $ARGUMENTS', 'utf8');

      const mockProvider = {
        async getStatus() {
          return { available: true, mode: 'app-server', codexHome: tmp };
        },
        async listSkills() {
          return [
            { name: 'remote-ws:remote-ws', description: 'Remote SSH', path: '/p/SKILL.md', scope: 'user', pluginId: 'remote-ws@local' },
          ];
        },
      };

      const catalog = await listSlashCommands({ provider: mockProvider, cwd: '' });
      assert.ok(catalog.builtin.some((c) => c.name === 'plugins'));
      assert.ok(catalog.builtin.some((c) => c.name === 'compact'));
      assert.ok(catalog.builtin.some((c) => c.name === 'goal'));
      assert.ok(catalog.builtin.some((c) => c.name === 'settings'));
      assert.equal(catalog.skills.length, 1);
      assert.equal(catalog.skills[0].pluginId, 'remote-ws@local');
      assert.equal(catalog.prompts.length, 1);
      assert.equal(catalog.prompts[0].name, 'prompts:hello');

      const fallbackBuiltins = getBuiltinCommands({ appServerSupported: false });
      assert.ok(!fallbackBuiltins.some((c) => c.name === 'compact'));
      assert.ok(!fallbackBuiltins.some((c) => c.name === 'goal'));
      assert.ok(!fallbackBuiltins.some((c) => c.name === 'settings'));
      assert.ok(fallbackBuiltins.some((c) => c.name === 'new'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
