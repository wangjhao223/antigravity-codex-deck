import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { UI_SCRIPT_FILES, UI_STYLE_FILES, buildSelfContainedAppHtml } from '../mcp/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, '..', 'sidecars', 'codex-deck', 'public');
const cssFiles = UI_STYLE_FILES.map((file) => ({
  file,
  content: readFileSync(join(publicDir, ...file.split('/')), 'utf8'),
}));
const appCss = cssFiles.map((entry) => entry.content).join('\n');
const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
const markdownSrc = readFileSync(join(publicDir, 'markdown.js'), 'utf8');
const diffSrc = readFileSync(join(publicDir, 'diff.js'), 'utf8');
const stateSrc = readFileSync(join(publicDir, 'state.js'), 'utf8');
const uiHelpersSrc = readFileSync(join(publicDir, 'views', 'ui-helpers.js'), 'utf8');
const chatViewSrc = readFileSync(join(publicDir, 'views', 'chat-view.js'), 'utf8');
const drawerViewSrc = readFileSync(join(publicDir, 'views', 'drawer-view.js'), 'utf8');

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function loadDiffApi() {
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(markdownSrc, sandbox, { filename: 'markdown.js' });
  vm.runInNewContext(diffSrc, sandbox, { filename: 'diff.js' });
  return sandbox.window.CodexDeck;
}

function loadStateApi() {
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(stateSrc, sandbox, { filename: 'state.js' });
  return sandbox.window.CodexDeck;
}

function loadDrawerViewApi() {
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(markdownSrc, sandbox, { filename: 'markdown.js' });
  vm.runInNewContext(stateSrc, sandbox, { filename: 'state.js' });
  vm.runInNewContext(uiHelpersSrc, sandbox, { filename: 'ui-helpers.js' });
  vm.runInNewContext(chatViewSrc, sandbox, { filename: 'chat-view.js' });
  vm.runInNewContext(drawerViewSrc, sandbox, { filename: 'drawer-view.js' });
  return sandbox.window.CodexDeck;
}

function countOccurrences(text, ch) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) count += 1;
  }
  return count;
}

