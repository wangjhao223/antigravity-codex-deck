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

function decodeHtmlEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractCodeText(html) {
  const match = html.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/);
  assert.ok(match, 'expected <pre><code>...</code></pre> block');
  return decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ''));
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

test('markdown: syntax highlighter covers JS, Python, JSON, Bash, HTML, CSS, SQL, and preserves exact text', () => {
  const { highlightCode } = loadMarkdownApi();

  const js = 'const x = new Map(); // <script>alert(1)</script>\nconst s = "hi";\nfoo(42, true);';
  const jsHtml = highlightCode(js, 'javascript');
  assert.match(jsHtml, /<span class="hl-kw">const<\/span>/);
  assert.match(jsHtml, /<span class="hl-ty">Map<\/span>/);
  assert.match(jsHtml, /<span class="hl-cm">\/\/ &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/span>/);
  assert.match(jsHtml, /<span class="hl-str">&quot;hi&quot;<\/span>/);
  assert.match(jsHtml, /<span class="hl-fn">foo<\/span>/);
  assert.match(jsHtml, /<span class="hl-num">42<\/span>/);
  assert.match(jsHtml, /<span class="hl-num">true<\/span>/);
  assert.doesNotMatch(jsHtml, /<script>/i);
  assert.equal(decodeHtmlEntities(jsHtml.replace(/<[^>]+>/g, '')), js);

  const py = '@decorator\ndef greet(name: str) -> None:\n    # comment\n    return "ok"';
  const pyHtml = highlightCode(py, 'python');
  assert.match(pyHtml, /<span class="hl-var">@decorator<\/span>/);
  assert.match(pyHtml, /<span class="hl-kw">def<\/span>/);
  assert.match(pyHtml, /<span class="hl-fn">greet<\/span>/);
  assert.match(pyHtml, /<span class="hl-ty">str<\/span>/);
  assert.match(pyHtml, /<span class="hl-num">None<\/span>/);
  assert.match(pyHtml, /<span class="hl-cm"># comment<\/span>/);
  assert.match(pyHtml, /<span class="hl-str">&quot;ok&quot;<\/span>/);
  assert.equal(decodeHtmlEntities(pyHtml.replace(/<[^>]+>/g, '')), py);

  const json = '{"name": "codex", "count": 3, "ok": true}';
  const jsonHtml = highlightCode(json, 'json');
  assert.match(jsonHtml, /<span class="hl-key">&quot;name&quot;<\/span>/);
  assert.match(jsonHtml, /<span class="hl-str">&quot;codex&quot;<\/span>/);
  assert.match(jsonHtml, /<span class="hl-num">3<\/span>/);
  assert.match(jsonHtml, /<span class="hl-num">true<\/span>/);
  assert.equal(decodeHtmlEntities(jsonHtml.replace(/<[^>]+>/g, '')), json);

  const sh = 'export TOKEN="$API_KEY"\nnpm test --watch # run';
  const shHtml = highlightCode(sh, 'bash');
  assert.match(shHtml, /<span class="hl-kw">export<\/span>/);
  assert.match(shHtml, /<span class="hl-str">&quot;\$API_KEY&quot;<\/span>/);
  assert.match(shHtml, /<span class="hl-kw">npm<\/span>/);
  assert.match(shHtml, /<span class="hl-var">--watch<\/span>/);
  assert.match(shHtml, /<span class="hl-cm"># run<\/span>/);
  assert.equal(decodeHtmlEntities(shHtml.replace(/<[^>]+>/g, '')), sh);

  const htmlSample = '<div class="box" data-x="1">hi</div>';
  const htmlHl = highlightCode(htmlSample, 'html');
  assert.match(htmlHl, /<span class="hl-tag">div<\/span>/);
  assert.match(htmlHl, /<span class="hl-attr">class<\/span>/);
  assert.match(htmlHl, /<span class="hl-str">&quot;box&quot;<\/span>/);
  assert.equal(decodeHtmlEntities(htmlHl.replace(/<[^>]+>/g, '')), htmlSample);

  const cssSample = '/* theme */\n.card {\n  color: #3366ff;\n  padding: 12px;\n  --gap: var(--base);\n}';
  const cssHl = highlightCode(cssSample, 'css');
  assert.match(cssHl, /<span class="hl-cm">\/\* theme \*\/<\/span>/);
  assert.match(cssHl, /<span class="hl-key">color<\/span>/);
  assert.match(cssHl, /<span class="hl-num">#3366ff<\/span>/);
  assert.match(cssHl, /<span class="hl-num">12px<\/span>/);
  assert.match(cssHl, /<span class="hl-var">--gap<\/span>/);
  assert.match(cssHl, /<span class="hl-fn">var<\/span>/);
  assert.equal(decodeHtmlEntities(cssHl.replace(/<[^>]+>/g, '')), cssSample);

  const sqlSample = "SELECT id, name FROM users WHERE active = TRUE AND role = 'admin'; -- note";
  const sqlHl = highlightCode(sqlSample, 'sql');
  assert.match(sqlHl, /<span class="hl-kw">SELECT<\/span>/);
  assert.match(sqlHl, /<span class="hl-num">TRUE<\/span>/);
  assert.match(sqlHl, /<span class="hl-str">&#39;admin&#39;<\/span>/);
  assert.match(sqlHl, /<span class="hl-cm">-- note<\/span>/);
  assert.equal(decodeHtmlEntities(sqlHl.replace(/<[^>]+>/g, '')), sqlSample);

  const yamlSample = 'name: "codex"\nenabled: true\nretries: 3 # max';
  const yamlHl = highlightCode(yamlSample, 'yaml');
  assert.match(yamlHl, /<span class="hl-key">name<\/span>/);
  assert.match(yamlHl, /<span class="hl-str">&quot;codex&quot;<\/span>/);
  assert.match(yamlHl, /<span class="hl-num">true<\/span>/);
  assert.match(yamlHl, /<span class="hl-num">3<\/span>/);
  assert.match(yamlHl, /<span class="hl-cm"># max<\/span>/);
  assert.equal(decodeHtmlEntities(yamlHl.replace(/<[^>]+>/g, '')), yamlSample);

  const tomlSample = '[server]\nport = 8080\nhost = "127.0.0.1"';
  const tomlHl = highlightCode(tomlSample, 'toml');
  assert.match(tomlHl, /<span class="hl-ty">\[server\]<\/span>/);
  assert.match(tomlHl, /<span class="hl-key">port<\/span>/);
  assert.match(tomlHl, /<span class="hl-num">8080<\/span>/);
  assert.match(tomlHl, /<span class="hl-str">&quot;127\.0\.0\.1&quot;<\/span>/);
  assert.equal(decodeHtmlEntities(tomlHl.replace(/<[^>]+>/g, '')), tomlSample);

  const huge = 'const a = 1;\n'.repeat(850);
  const hugeHl = highlightCode(huge, 'js');
  assert.doesNotMatch(hugeHl, /class="hl-/);
  assert.equal(decodeHtmlEntities(hugeHl), huge);
});

test('markdown: multi-line comments keep every line balanced inside code blocks', () => {
  const { renderMarkdown } = loadMarkdownApi();
  const code = '/* line1\nline2\nline3 */\nconst x = 1;';
  const html = renderMarkdown('```js\n' + code + '\n```');
  assert.equal(extractCodeText(html), code);
  assert.match(html, /data-line="1"/);
  assert.match(html, /data-line="4"/);
  assert.match(html, /<span class="md-code-line" data-line="2"><span class="hl-cm">line2<\/span><\/span>/);
});

test('markdown: renders diff blocks, short blocks without gutter, and long clamped blocks', () => {
  const { renderMarkdown } = loadMarkdownApi();

  const diffCode = [
    'diff --git a/a.js b/a.js',
    'index 111..222 100644',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1,2 +1,2 @@',
    '-const oldVal = 1;',
    '+const newVal = <script>2</script>;',
    ' context',
  ].join('\n');
  const diffHtml = renderMarkdown('```diff\n' + diffCode + '\n```');
  assert.match(diffHtml, /class="md-code-block is-diff"/);
  assert.match(diffHtml, /class="md-code-line is-diff-meta">diff --git a\/a\.js b\/a\.js<\/span>/);
  assert.match(diffHtml, /class="md-code-line is-diff-hunk">@@ -1,2 \+1,2 @@<\/span>/);
  assert.match(diffHtml, /class="md-code-line is-diff-del">-const oldVal = 1;<\/span>/);
  assert.match(diffHtml, /class="md-code-line is-diff-add">\+const newVal = &lt;script&gt;2&lt;\/script&gt;;<\/span>/);
  assert.doesNotMatch(diffHtml, /data-line=/);
  assert.doesNotMatch(diffHtml, /<script>/i);
  assert.equal(extractCodeText(diffHtml), diffCode);

  const shortCode = 'echo hi\necho bye';
  const shortHtml = renderMarkdown('```sh\n' + shortCode + '\n```');
  assert.doesNotMatch(shortHtml, /data-line=/);
  assert.doesNotMatch(shortHtml, /is-clamped/);
  assert.match(shortHtml, /md-code-lines">2 行<\/span>/);
  assert.match(shortHtml, /data-toggle-code-wrap/);
  assert.match(shortHtml, /data-copy-code/);
  assert.equal(extractCodeText(shortHtml), shortCode);

  const longLines = Array.from({ length: 40 }, (_v, idx) => `const v${idx + 1} = ${idx + 1};`).join('\n');
  const longHtml = renderMarkdown('```js\n' + longLines + '\n```');
  assert.match(longHtml, /class="md-code-block is-collapsible is-clamped"/);
  assert.match(longHtml, /data-toggle-code-fold data-line-count="40"/);
  assert.match(longHtml, /class="md-code-expand-bar"/);
  assert.match(longHtml, /展开全部 40 行/);
  assert.match(longHtml, /data-line="40"/);
  assert.equal(extractCodeText(longHtml), longLines);
});

test('markdown: extended file chips and line number badges', () => {
  const { renderMarkdown } = loadMarkdownApi();
  const md = [
    '[main.go](/app/main.go#L12-L45)',
    '[lib.rs](/app/lib.rs#L42)',
    '[schema.sql](/db/schema.sql)',
    '[icon.svg](/assets/icon.svg)',
    '[logo.png](/assets/logo.png)',
    '[.env](/app/.env)',
    '[Cargo.lock](/app/Cargo.lock)',
    '[Dockerfile](/app/Dockerfile)',
    '[server.log](/var/log/server.log)',
    '[fix.patch](/tmp/fix.patch)',
    '[util.cpp](/src/util.cpp)',
    '[App.kt](/src/App.kt)',
    '[data.csv](/tmp/data.csv)',
    '[notes.txt](/tmp/notes.txt)',
  ].join(' ');

  const html = renderMarkdown(md);
  assert.match(html, /md-file-badge is-go[^>]*>GO<\/span>/);
  assert.match(html, /md-file-line">:12-45<\/span>/);
  assert.match(html, /md-file-badge is-rs[^>]*>RS<\/span>/);
  assert.match(html, /md-file-line">:42<\/span>/);
  assert.match(html, /md-file-badge is-sql[^>]*>SQL<\/span>/);
  assert.match(html, /md-file-badge is-html[^>]*>&lt;&gt;<\/span>/);
  assert.match(html, /md-file-badge is-img[^>]*>IMG<\/span>/);
  assert.match(html, /md-file-badge is-env[^>]*>ENV<\/span>/);
  assert.match(html, /md-file-badge is-lock[^>]*>LK<\/span>/);
  assert.match(html, /md-file-badge is-docker[^>]*>DK<\/span>/);
  assert.match(html, /md-file-badge is-log[^>]*>LOG<\/span>/);
  assert.match(html, /md-file-badge is-diff[^>]*>±<\/span>/);
  assert.match(html, /md-file-badge is-c[^>]*>C<\/span>/);
  assert.match(html, /md-file-badge is-java[^>]*>JV<\/span>/);
  assert.match(html, /md-file-badge is-csv[^>]*>CSV<\/span>/);
  assert.match(html, /md-file-badge is-txt[^>]*>TXT<\/span>/);
});

test('markdown: supports nested lists, GFM task checklists, and XSS-safe callout alerts', () => {
  const { renderMarkdown } = loadMarkdownApi();
  const md = [
    '- [x] 完成高亮器',
    '  - [ ] 支持更多主题',
    '    1. 深色主题',
    '    2. 浅色主题',
    '- [ ] 安全测试 <img src=x onerror=alert(1)>',
    '',
    '> [!WARNING]',
    '> 这里是警告内容 <script>bad()</script>',
    '',
    '> [!TIP] 快捷提示',
    '> 按 Ctrl+C 复制',
    '',
    '> 普通引用',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /<li class="md-task-item is-checked"><span class="md-task-box is-checked" aria-hidden="true">✓<\/span><span class="md-task-text">完成高亮器<\/span>/);
  assert.match(html, /<li class="md-task-item"><span class="md-task-box" aria-hidden="true"><\/span><span class="md-task-text">支持更多主题<\/span>/);
  assert.match(html, /<ol><li>深色主题<\/li><li>浅色主题<\/li><\/ol>/);
  assert.doesNotMatch(html, /<img\s/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);

  assert.match(html, /<div class="md-callout is-warning"><div class="md-callout-title">[\s\S]*?<span>注意<\/span><\/div><div class="md-callout-body">这里是警告内容 &lt;script&gt;bad\(\)&lt;\/script&gt;<\/div><\/div>/);
  assert.match(html, /<div class="md-callout is-tip"><div class="md-callout-title">[\s\S]*?<span>提示<\/span><\/div><div class="md-callout-body">快捷提示<br>按 Ctrl\+C 复制<\/div><\/div>/);
  assert.match(html, /<blockquote>普通引用<\/blockquote>/);
  assert.doesNotMatch(html, /<script>/i);
});
