import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const markdownSrc = readFileSync(
  join(__dirname, '..', 'sidecars', 'codex-deck', 'public', 'markdown.js'),
  'utf8',
);

function loadMarkdownApi() {
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(markdownSrc, sandbox);
  return sandbox.window.CodexDeck;
}

test('markdown: renders GFM tables with alignment, inline code, and copy button', () => {
  const { renderMarkdown } = loadMarkdownApi();
  const md = [
    '### 两个供应商',
    '| provider id | 名称 | base_url | wire_api |',
    '| --- | --- | --- | ---: |',
    '| `dbcc_gpt` | DBCC GPT | `https://ai1.dbcc.cc.cd/v1` | responses |',
    '| `ekti_gpt` | EKTI GPT | `https://chat.ekti.cc/v1` | responses |',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /<h3>两个供应商<\/h3>/);
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /<th>provider id<\/th>/);
  assert.match(html, /<th style="text-align:right">wire_api<\/th>/);
  assert.match(html, /<code class="md-inline-code">dbcc_gpt<\/code>/);
  assert.match(html, /data-copy-table/);
});

test('markdown: renders file and directory links as rich icon chips and blocks unsafe schemes', () => {
  const { renderMarkdown } = loadMarkdownApi();
  const md = [
    '文件：[codex-providers.md](/home/wjh/.codex/memories/codex-providers.md) 与 [`config.toml`](file:///home/wjh/.codex/config.toml)',
    '目录：[node_modules/@openai/codex](/usr/lib/node_modules/@openai/codex/)',
    '脚本：[.bashrc](/home/wjh/.bashrc) 与 [local-router.mjs](/home/wjh/.codex/local-router.mjs)',
    '危险：[xss](javascript:alert(1)) <script>alert(1)</script>',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /class="md-file-chip"/);
  assert.match(html, /md-file-badge is-md[^>]*>M↓<\/span>/);
  assert.match(html, /md-file-badge is-toml[^>]*>\[T\]<\/span>/);
  assert.match(html, /md-file-badge is-shell[^>]*>\$_<\/span>/);
  assert.match(html, /md-file-badge is-js[^>]*>JS<\/span>/);
  assert.match(html, /md-file-parent"> · node_modules\/@openai<\/span>/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /<script>/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