test('CSS guard: braces balanced and typography/interaction redlines satisfied', () => {
  // Strict per-file brace balance (both raw and comment-stripped)
  for (const { file, content } of cssFiles) {
    const cleanFile = stripCssComments(content);
    assert.equal(
      countOccurrences(content, '{'),
      countOccurrences(content, '}'),
      `raw ${file} braces must be balanced`,
    );
    assert.equal(
      countOccurrences(cleanFile, '{'),
      countOccurrences(cleanFile, '}'),
      `comment-stripped ${file} braces must be balanced`,
    );
  }

  const cleanCss = stripCssComments(appCss);

  // No font-size < 12px and no fractional px font-size
  const badFontSizes = [];
  const fsRegex = /font-size\s*:\s*([^;}\n]+)/gi;
  let match;
  while ((match = fsRegex.exec(cleanCss)) !== null) {
    const val = match[1].trim();
    const pxMatch = val.match(/^(-?\d+(?:\.\d+)?)px\b/i);
    if (!pxMatch) continue;
    const size = Number.parseFloat(pxMatch[1]);
    if (size < 12 || !Number.isInteger(size)) {
      const line = cleanCss.slice(0, match.index).split('\n').length;
      badFontSizes.push(`L${line}: font-size: ${val}`);
    }
  }
  assert.deepEqual(badFontSizes, [], `disallowed font-size values: ${badFontSizes.join(', ')}`);

  // Forbidden font smoothing / ligature-related text-rendering values
  assert.doesNotMatch(
    cleanCss,
    /-webkit-font-smoothing\s*:\s*antialiased\b/i,
    'must not force -webkit-font-smoothing: antialiased',
  );
  assert.doesNotMatch(
    cleanCss,
    /text-rendering\s*:\s*optimizeLegibility\b/i,
    'must not force text-rendering: optimizeLegibility',
  );

  // font-variant-ligatures: none applied to code/pre
  assert.match(
    cleanCss,
    /(?:^|[,}\s])(?:code|pre)\b[^{]*\{[^}]*font-variant-ligatures\s*:\s*none\b/is,
    'code/pre blocks must disable font ligatures',
  );

  // .ui-icon must have pointer-events: none
  assert.match(
    cleanCss,
    /\.ui-icon\s*\{[^}]*pointer-events\s*:\s*none\b/is,
    '.ui-icon must set pointer-events: none',
  );

  // Zero undefined internal CSS custom properties without fallback
  const definedVars = new Set();
  const defRegex = /(--[a-zA-Z0-9_-]+)\s*:/g;
  while ((match = defRegex.exec(cleanCss)) !== null) {
    definedVars.add(match[1]);
  }
  const missingVars = [];
  const varRegex = /var\(\s*(--[a-zA-Z0-9_-]+)\s*(,)?/g;
  while ((match = varRegex.exec(cleanCss)) !== null) {
    const varName = match[1];
    const hasFallback = Boolean(match[2]);
    if (!definedVars.has(varName) && !hasFallback) {
      const line = cleanCss.slice(0, match.index).split('\n').length;
      missingVars.push(`L${line}: var(${varName})`);
    }
  }
  assert.deepEqual(missingVars, [], `undefined CSS vars without fallback: ${missingVars.join(', ')}`);

  // Key Diff DOM classes must all be defined
  const requiredDiffSelectors = [
    '.diff-file-card',
    '.diff-tools',
    '.diff-patch',
    '.diff-row',
    '.diff-add',
    '.diff-del',
    '.diff-hunk',
    '.diff-split-row',
    '.diff-split-cell',
    '.diff-file-item.is-selected',
  ];
  for (const selector of requiredDiffSelectors) {
    assert.ok(cleanCss.includes(selector), `missing required CSS selector: ${selector}`);
  }

  // Plan C core layout & synced seam selectors must all be present
  const requiredPlanCSelectors = [
    '.app-workspace',
    '.floating-island',
    '.sidebar-new-thread-cta',
    '.sidebar-footer-bar',
    '.floating-left-controls',
    '.sidebar-collapse-btn',
    '.overview-more-menu',
    '.overview-card-body',
    '.chat-stage.is-empty-stage',
    '.turn-rail',
    '.turn-rail-index',
    '.turn-rail-preview',
    '.user-msg-card',
    '.composer-context-strip',
    '.composer-ctx-chip',
    '.composer-ctx-track',
    '.composer-ctx-fill',
    '.diff-workbench.has-tree',
    '.diff-tree-children',
    '.diff-dir-name',
    '.diff-dir-count',
    '.global-status-bar',
    '.gsb-btn',
    '.gsb-branch',
    '.gsb-sep',
    '.popover-menu.gsb-popover',
    '.gsb-popover-head',
    '.gsb-token-grid',
    '.gsb-token-row',
    '.file-preview-shell',
    '.file-preview-bar',
    '.file-preview-code',
    '.composer-queue-tray',
    '.overview-float-card',
    '.overview-float-pill',
    '.overview-meter-pill',
    '.overview-subagent-list',
  ];
  for (const selector of requiredPlanCSelectors) {
    assert.ok(cleanCss.includes(selector), `missing Plan C CSS selector: ${selector}`);
  }

  // Zero hardcoded numeric z-index values (must use var(--z-*) or calc(var(--z-*) ...))
  const badZIndex = [];
  const zRegex = /z-index\s*:\s*([^;}\n]+)/gi;
  while ((match = zRegex.exec(cleanCss)) !== null) {
    const val = match[1].trim();
    if (/^-?\d+$/.test(val)) {
      const line = cleanCss.slice(0, match.index).split('\n').length;
      badZIndex.push(`L${line}: z-index: ${val}`);
    }
  }
  assert.deepEqual(badZIndex, [], `hardcoded z-index values: ${badZIndex.join(', ')}`);

  // --depth driven indentation must be wired on both directory and file tree items
  assert.match(
    cleanCss,
    /\.diff-dir-item\s*\{[^}]*var\(--depth\b/is,
    '.diff-dir-item must apply --depth based left padding',
  );
  assert.match(
    cleanCss,
    /\.diff-file-item\s*\{[^}]*var\(--depth\b/is,
    '.diff-file-item must apply --depth based left padding',
  );

  // Stacking & failure-state regression guards
  assert.match(
    cleanCss,
    /\.main-pane\s*\{[^}]*container-type\s*:\s*inline-size[^}]*\}/is,
    '.main-pane should retain inline-size container query',
  );
  assert.match(
    cleanCss,
    /\.main-pane\s*\{[^}]*z-index\s*:\s*calc\(\s*var\(--z-base\)\s*\+\s*1\s*\)/is,
    '.main-pane must lift its stacking context above wide-layout sidebars and drawers',
  );
  assert.match(
    cleanCss,
    /\.event-status-line\.is-failed\b/,
    '.event-status-line.is-failed must be styled for failed status/subagent lines',
  );
  assert.match(
    cleanCss,
    /\.user-msg-group\s*\{[^}]*align-self\s*:\s*flex-end\b/is,
    '.user-msg-group must be right-aligned with align-self: flex-end',
  );
  assert.match(
    cleanCss,
    /\.user-msg-card\s*\{[^}]*border-radius\s*:\s*20px\b/is,
    '.user-msg-card must use 20px pill border-radius',
  );
});

