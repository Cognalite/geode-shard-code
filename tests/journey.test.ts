// Integrated end-to-end Code Mode v2 journey driving real Geode server + Playwright browser (Stage 09).
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startGeode } from '@geode/shard-sdk/testing';
import { git } from '../server/git/exec';
import { defaultSettings } from '../server/settings';
import { createFakeBinary } from './fakes/spawn-wrapper';

const SHARD_ROOT = resolve(import.meta.dir, '..');
const FAKE_CODEX_SCRIPT = resolve(import.meta.dir, 'fakes', 'fake-codex.ts');

async function initThrowawayRepo(baseDir: string): Promise<{ repoDir: string; remoteDir: string }> {
  const remoteDir = join(baseDir, 'remote.git');
  const repoDir = join(baseDir, 'demo-app');
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  await git(remoteDir, ['init', '--bare']);
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Journey Test']);
  await git(repoDir, ['config', 'user.email', 'journey@geode.invalid']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  writeFileSync(join(repoDir, 'README.md'), '# Demo App\nInitial line\n', 'utf8');
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['commit', '-m', 'Initial commit']);
  await git(repoDir, ['push', '-u', 'origin', 'main']);
  return { repoDir, remoteDir };
}

describe('Code Mode v2 full journey (Stage 09)', () => {
  test('Chat|Code split, fake Codex streaming/approvals/questions, WorkspacePanel Git tab, and Shard popup settings work end-to-end', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'geode-code-journey-'));
    const fakeCodex = createFakeBinary('codex', FAKE_CODEX_SCRIPT);
    const { repoDir } = await initThrowawayRepo(workDir);

    const fixture = await startGeode({
      shards: [{ path: SHARD_ROOT, trust: 'native' }],
      turns: ['Hello from Chat Mode.'],
    });

    try {
      // Configure Code Mode settings to point codex at our deterministic fake binary (zero paid CLI calls!)
      const getSettingsRes = await fixture.route('code', '/settings/code');
      expect(getSettingsRes.status).toBe(200);
      const rev = getSettingsRes.headers.get('x-code-settings-revision') ?? '';
      const nextSettings = defaultSettings();
      nextSettings.defaultHarness = 'codex';
      nextSettings.harnesses.codex.binaryPath = fakeCodex.binaryPath;
      nextSettings.harnesses.codex.enabled = true;
      nextSettings.harnesses.claude.enabled = false;
      nextSettings.harnesses.agy.enabled = false;

      const putSettingsRes = await fixture.route('code', '/settings/code', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          ...(rev ? { 'x-code-settings-revision': rev } : {}),
        },
        body: JSON.stringify(nextSettings),
      });
      expect(putSettingsRes.status).toBe(200);

      // Ordinary Chat Mode chat works cleanly without Code Mode chrome, and Code v2 no longer marks new Chat chats
      const chatId = await fixture.chats.create('Normal Chat');
      await fixture.chats.send(chatId, 'Hello Chat Mode');
      const chatView = await fixture.chats.wait(chatId);
      expect(chatView.messages.some(m => m.text.includes('Hello from Chat Mode.'))).toBe(true);
      await expect(fixture.chats.create('Should Not Mark', { marks: ['code'] })).rejects.toThrow(/chat_mark_unavailable/);

      // Register our throwaway git repo as a Code Project and create a thread on fake codex
      const projRes = await fixture.route('code', '/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: repoDir, name: 'demo-app', defaultBranch: 'main' }),
      });
      expect(projRes.status).toBe(201);
      const { project } = await projRes.json() as { project: { id: string } };

      const threadRes = await fixture.route('code', '/threads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, harness: 'codex', title: 'Journey Thread', permissionMode: 'supervised' }),
      });
      expect(threadRes.status).toBe(201);
      const { thread } = await threadRes.json() as { thread: { id: string } };

      const page = await fixture.render({ viewport: { width: 1440, height: 900 } });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
      page.on('pageerror', err => pageErrors.push(err.message));

      // 1. Sidebar mode switcher: Chat | Code, persistence across reload, Chat Mode clean
      const codeModeTab = page.getByRole('tab', { name: 'Code' });
      const chatModeTab = page.getByRole('tab', { name: 'Chat' });
      await codeModeTab.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(chatModeTab.getAttribute('aria-selected')).resolves.toBe('true');

      // Switch to Code mode
      await codeModeTab.click();
      const threadRow = page.getByRole('button', { name: 'Journey Thread', exact: true });
      await threadRow.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(codeModeTab.getAttribute('aria-selected')).resolves.toBe('true');

      // Reload confirms Code mode persists
      await page.reload({ waitUntil: 'domcontentloaded' });
      await threadRow.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(page.getByRole('tab', { name: 'Code' }).getAttribute('aria-selected')).resolves.toBe('true');

      // Verify ModelPicker stays clear of the trigger/composer and nested Reasoning effort Dropdown works
      await page.getByRole('button', { name: 'New thread' }).first().click();
      const modelPickerBtn = page.getByTestId('code-model-picker');
      await modelPickerBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await modelPickerBtn.click();
      const modelMenu = page.locator('.cm-model-menu');
      const effortTrigger = page.getByTestId('code-effort-picker').getByRole('button', { name: 'Reasoning effort' });
      await effortTrigger.waitFor({ state: 'visible', timeout: 10_000 });
      for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
        await page.setViewportSize(vp);
        await page.waitForTimeout(50);
        const menuBox = await modelMenu.boundingBox();
        const triggerBox = await modelPickerBtn.boundingBox();
        expect(menuBox).toBeTruthy();
        expect(triggerBox).toBeTruthy();
        const separated = menuBox!.y + menuBox!.height <= triggerBox!.y
          || menuBox!.y >= triggerBox!.y + triggerBox!.height
          || menuBox!.x + menuBox!.width <= triggerBox!.x
          || menuBox!.x >= triggerBox!.x + triggerBox!.width;
        expect(separated).toBe(true);
        expect(menuBox!.y).toBeGreaterThanOrEqual(0);
        expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(vp.height);
      }
      await effortTrigger.click();
      const effortMenu = page.getByRole('listbox', { name: 'Reasoning effort' });
      await effortMenu.waitFor({ state: 'visible', timeout: 10_000 });
      await effortMenu.getByRole('option', { name: 'High', exact: true }).click();
      await effortMenu.waitFor({ state: 'hidden', timeout: 5_000 });
      await modelPickerBtn.getByText('High').waitFor({ state: 'visible', timeout: 5_000 });
      await page.keyboard.press('Escape');

      // Open Journey Thread, verify slash command & skill autocomplete, then send a prompt triggering approval + structured question via fake Codex
      mkdirSync(join(repoDir, '.agents', 'skills', 'journey-skill'), { recursive: true });
      writeFileSync(join(repoDir, '.agents', 'skills', 'journey-skill', 'SKILL.md'), '---\nname: journey-skill\ndescription: Project test skill\n---\nFollow test checklist.\n', 'utf8');
      await threadRow.click();
      const composer = page.locator('.cm-composer textarea').first();
      await composer.waitFor({ state: 'visible', timeout: 10_000 });
      await composer.click();
      await composer.fill('/jour');
      const slashMenu = page.getByTestId('code-slash-menu');
      await slashMenu.waitFor({ state: 'visible', timeout: 10_000 });
      await slashMenu.getByRole('option', { name: /\/journey-skill/ }).waitFor({ state: 'visible', timeout: 10_000 });
      await composer.press('Tab');
      await expect(composer.inputValue()).resolves.toBe('/journey-skill ');
      await composer.fill('/comp');
      await slashMenu.getByRole('option', { name: /\/compact/ }).waitFor({ state: 'visible', timeout: 10_000 });
      await composer.press('Escape');
      await slashMenu.waitFor({ state: 'hidden', timeout: 5_000 });

      await composer.fill('TRIGGER_APPROVAL TRIGGER_QUESTION fix demo-app');
      await composer.press('Enter');

      // Inline Approval card appears -> Allow for session
      const allowSessionBtn = page.getByRole('button', { name: 'Allow for session' });
      await allowSessionBtn.waitFor({ state: 'visible', timeout: 15_000 });
      await allowSessionBtn.click();

      // Inline User-Question card appears -> pick bun:test and Submit
      const qForm = page.locator('.cm-card-form').first();
      await qForm.getByText('Which test runner?').first().waitFor({ state: 'visible', timeout: 15_000 });
      await qForm.getByText('bun:test').first().click();
      await qForm.getByRole('button', { name: 'Submit' }).first().click();

      // Streamed response completes in timeline
      await page.getByText('Done from Codex.').first().waitFor({ state: 'visible', timeout: 15_000 });

      // Verify breadcrumb header ("demo-app / Journey Thread") & Chat-Mode-consistent turn footer (duration + copy + fork, no token stats)
      await page.locator('.cm-header-project').filter({ hasText: 'demo-app' }).waitFor({ state: 'visible', timeout: 10_000 });
      const turnDuration = page.getByTestId('turn-duration').first();
      await turnDuration.waitFor({ state: 'visible', timeout: 10_000 });
      const durationText = (await turnDuration.textContent()) ?? '';
      expect(durationText).toMatch(/(<1s|\d+s|\d+m)/);
      expect(durationText).not.toContain('in');
      expect(durationText).not.toContain('out');
      expect(await page.getByTestId('turn-copy').count()).toBeGreaterThanOrEqual(1);
      expect(await page.getByTestId('turn-fork').count()).toBeGreaterThanOrEqual(1);

      // 1b. Left-edge PromptRail: hidden for a single turn, appears on multi-turn overflow, swells on hover, jumps by click & keyboard, hides on narrow panes
      expect(await page.getByTestId('cm-prompt-rail-tick').count()).toBe(0);
      const sendFollowup = async (text: string, expectedDoneCount: number) => {
        const box = page.locator('.cm-composer textarea').first();
        await box.fill(text);
        await page.locator('.cm-composer .cm-send').first().click();
        await page.waitForFunction(
          expected => document.querySelectorAll('.cm-turn').length >= expected && document.querySelectorAll('.cm-turn[data-live="true"]').length === 0,
          expectedDoneCount,
          { timeout: 15_000 },
        );
      };
      await sendFollowup('Second turn: check prompt rail preview text\n' + 'More details about the migration.\n'.repeat(10), 2);
      await sendFollowup('Third turn: verify hover swell and active tracking\n' + 'Additional context lines.\n'.repeat(12), 3);
      await sendFollowup('Fourth turn: confirm rail jump back to top and bottom\n' + 'Final verification notes.\n'.repeat(10), 4);

      const railTicks = page.getByTestId('cm-prompt-rail-tick');
      await railTicks.nth(3).waitFor({ state: 'visible', timeout: 10_000 });
      expect(await railTicks.count()).toBe(4);
      expect(await railTicks.nth(1).getAttribute('aria-label')).toContain('Prompt 2: Second turn: check prompt rail preview text');
      await page.waitForFunction(() => {
        const ticks = document.querySelectorAll<HTMLElement>('.cm-prompt-rail-tick');
        return ticks[3]?.getAttribute('aria-current') === 'location';
      }, undefined, { timeout: 5_000 });

      // Rail stays clear of the centered timeline column's inner content
      const railBox = await page.locator('.cm-prompt-rail-list').boundingBox();
      const colInnerLeft = await page.locator('.cm-timeline-column').evaluate(el => {
        const rect = el.getBoundingClientRect();
        const padLeft = parseFloat(getComputedStyle(el).paddingLeft) || 0;
        return rect.x + padLeft;
      });
      expect(railBox!.x + railBox!.width).toBeLessThanOrEqual(colInnerLeft);

      // Hover swells the hovered bar most and its neighbors less under normal motion, and only the hovered bar under reduced motion
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await railTicks.nth(1).hover();
      const railLabel = page.locator('.cm-prompt-rail-label');
      await railLabel.waitFor({ state: 'visible', timeout: 5_000 });
      expect(await railLabel.textContent()).toContain('Second turn: check prompt rail preview text');
      await page.waitForFunction(() => {
        const ticks = [...document.querySelectorAll<HTMLElement>('.cm-prompt-rail-tick')];
        return (Number(getComputedStyle(ticks[1]!).getPropertyValue('--swell')) || 0) > 0.9;
      }, undefined, { timeout: 5_000 });
      const swells = await page.locator('.cm-prompt-rail-tick').evaluateAll(els => els.map(el => Number(getComputedStyle(el).getPropertyValue('--swell')) || 0));
      expect(swells[0]!).toBeGreaterThan(0.1);
      expect(swells[0]!).toBeLessThan(swells[1]!);
      expect(swells[2]!).toBeGreaterThan(0.1);
      expect(swells[2]!).toBeLessThan(swells[1]!);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await railTicks.nth(0).hover();
      await railTicks.nth(1).hover();
      await page.waitForFunction(() => {
        const values = [...document.querySelectorAll<HTMLElement>('.cm-prompt-rail-tick')].map(el => Number(getComputedStyle(el).getPropertyValue('--swell')) || 0);
        return (values[1] ?? 0) > 0.9 && values[0] === 0 && values[2] === 0;
      }, undefined, { timeout: 5_000 });

      // Clicking the first bar scrolls to the first turn and marks it active
      await railTicks.nth(0).click();
      await page.waitForFunction(() => {
        const scroller = document.querySelector<HTMLElement>('.cm-timeline');
        const first = document.querySelector<HTMLElement>('.cm-turn[data-turn-id]');
        const tick = document.querySelector<HTMLElement>('.cm-prompt-rail-tick');
        if (!scroller || !first || !tick) return false;
        const delta = Math.abs(first.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24);
        return tick.getAttribute('aria-current') === 'location' && delta < 40;
      }, undefined, { timeout: 10_000 });
      await page.locator('.cm-jump-bottom').waitFor({ state: 'visible', timeout: 5_000 });

      // Keyboard End + Enter jumps back to the latest turn
      await railTicks.nth(0).focus();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => {
        const ticks = document.querySelectorAll<HTMLElement>('.cm-prompt-rail-tick');
        return ticks[3]?.getAttribute('aria-current') === 'location';
      }, undefined, { timeout: 10_000 });

      // Narrow container hides the rail cleanly
      await page.setViewportSize({ width: 960, height: 900 });
      await page.waitForFunction(() => {
        const rail = document.querySelector<HTMLElement>('.cm-prompt-rail');
        return !!rail && getComputedStyle(rail).display === 'none';
      }, undefined, { timeout: 5_000 });
      await page.setViewportSize({ width: 1440, height: 900 });
      await railTicks.nth(3).waitFor({ state: 'visible', timeout: 5_000 });

      // 2. Git tab & WorkspacePanel (`Git · Preview · Files · Terminal`), Unified/Split diff, Stage & Commit
      writeFileSync(join(repoDir, 'README.md'), '# Demo App\nInitial line\nUpdated by journey\n', 'utf8');
      writeFileSync(join(repoDir, 'notes.txt'), 'new untracked note\n', 'utf8');

      const workspaceToggle = page.locator('.cm-surface').getByRole('button', { name: /workspace/i }).first();
      await expect(workspaceToggle.getAttribute('aria-expanded')).resolves.toBe('false');
      await workspaceToggle.click();
      await expect(workspaceToggle.getAttribute('aria-expanded')).resolves.toBe('true');

      // Opening the right sidebar shows the T3-style "Open a surface" launcher with Git, Preview, Files, Terminal
      const launcher = page.locator('.cm-surface').getByTestId('workspace-launcher').first();
      await launcher.waitFor({ state: 'visible', timeout: 10_000 });
      const surfaceLabels = await launcher.locator('.workspace-surface-label').allTextContents();
      expect(surfaceLabels.map(t => t.trim())).toEqual(['Git', 'Preview', 'Files', 'Terminal']);

      // Verify header has no manual Handoff or Settle button
      expect(await page.locator('.cm-header').getByRole('button', { name: /hand off/i }).count()).toBe(0);
      expect(await page.locator('.cm-header').getByRole('button', { name: /^settle$/i }).count()).toBe(0);

      // Select Git from the surface launcher -> opens Git as a closable tab in the tab bar
      await launcher.getByTestId('workspace-surface-git').click();
      const tabList = page.locator('.cm-surface .workspace-tabs[role="tablist"]').first();
      await tabList.waitFor({ state: 'visible', timeout: 10_000 });
      expect(await tabList.getByRole('tab', { name: 'Git' }).count()).toBe(1);
      expect(await tabList.getByTestId('workspace-add-tab').count()).toBe(1);

      const gitPane = page.locator('.cm-git').first();
      await gitPane.getByText('README.md').first().waitFor({ state: 'visible', timeout: 10_000 });
      await gitPane.getByText('notes.txt').first().waitFor({ state: 'visible', timeout: 10_000 });

      // Confirm mutating controls (Stage all, Commit message, Commit button) and Branch diff are gone
      expect(await gitPane.getByRole('button', { name: 'Stage all' }).count()).toBe(0);
      expect(await gitPane.getByLabel('Commit message').count()).toBe(0);

      const splitRadio = gitPane.getByRole('radio', { name: 'Split' }).first();
      const unifiedRadio = gitPane.getByRole('radio', { name: 'Unified' }).first();
      await splitRadio.click();
      await expect(splitRadio.getAttribute('aria-checked')).resolves.toBe('true');
      await unifiedRadio.click();
      await expect(unifiedRadio.getAttribute('aria-checked')).resolves.toBe('true');

      // Commit via git CLI (as coding CLIs do) and refresh Git tab -> Commits shows the commit
      await git(repoDir, ['add', '-A']);
      await git(repoDir, ['commit', '-m', 'Journey commit']);
      await gitPane.getByRole('button', { name: 'Refresh git' }).click();

      // Switch Git source Tabs: Changes · Commits · PRs (Branch diff removed)
      const gitSourceTabs = gitPane.getByRole('tablist', { name: 'Git source' });
      expect(await gitSourceTabs.getByRole('tab', { name: 'Branch diff' }).count()).toBe(0);
      await gitSourceTabs.getByRole('tab', { name: 'Commits' }).click();
      await gitPane.getByText('Journey commit').first().waitFor({ state: 'visible', timeout: 10_000 });
      await gitSourceTabs.getByRole('tab', { name: /^PRs/ }).click();
      await gitSourceTabs.getByRole('tab', { name: /^Changes/ }).click();

      // 2-usage. Verify compact top-bar Usage pop-up switches Limits / Tokens / Cost across enabled CLIs
      const usageTrigger = page.getByTestId('code-usage-trigger');
      await usageTrigger.waitFor({ state: 'visible', timeout: 10_000 });
      await usageTrigger.click();
      const usagePopover = page.getByTestId('code-usage-popover');
      await usagePopover.waitFor({ state: 'visible', timeout: 10_000 });
      // Only Codex is enabled in this test fixture
      await usagePopover.getByText('Codex').first().waitFor({ state: 'visible', timeout: 5_000 });
      expect(await usagePopover.getByRole('region', { name: /Claude Code/ }).count()).toBe(0);
      await usagePopover.getByRole('radio', { name: 'Tokens' }).click();
      await usagePopover.getByTestId('code-usage-total').waitFor({ state: 'visible', timeout: 10_000 });
      await usagePopover.getByRole('button', { name: 'All' }).click();
      await usagePopover.getByRole('radio', { name: 'Cost' }).click();
      await usagePopover.getByRole('radio', { name: 'Limits' }).click();
      await page.keyboard.press('Escape');
      await usagePopover.waitFor({ state: 'hidden', timeout: 5_000 });

      // 2a. Verify unified top-bar Git toggle popup stays open on toggle and switches worktrees
      const moveRes = await fixture.route('code', `/threads/${thread.id}/worktree-handoff`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'journey-wt', carryChanges: false }),
      });
      expect(moveRes.status).toBe(201);
      const branchPill = page.locator('.cm-surface').getByRole('button', { name: /Branch geode\/journey-wt/i }).first();
      await branchPill.waitFor({ state: 'visible', timeout: 10_000 });
      await branchPill.click();
      const mainCheckoutBtn = page.getByRole('button', { name: /main checkout/i }).first();
      await mainCheckoutBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await mainCheckoutBtn.click();
      await page.locator('.cm-surface').getByRole('button', { name: /^Branch main\b/i }).first().waitFor({ state: 'visible', timeout: 10_000 });
      // Close the pinned git popup via its close button
      await page.getByRole('button', { name: 'Close git popup' }).click();

      // 2b. Verify inline sidebar settle/unsettle tick button (and draft right-sidebar availability)
      const sidebarThreadRow = page.locator('.cm-sidebar .cm-row').filter({ hasText: 'Journey Thread' }).first();
      await sidebarThreadRow.hover();
      await sidebarThreadRow.getByTestId('thread-settle').click();
      await page.locator('.cm-settled .cm-section-count').filter({ hasText: '1' }).waitFor({ state: 'visible', timeout: 10_000 });
      await page.locator('.cm-settled .cm-section-toggle').click();
      const settledRow = page.locator('.cm-settled .cm-row').filter({ hasText: 'Journey Thread' }).first();
      await settledRow.waitFor({ state: 'visible', timeout: 10_000 });
      await settledRow.hover();
      await settledRow.getByTestId('thread-unsettle').click();
      await page.locator('.cm-settled .cm-section-count').waitFor({ state: 'detached', timeout: 10_000 });
      await page.locator('.cm-settled .cm-section-toggle').click();

      // Verify right sidebar works on a New thread (draft) before sending any message, and switching back to Journey Thread keeps Git loaded
      await page.getByRole('button', { name: 'New thread in demo-app' }).click({ force: true });
      await page.locator('.cm-surface').getByRole('button', { name: /workspace/i }).first().waitFor({ state: 'visible', timeout: 10_000 });
      await page.locator('.cm-surface').getByRole('button', { name: /^Branch main\b/i }).first().waitFor({ state: 'visible', timeout: 10_000 });

      // Switch back to Journey Thread where Git tab was already open -> Git must load cleanly (no stuck spinner)
      await page.getByRole('button', { name: 'Journey Thread', exact: true }).click();
      await page.locator('.cm-git').getByRole('tablist', { name: 'Git source' }).waitFor({ state: 'visible', timeout: 10_000 });

      // Clicking PRs from the top-bar Branch popover closes the popover and switches Git to PRs
      await page.locator('.cm-surface').getByRole('button', { name: /^Branch main\b/i }).first().click();
      const prLinkBtn = page.locator('.cm-branch-float').getByRole('button', { name: 'PRs' });
      await prLinkBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await prLinkBtn.click();
      await page.locator('.cm-branch-float').waitFor({ state: 'hidden', timeout: 5_000 });
      await expect(page.locator('.cm-git').getByRole('tab', { name: /^PRs/ }).getAttribute('aria-selected')).resolves.toBe('true');

      // 2b. Sidebar collapse & Workspace drawer open state persistence across reload
      const projectToggle = page.locator('.cm-sidebar .cm-project-toggle').filter({ hasText: 'demo-app' }).first();
      await expect(projectToggle.getAttribute('aria-expanded')).resolves.toBe('true');
      await projectToggle.click();
      await expect(projectToggle.getAttribute('aria-expanded')).resolves.toBe('false');
      await page.reload({ waitUntil: 'domcontentloaded' });
      const projectToggleAfterReload = page.locator('.cm-sidebar .cm-project-toggle').filter({ hasText: 'demo-app' }).first();
      await projectToggleAfterReload.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(projectToggleAfterReload.getAttribute('aria-expanded')).resolves.toBe('false');
      await projectToggleAfterReload.click();
      await expect(projectToggleAfterReload.getAttribute('aria-expanded')).resolves.toBe('true');
      await page.getByRole('button', { name: 'Journey Thread', exact: true }).click();
      const wsAfterReload = page.locator('.cm-surface').getByRole('button', { name: /workspace/i }).first();
      await wsAfterReload.waitFor({ state: 'visible', timeout: 10_000 });
      await expect(wsAfterReload.getAttribute('aria-expanded')).resolves.toBe('true');

      // 3. Code Settings live inside the Shard detail popup under 3 top-level Options sections (General, CLIs, Git & Worktrees)
      await page.getByRole('button', { name: 'Shards' }).first().click();
      await page.getByRole('button', { name: /Code Mode/i }).first().click();
      const dialog = page.locator('dialog[open], [role="dialog"]').first();
      await dialog.waitFor({ state: 'visible', timeout: 10_000 });

      const generalTab = dialog.getByRole('tab', { name: 'General' });
      const clisTab = dialog.getByRole('tab', { name: 'CLIs' });
      const gitTab = dialog.getByRole('tab', { name: 'Git & Worktrees' });
      await generalTab.waitFor({ state: 'visible', timeout: 15_000 });
      await clisTab.waitFor({ state: 'visible', timeout: 15_000 });
      await gitTab.waitFor({ state: 'visible', timeout: 15_000 });

      // Verify live rail subtitles published via useSettingsSectionMeta (wait for async settings + harness load)
      await generalTab.getByText(/Codex · Connectors on/).waitFor({ state: 'visible', timeout: 15_000 });
      await clisTab.getByText(/1 of 3 ready/).waitFor({ state: 'visible', timeout: 15_000 });
      await gitTab.getByText(/geode\//).waitFor({ state: 'visible', timeout: 15_000 });

      const inspectSettingsLayout = async () => {
        return page.evaluate(() => {
          const findings: string[] = [];
          const settings = document.querySelector<HTMLElement>('[data-shard-section="settings"]');
          if (!settings) return findings;
          const isVisible = (el: HTMLElement) => {
            if (el.hidden || el.closest('[hidden]')) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const style = getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden';
          };
          if (!isVisible(settings)) return findings;
          if (settings.scrollWidth > settings.clientWidth + 2) {
            findings.push(`overflow:${settings.scrollWidth}>${settings.clientWidth}`);
          }
          for (const row of settings.querySelectorAll<HTMLElement>('.setting-row')) {
            if (!isVisible(row)) continue;
            const copy = row.querySelector<HTMLElement>(':scope > .setting-row-copy');
            const control = row.querySelector<HTMLElement>(':scope > .setting-row-control');
            if (!copy || !control || !isVisible(copy) || !isVisible(control)) continue;
            const copyRect = copy.getBoundingClientRect();
            const controlRect = control.getBoundingClientRect();
            const sideBySide = controlRect.left >= copyRect.right - 2 && Math.abs(controlRect.top - copyRect.top) < Math.max(copyRect.height, controlRect.height);
            if (sideBySide && copyRect.width < 140) findings.push(`crushed:${copyRect.width}`);
          }
          for (const tablist of settings.querySelectorAll<HTMLElement>('[role="tablist"][aria-orientation="vertical"]')) {
            if (isVisible(tablist)) findings.push('nested-vertical-tablist');
          }
          const panel = settings.closest<HTMLElement>('.km-panel') ?? document.documentElement;
          const actions = panel.querySelector<HTMLElement>('[data-part="settings.actions"]');
          if (actions && isVisible(actions)) {
            const actRect = actions.getBoundingClientRect();
            const bounds = panel.getBoundingClientRect();
            if (actRect.left < bounds.left - 2 || actRect.right > bounds.right + 2 || actRect.top < bounds.top - 2 || actRect.bottom > bounds.bottom + 2) {
              findings.push('clipped-actions');
            }
          }
          return findings;
        });
      };

      // Inspect General tab & toggle Geode Connectors
      await dialog.getByText(/Geode Connectors/i).first().waitFor({ state: 'visible', timeout: 10_000 });
      expect(await inspectSettingsLayout()).toEqual([]);
      const connectorsSwitch = dialog.getByRole('switch', { name: 'Geode Connectors' });
      await connectorsSwitch.click();

      // Switch to CLIs tab: verify scalable left CLI sidebar, Check button, smooth Dropdowns, and Disclosure sections
      await clisTab.click();
      const cliList = dialog.getByRole('listbox', { name: 'Coding CLIs' });
      await cliList.waitFor({ state: 'visible', timeout: 10_000 });
      await dialog.locator('.cm-cli-sidebar').getByRole('button', { name: 'Check' }).waitFor({ state: 'visible', timeout: 10_000 });
      await cliList.getByRole('option', { name: /Codex/ }).click();
      await dialog.getByRole('button', { name: /Models/ }).first().waitFor({ state: 'visible', timeout: 10_000 });
      await dialog.getByRole('button', { name: /Advanced/ }).first().waitFor({ state: 'visible', timeout: 10_000 });
      // Verify smooth Dropdown for Permissions opens a custom listbox with option descriptions
      const permTrigger = dialog.getByRole('button', { name: 'Permissions' });
      await permTrigger.waitFor({ state: 'visible', timeout: 10_000 });
      await permTrigger.click();
      const permMenu = page.getByRole('listbox', { name: 'Permissions' });
      await permMenu.waitFor({ state: 'visible', timeout: 10_000 });
      await permMenu.getByRole('option', { name: /Supervised/ }).waitFor({ state: 'visible', timeout: 10_000 });
      await page.keyboard.press('Escape');
      await permMenu.waitFor({ state: 'hidden', timeout: 5_000 });
      expect(await inspectSettingsLayout()).toEqual([]);

      // Switch to Git & Worktrees tab: edit Branch prefix and verify live preview + multi-section dirty state
      await gitTab.click();
      const prefixInput = dialog.getByLabel('Branch prefix');
      await prefixInput.waitFor({ state: 'visible', timeout: 10_000 });
      await prefixInput.fill('code/');
      await dialog.getByText('code/fix-auth').waitFor({ state: 'visible', timeout: 10_000 });
      await dialog.getByRole('button', { name: 'Choose…' }).waitFor({ state: 'visible', timeout: 10_000 });
      expect(await inspectSettingsLayout()).toEqual([]);

      // One unified pinned Save commits both General and Git & Worktrees cleanly in a single atomic PUT
      const saveBtn = dialog.locator('[data-part="settings.actions"]').getByRole('button', { name: 'Save' });
      await saveBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await saveBtn.click();
      await dialog.locator('[data-part="settings.status"]').getByText('Settings saved').waitFor({ state: 'visible', timeout: 10_000 });

      const verifyRes = await fixture.route('code', '/settings/code');
      expect(verifyRes.status).toBe(200);
      const savedSettings = await verifyRes.json() as { forwardConnectorsMcp: boolean; worktrees: { branchPrefix: string } };
      expect(savedSettings.forwardConnectorsMcp).toBe(false);
      expect(savedSettings.worktrees.branchPrefix).toBe('code/');

      // Confirm zero Plan mode / pi / $0.0000 anywhere on page
      const bodyText = await page.locator('body').innerText();
      expect(bodyText).not.toContain('$0.0000');
      expect(bodyText).not.toMatch(/\bPlan mode\b/i);

      // Zero browser errors & zero Shard runtime errors
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      const problems = await fixture.problems('code');
      expect(problems.errors).toBe(0);
    } finally {
      await fixture.stop();
      fakeCodex.cleanup();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