test('index.html guard: CSS/JS lists match MCP bundle manifests and all ?v=N versions match', () => {
  const cssLinks = [...indexHtml.matchAll(/<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["']\/([^"'?]+)(?:\?[^"']*)?["'][^>]*>/gi)]
    .map((m) => m[1]);
  assert.deepEqual(cssLinks, UI_STYLE_FILES, 'index.html stylesheet list must match UI_STYLE_FILES order');

  const scriptSrcs = [...indexHtml.matchAll(/<script\s+[^>]*src=["']\/([^"'?]+)(?:\?[^"']*)?["'][^>]*>/gi)]
    .map((m) => m[1])
    .filter((src) => src !== 'preload.js');
  assert.deepEqual(scriptSrcs, UI_SCRIPT_FILES, 'index.html script list must match UI_SCRIPT_FILES order');

  const versionMatches = [...indexHtml.matchAll(/(?:href|src)=["'][^"'?]+\?v=([^"'&#]+)["']/g)];
  assert.equal(
    versionMatches.length,
    UI_STYLE_FILES.length + UI_SCRIPT_FILES.length,
    `expected ${UI_STYLE_FILES.length + UI_SCRIPT_FILES.length} versioned assets, got ${versionMatches.length}`,
  );

  const versions = versionMatches.map((m) => m[1]);
  for (const v of versions) {
    assert.match(v, /^[1-9]\d*$/, `asset version must be a positive integer, got: ${v}`);
  }
  const unique = new Set(versions);
  assert.equal(unique.size, 1, `all asset versions must match, got: ${versions.join(', ')}`);
});

test('MCP App bundle guard: buildSelfContainedAppHtml inlines #cd-app-style and all 11 data-module scripts under 10 MiB', () => {
  const html = buildSelfContainedAppHtml();
  assert.ok(html.includes('<style id="cd-app-style">'), 'self-contained HTML must include #cd-app-style');
  assert.ok(!/<script[^>]+src=/i.test(html), 'self-contained HTML must not contain external script src');
  assert.ok(!/<link[^>]+href=/i.test(html), 'self-contained HTML must not contain external stylesheet href');

  const modules = [...html.matchAll(/<script\s+data-module=["']([^"']+)["']>/g)].map((m) => m[1]);
  assert.deepEqual(modules, UI_SCRIPT_FILES, 'inlined data-module scripts must match UI_SCRIPT_FILES order');

  const byteSize = Buffer.byteLength(html, 'utf8');
  assert.ok(byteSize < 10 * 1024 * 1024, `self-contained HTML must stay well below 10 MiB (got ${byteSize} bytes)`);
});

test('diff.js: parseUnifiedDiffFiles parses multi-file diffs, exact line numbers, metadata, and filters noise', () => {
  const { parseUnifiedDiffFiles } = loadDiffApi();
  const sample = [
    'diff --git a/src/old.js b/src/new.js',
    'similarity index 90%',
    'rename from src/old.js',
    'rename to src/new.js',
    'index 1111111..2222222 100644',
    '--- a/src/old.js',
    '+++ b/src/new.js',
    '@@ -10,4 +20,5 @@ function greet() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' return a + b;',
    'diff --git a/assets/logo.png b/assets/logo.png',
    'new file mode 100644',
    'index 0000000..3333333',
    'Binary files /dev/null and b/assets/logo.png differ',
    'diff --git a/src/deleted.js b/src/deleted.js',
    'deleted file mode 100644',
    'index 4444444..0000000',
    '--- a/src/deleted.js',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-export const dead = true;',
  ].join('\n');

  const files = parseUnifiedDiffFiles(sample);
  assert.equal(files.length, 3);

  const renamed = files[0];
  assert.equal(renamed.path, 'src/new.js');
  assert.equal(renamed.oldPath, 'src/old.js');
  assert.equal(renamed.status, 'renamed');
  assert.equal(renamed.additions, 2);
  assert.equal(renamed.deletions, 1);
  assert.equal(renamed.lineCount, 5);
  assert.deepEqual([...renamed.metaLines], ['rename from src/old.js', 'rename to src/new.js']);
  // Ensure noisy headers were filtered out of metaLines and hunk lines
  assert.ok(renamed.metaLines.every((l) => !l.startsWith('index ') && !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('similarity index')));
  assert.deepEqual(
    Array.from(renamed.hunks[0].lines, (l) => [l.type, l.oldLine, l.newLine, l.text]),
    [
      ['ctx', 10, 20, 'const a = 1;'],
      ['del', 11, null, 'const b = 2;'],
      ['add', null, 21, 'const b = 3;'],
      ['add', null, 22, 'const c = 4;'],
      ['ctx', 12, 23, 'return a + b;'],
    ],
  );

  const binary = files[1];
  assert.equal(binary.path, 'assets/logo.png');
  assert.equal(binary.status, 'added');
  assert.ok(binary.metaLines.some((l) => l.startsWith('Binary files ')));

  const deleted = files[2];
  assert.equal(deleted.path, 'src/deleted.js');
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.deletions, 1);
  assert.equal(deleted.additions, 0);
});

test('diff.js: renderUnifiedDiffHtml supports unified, split pairing, wrapLines, auto-collapse, XSS escaping, and raw patch fallback', () => {
  const { renderUnifiedDiffHtml } = loadDiffApi();
  const sample = [
    'diff --git a/app.js b/app.js',
    'index 111..222 100644',
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -1,3 +1,4 @@',
    ' line1',
    '-oldA <script>alert(1)</script>',
    '+newA <img src=x onerror=alert(2)>',
    '+newB',
    ' line3',
  ].join('\n');

  // Unified mode + wrapLines
  const unifiedHtml = renderUnifiedDiffHtml(sample, { viewMode: 'unified', wrapLines: true });
  assert.match(unifiedHtml, /class="diff-patch is-wrap is-unified"/);
  assert.match(unifiedHtml, /class="diff-row diff-add"/);
  assert.match(unifiedHtml, /class="diff-row diff-del"/);
  assert.match(unifiedHtml, /class="diff-row diff-hunk"/);
  assert.match(unifiedHtml, /<span class="diff-ln diff-ln-old">2<\/span>/);
  assert.match(unifiedHtml, /<span class="diff-ln diff-ln-new">2<\/span>/);
  assert.match(unifiedHtml, /<span class="diff-sign">\+<\/span>/);
  assert.doesNotMatch(unifiedHtml, /<script>/i);
  assert.doesNotMatch(unifiedHtml, /<img\s/i);
  assert.match(unifiedHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(unifiedHtml, /&lt;img src=x onerror=alert\(2\)&gt;/);

  // Split mode pairs consecutive del/add and uses .diff-empty for surplus line
  const splitHtml = renderUnifiedDiffHtml(sample, { viewMode: 'split', wrapLines: false });
  assert.match(splitHtml, /class="diff-patch is-split"/);
  assert.match(splitHtml, /class="diff-split-row"/);
  assert.match(splitHtml, /class="diff-split-cell diff-split-left diff-del"/);
  assert.match(splitHtml, /class="diff-split-cell diff-split-right diff-add"/);
  assert.match(splitHtml, /class="diff-split-cell diff-split-left diff-empty"/);

  // >350 lines auto-collapse & manual expand
  const bigLines = ['diff --git a/big.txt b/big.txt', '@@ -1,360 +1,360 @@'];
  for (let i = 1; i <= 360; i += 1) {
    bigLines.push(`+line ${i}`);
  }
  const bigDiff = bigLines.join('\n');

  const autoCollapsed = renderUnifiedDiffHtml(bigDiff);
  assert.match(autoCollapsed, /diff-file-card is-collapsed/);
  assert.match(autoCollapsed, /diff-collapsed-bar/);
  assert.match(autoCollapsed, /展开 360 行变更/);
  assert.doesNotMatch(autoCollapsed, /class="diff-patch/);

  const manuallyExpanded = renderUnifiedDiffHtml(bigDiff, {
    collapsedFiles: { 'big.txt': false },
  });
  assert.doesNotMatch(manuallyExpanded, /is-collapsed/);
  assert.match(manuallyExpanded, /class="diff-patch is-unified"/);
  assert.match(manuallyExpanded, /line 360/);

  // Non-`diff --git` pure patch fallback + XSS escaping on header path
  const rawPatch = [
    '@@ -1,1 +1,2 @@',
    '-const bad = "<script>";',
    '+const good = "<img src=x onerror=1>";',
    '+const extra = 1;',
  ].join('\n');
  const rawHtml = renderUnifiedDiffHtml(rawPatch);
  assert.match(rawHtml, /class="diff-file-card"/);
  assert.match(rawHtml, /data-diff-file="patch"/);
  assert.match(rawHtml, /diff-count-add">\+2</);
  assert.match(rawHtml, /diff-count-del">-1</);
  assert.doesNotMatch(rawHtml, /<script>/i);
  assert.doesNotMatch(rawHtml, /<img\s/i);
});

test('diff.js: buildDiffFileTree builds multi-level tree, compresses single-child chains, sorts dirs first, and counts files', () => {
  const { buildDiffFileTree } = loadDiffApi();
  const tree = buildDiffFileTree([
    { path: 'README.md', status: 'M', additions: 1, deletions: 0 },
    { path: 'src/a/b/deep.js', status: 'A', additions: 10, deletions: 0 },
    { path: 'src/a/b/other.js', status: 'M', additions: 2, deletions: 1 },
    { path: 'docs/guide.md', status: 'M', additions: 3, deletions: 0 },
    { path: 'alpha.txt', status: 'D', additions: 0, deletions: 5 },
    { path: 'dir/<img src=x onerror=1>/file.js', status: 'M', additions: 1, deletions: 1 },
  ]);

  // Directories sorted before files at root
  assert.deepEqual(
    Array.from(tree, (n) => [n.type, n.name, n.type === 'dir' ? n.fileCount : 1]),
    [
      ['dir', 'dir/<img src=x onerror=1>', 1],
      ['dir', 'docs', 1],
      ['dir', 'src/a/b', 2],
      ['file', 'alpha.txt', 1],
      ['file', 'README.md', 1],
    ],
  );

  // Compressed single-child directory chain preserves full path & file basenames
  const srcNode = tree.find((n) => n.name === 'src/a/b');
  assert.equal(srcNode.path, 'src/a/b');
  assert.deepEqual(
    Array.from(srcNode.children, (c) => [c.name, c.path]),
    [
      ['deep.js', 'src/a/b/deep.js'],
      ['other.js', 'src/a/b/other.js'],
    ],
  );
});

test('diff.js: renderDiffDrawerHtml renders IDE split skeleton, view mode toggle, wrap toggle, tree collapse, and XSS escaping', () => {
  const { renderDiffDrawerHtml } = loadDiffApi();
  const thread = { id: 't1', cwd: '/repo', workspaceMode: 'direct' };
  const xssPath = 'dir/<script>alert(1)</script>/evil.js';
  const baseData = {
    isGitRepo: true,
    branch: 'main',
    truncated: false,
    summary: { filesChanged: 3, additions: 4, deletions: 2 },
    files: [
      { path: 'src/sub/a.js', status: 'M', additions: 1, deletions: 0 },
      { path: 'src/sub/b.js', status: 'A', additions: 2, deletions: 1 },
      { path: xssPath, status: 'M', additions: 1, deletions: 1 },
    ],
    diff: [
      'diff --git a/src/sub/a.js b/src/sub/a.js',
      '@@ -1,1 +1,2 @@',
      ' a',
      '+a2',
      'diff --git a/src/sub/b.js b/src/sub/b.js',
      '@@ -1,1 +1,2 @@',
      '-b0',
      '+b1',
      '+b2',
    ].join('\n'),
  };

  const expandedHtml = renderDiffDrawerHtml({
    thread,
    diffState: {
      loading: false,
      error: null,
      actionBusy: false,
      actionResult: null,
      selectedFilePath: 'src/sub/b.js',
      viewMode: 'split',
      wrapLines: true,
      treeOpen: true,
      collapsedDirs: {},
      collapsedFiles: {},
      data: baseData,
    },
  });

  // IDE split skeleton & toolbar toggles
  assert.match(expandedHtml, /class="diff-workbench has-tree"/);
  assert.match(expandedHtml, /class="diff-tree-pane"/);
  assert.match(expandedHtml, /class="diff-code-pane"/);
  assert.match(expandedHtml, /data-action="toggle-diff-tree"/);
  assert.match(expandedHtml, /data-action="toggle-diff-dir" data-dir-path="src\/sub"/);
  assert.match(expandedHtml, /style="--depth:0"/);
  assert.match(expandedHtml, /style="--depth:1"/);
  // Ensure chevron has no duplicate literal triangle glyph
  assert.doesNotMatch(expandedHtml, /diff-chevron[^>]*>▾</);
  // Basename displayed inside tree & XSS escaped in paths/titles
  assert.match(expandedHtml, /class="diff-file-path">b\.js<\/span>/);
  assert.doesNotMatch(expandedHtml, /<script>/i);
  assert.match(expandedHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  // Mode/wrap/selection states
  assert.match(expandedHtml, /data-action="set-diff-view-mode" data-mode="unified">单栏<\/button>/);
  assert.match(expandedHtml, /class="diff-mode-btn is-active" data-action="set-diff-view-mode" data-mode="split">双栏<\/button>/);
  assert.match(expandedHtml, /class="diff-tool-btn is-active" data-action="toggle-diff-wrap">折行<\/button>/);
  assert.match(expandedHtml, /class="diff-file-item is-selected" data-action="select-diff-file" data-file-path="src\/sub\/b\.js"/);
  assert.doesNotMatch(expandedHtml, /class="diff-file-item is-selected" data-action="select-diff-file" data-file-path="src\/sub\/a\.js"/);
  assert.match(expandedHtml, /diff-file-card is-active-file" data-diff-file="src\/sub\/b\.js"/);
  assert.match(expandedHtml, /class="diff-patch is-wrap is-split"/);

  // Collapsed directory hides child file nodes
  const collapsedDirHtml = renderDiffDrawerHtml({
    thread,
    diffState: {
      loading: false,
      error: null,
      actionBusy: false,
      actionResult: null,
      selectedFilePath: 'src/sub/b.js',
      viewMode: 'unified',
      wrapLines: false,
      treeOpen: true,
      collapsedDirs: { 'src/sub': true },
      collapsedFiles: {},
      data: baseData,
    },
  });
  assert.match(collapsedDirHtml, /class="diff-dir-item is-collapsed" data-action="toggle-diff-dir" data-dir-path="src\/sub"/);
  assert.doesNotMatch(collapsedDirHtml, /data-action="select-diff-file" data-file-path="src\/sub\/b\.js"/);

  // Tree hidden toggles wrapper class & removes tree pane
  const treeHiddenHtml = renderDiffDrawerHtml({
    thread,
    diffState: {
      loading: false,
      error: null,
      actionBusy: false,
      actionResult: null,
      selectedFilePath: '',
      viewMode: 'unified',
      wrapLines: false,
      treeOpen: false,
      collapsedDirs: {},
      collapsedFiles: {},
      data: baseData,
    },
  });
  assert.match(treeHiddenHtml, /class="diff-workbench is-tree-hidden"/);
  assert.doesNotMatch(treeHiddenHtml, /class="diff-tree-pane"/);
});

test('state.js: computeCacheHitRate and formatCacheHitRate handle edge cases', () => {
  const { computeCacheHitRate, formatCacheHitRate } = loadStateApi();

  assert.ok(Math.abs(computeCacheHitRate(1000, 954) - 95.4) < 1e-9);
  assert.equal(formatCacheHitRate(1000, 954), '95.4%');
  assert.equal(computeCacheHitRate(200, 0), 0);
  assert.equal(formatCacheHitRate(200, 0), '0.0%');
  assert.equal(computeCacheHitRate(100, 150), 100);
  assert.equal(formatCacheHitRate(100, 150), '100.0%');
  assert.equal(computeCacheHitRate(0, 0), null);
  assert.equal(formatCacheHitRate(0, 0), '');
  assert.equal(computeCacheHitRate(-10, 5), null);
  assert.equal(computeCacheHitRate(100, -5), null);
  assert.equal(computeCacheHitRate(100, undefined), null);
  assert.equal(formatCacheHitRate(100, undefined), '');
});

test('state.js: getThreadTelemetry deduplicates cumulative usage and sums per-turn usage', () => {
  const { getThreadTelemetry } = loadStateApi();

  // Consecutive cumulative app-server turns should diff instead of double-counting
  const cumState = {
    activeThreadId: 't-cum',
    threads: [{ id: 't-cum', status: 'completed' }],
    turnsByThread: new Map([
      ['t-cum', [
        { id: 'u1', status: 'completed', events: [], usage: { inputTokens: 1000, outputTokens: 100, cachedTokens: 800, isCumulative: true } },
        { id: 'u2', status: 'completed', events: [], usage: { inputTokens: 2500, outputTokens: 300, cachedTokens: 2000, isCumulative: true } },
        { id: 'u3', status: 'completed', events: [], usage: { inputTokens: 4000, outputTokens: 500, cachedTokens: 3400, isCumulative: true } },
      ]],
    ]),
  };
  const cumTel = getThreadTelemetry(cumState);
  assert.equal(cumTel.usage.inputTokens, 4000);
  assert.equal(cumTel.usage.outputTokens, 500);
  assert.equal(cumTel.usage.cachedTokens, 3400);
  assert.equal(cumTel.usage.totalTokens, 4500);
  assert.equal(cumTel.usage.cacheHitRate, 85);

  // Non-cumulative per-turn usage sums directly
  const perTurnState = {
    activeThreadId: 't-inc',
    threads: [{ id: 't-inc', status: 'completed' }],
    turnsByThread: new Map([
      ['t-inc', [
        { id: 'p1', status: 'completed', events: [], usage: { inputTokens: 200, outputTokens: 50, cachedTokens: 100 } },
        { id: 'p2', status: 'completed', events: [], usage: { inputTokens: 300, outputTokens: 70, cachedTokens: 250 } },
      ]],
    ]),
  };
  const perTurnTel = getThreadTelemetry(perTurnState);
  assert.equal(perTurnTel.usage.inputTokens, 500);
  assert.equal(perTurnTel.usage.outputTokens, 120);
  assert.equal(perTurnTel.usage.cachedTokens, 350);
  assert.equal(perTurnTel.usage.totalTokens, 620);
  assert.equal(perTurnTel.usage.cacheHitRate, 70);

  // Non-monotonic cumulative fallback adds directly instead of producing negative numbers
  const resetState = {
    activeThreadId: 't-reset',
    threads: [{ id: 't-reset', status: 'completed' }],
    turnsByThread: new Map([
      ['t-reset', [
        { id: 'r1', status: 'completed', events: [], usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: 900, isCumulative: true } },
        { id: 'r2', status: 'completed', events: [], usage: { inputTokens: 400, outputTokens: 80, cachedTokens: 200, isCumulative: true } },
      ]],
    ]),
  };
  const resetTel = getThreadTelemetry(resetState);
  assert.equal(resetTel.usage.inputTokens, 1400);
  assert.equal(resetTel.usage.outputTokens, 280);
  assert.equal(resetTel.usage.cachedTokens, 1100);
  assert.equal(resetTel.usage.totalTokens, 1680);
  assert.equal(Math.round(resetTel.usage.cacheHitRate * 10) / 10, 78.6);
});

test('drawer-view.js: renderOverviewFloatHtml renders expanded card and collapsed pill with subagents, side chats, progress, and metrics', () => {
  const { renderOverviewFloatHtml } = loadDrawerViewApi();
  const baseState = {
    activeThreadId: 't1',
    threads: [{ id: 't1', status: 'running', goal: { status: 'active', objective: '完成概览浮窗' } }],
    turnsByThread: new Map([
      ['t1', [
        {
          id: 'turn-1',
          status: 'running',
          startedAt: Date.now() - 45_000,
          events: [
            {
              type: 'plan_update',
              steps: [
                { step: '设计浮窗', status: 'completed' },
                { step: '接入状态', status: 'in_progress' },
                { step: '验证测试', status: 'pending' },
              ],
            },
          ],
        },
      ]],
    ]),
  };
  const telemetry = {
    turnsCount: 1,
    subagents: [
      { agentThreadId: 'sa-done', label: '已完成代理', status: 'completed', model: 'gpt-5', ts: 100 },
      { agentThreadId: 'sa-run', label: '运行中代理 <script>', status: 'running', model: 'gpt-5', ts: 200 },
      { agentThreadId: 'sa-fail', label: '失败代理', status: 'failed', model: 'gpt-5', ts: 150 },
    ],
    commands: { total: 4, running: 1, ok: 3, failed: 0 },
    filesChangedCount: 2,
    usage: {
      inputTokens: 12000,
      outputTokens: 1500,
      cachedTokens: 11448,
      totalTokens: 13500,
      cacheHitRate: 95.4,
      contextWindow: 200000,
      lastTotalTokens: 13500,
    },
  };
  const sideGroup = {
    sessions: [
      { id: 'sc-1', title: '架构讨论', status: 'running', turns: [{ id: 'st-1' }] },
      { id: 'sc-2', title: '性能排查', status: 'idle', turns: [] },
    ],
  };

  // Expanded state
  const expandedHtml = renderOverviewFloatHtml({
    state: baseState,
    thread: baseState.threads[0],
    telemetry,
    sideGroup,
    diffSummary: { filesChanged: 2, additions: 18, deletions: 4 },
    queueCount: 3,
    inspectedSubagentId: 'sa-run',
    effectiveCollapsed: false,
    isOverlay: false,
  });

  assert.match(expandedHtml, /class="overview-float-card"/);
  assert.match(expandedHtml, /data-action="open-overview-diff"/);
  assert.match(expandedHtml, /\+18/);
  assert.match(expandedHtml, /-4/);
  assert.match(expandedHtml, /1 运行中/);
  // Subagent ordering: running first, failed second, completed last; XSS escaped
  const idxRun = expandedHtml.indexOf('data-agent-thread-id="sa-run"');
  const idxFail = expandedHtml.indexOf('data-agent-thread-id="sa-fail"');
  const idxDone = expandedHtml.indexOf('data-agent-thread-id="sa-done"');
  assert.ok(idxRun > 0 && idxFail > idxRun && idxDone > idxFail, 'subagents must be ordered running -> failed -> completed');
  assert.doesNotMatch(expandedHtml, /<script>/i);
  assert.match(expandedHtml, /&lt;script&gt;/);
  // Side chats, progress, plan, and meter pills
  assert.match(expandedHtml, /data-action="open-overview-side-chat"/);
  assert.match(expandedHtml, /架构讨论/);
  assert.match(expandedHtml, /执行中\.\.\./);
  assert.match(expandedHtml, /计划 1\/3/);
  assert.match(expandedHtml, /工具调用 <span class="overview-num">6<\/span>/);
  assert.match(expandedHtml, /队列 3/);
  assert.match(expandedHtml, /overview-meter-pill/);
  assert.match(expandedHtml, /95\.4%/);
  assert.match(expandedHtml, /输入 12\.0k · 输出 1\.5k/);

  // Overlay expanded state
  const overlayHtml = renderOverviewFloatHtml({
    state: baseState,
    thread: baseState.threads[0],
    telemetry,
    sideGroup,
    effectiveCollapsed: false,
    isOverlay: true,
  });
  assert.match(overlayHtml, /class="overview-float-card is-overlay"/);

  // Collapsed pill with running subagents
  const collapsedRunningHtml = renderOverviewFloatHtml({
    state: baseState,
    thread: baseState.threads[0],
    telemetry,
    effectiveCollapsed: true,
  });
  assert.match(collapsedRunningHtml, /class="overview-float-pill"/);
  assert.match(collapsedRunningHtml, /overview-pill-badge is-running">子代理 1\/3</);

  // Collapsed pill with only completed subagents
  const collapsedIdleHtml = renderOverviewFloatHtml({
    state: baseState,
    thread: baseState.threads[0],
    telemetry: {
      ...telemetry,
      subagents: [{ agentThreadId: 'sa-done', label: '已完成代理', status: 'completed', ts: 100 }],
    },
    effectiveCollapsed: true,
  });
  assert.match(collapsedIdleHtml, /overview-pill-badge">子代理 1</);
  assert.doesNotMatch(collapsedIdleHtml, /overview-pill-badge is-running/);

  // More menu open + worktree branch badge (XSS escaped)
  const menuHtml = renderOverviewFloatHtml({
    state: baseState,
    thread: {
      id: 't1',
      status: 'completed',
      providerThreadId: 'prov-123',
      cwd: '/tmp/demo-repo',
      workspaceMode: 'worktree',
      worktreeBranch: 'feat/wt-<xss>',
    },
    telemetry,
    sideGroup,
    effectiveCollapsed: false,
    moreMenuOpen: true,
    hasTurns: true,
  });
  assert.match(menuHtml, /class="popover-menu is-align-right overview-more-menu"/);
  assert.match(menuHtml, /data-action="fork-current-thread"/);
  assert.match(menuHtml, /data-action="copy-resume"/);
  assert.match(menuHtml, /data-action="copy-cwd"/);
  assert.match(menuHtml, /data-action="copy-summary"/);
  assert.match(menuHtml, /class="badge badge-worktree"/);
  assert.match(menuHtml, /feat\/wt-&lt;xss&gt;/);
  assert.doesNotMatch(menuHtml, /<xss>/);
  assert.match(menuHtml, /class="overview-card-body"/);
});

test('error display guard: failed turns and compactions render full untruncated escaped error cards', () => {
  const api = loadDrawerViewApi();
  const longError = 'unexpected status 502 Bad Gateway: upstream connect error or disconnect/reset before headers <script>alert(1)</script>\nadditional detail line with very_long_token_without_spaces_1234567890';
  const failedTurnHtml = api.renderTurnInnerHtml(
    {
      id: 'turn-err-1',
      status: 'failed',
      prompt: 'hi',
      error: longError,
      events: [],
      usage: { inputTokens: 120, outputTokens: 10 },
    },
    [],
    { threads: [], activeThreadId: null, codex: { available: true } },
  );

  assert.match(failedTurnHtml, /class="turn-error-card"/);
  assert.doesNotMatch(failedTurnHtml, /badge-error/);
  assert.match(failedTurnHtml, /data-action="copy-turn-error"/);
  assert.match(failedTurnHtml, /data-turn-id="turn-err-1"/);
  assert.match(failedTurnHtml, /in 120 \/ out 10/);
  assert.match(failedTurnHtml, /upstream connect error or disconnect\/reset before headers &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(failedTurnHtml, /very_long_token_without_spaces_1234567890/);
  assert.doesNotMatch(failedTurnHtml, /<script>alert\(1\)<\/script>/);
  assert.equal((failedTurnHtml.match(/class="turn-error-card/g) || []).length, 1);

  const manualCompactionHtml = api.renderTurnInnerHtml(
    {
      id: 'turn-cmp-err',
      kind: 'compaction',
      status: 'failed',
      error: longError,
      events: [],
    },
    [],
    { threads: [], activeThreadId: null, codex: { available: true } },
  );
  assert.match(manualCompactionHtml, /class="compaction-block-wrap"/);
  assert.match(manualCompactionHtml, /上下文压缩失败/);
  assert.doesNotMatch(manualCompactionHtml, /class="compaction-err"/);
  assert.match(manualCompactionHtml, /class="turn-error-card is-compact"/);
  assert.match(manualCompactionHtml, /data-action="copy-turn-error"/);
  assert.match(manualCompactionHtml, /data-turn-id="turn-cmp-err"/);
  assert.match(manualCompactionHtml, /very_long_token_without_spaces_1234567890/);
  assert.doesNotMatch(manualCompactionHtml, /<script>alert\(1\)<\/script>/);

  const inlineCompactionHtml = api.renderCompactionDividerHtml({
    trigger: 'auto',
    status: 'failed',
    error: 'auto compact failed <img src=x onerror=alert(1)>',
  });
  assert.match(inlineCompactionHtml, /data-action="copy-error-text"/);
  assert.match(inlineCompactionHtml, /auto compact failed &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(inlineCompactionHtml, /<img src=x/);
});
