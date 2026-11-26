// The Code settings model (D10): fields, defaults, validation and harness selection.
// Backs the Shard's code-declared Settings section through GET/PUT `/settings/code`.
import { isAbsolute } from 'node:path';
import { EFFORTS, HARNESS_IDS, HARNESS_NAMES, PERMISSION_PROFILES, type Detection, type HarnessId, type RunOptions } from './harness/types';

export type HarnessSettings = {
  enabled: boolean;
  /** Absolute executable path; '' looks the CLI up on PATH. */
  binaryPath: string;
  /** '' keeps the CLI's own default model. */
  model: string;
  /** '' keeps the CLI's own default effort. */
  effort: string;
  permission: string;
};

export type CodeSettings = {
  /** `auto`: the first enabled, usable harness in the order Claude Code, Codex, Antigravity, pi. `none`: Geode codes directly. */
  defaultHarness: 'auto' | 'none' | HarnessId;
  /** Owner guidance for routing delegations (harness, model, effort), given to code chats each turn; '' for none. */
  instructions: string;
  harnesses: { claude: HarnessSettings; codex: HarnessSettings & { network: boolean }; agy: HarnessSettings; pi: HarnessSettings };
  worktrees: {
    /** Start delegations in a new worktree unless asked otherwise. */
    byDefault: boolean;
    /** Absolute base folder; '' places worktrees beside the repository in `<repo>-worktrees/`. */
    location: string;
    branchPrefix: string;
    /** Remove merged and missing Code Mode worktrees after a delegation completes. */
    autoCleanup: boolean;
  };
  indicators: { branch: boolean; changes: boolean; delegations: boolean; usage: boolean };
};

const harness = (id: HarnessId): HarnessSettings => ({ enabled: true, binaryPath: '', model: '', effort: '', permission: PERMISSION_PROFILES[id][0] });

export function defaultSettings(): CodeSettings {
  return {
    defaultHarness: 'auto',
    instructions: '',
    harnesses: { claude: harness('claude'), codex: { ...harness('codex'), network: true }, agy: harness('agy'), pi: harness('pi') },
    worktrees: { byDefault: false, location: '', branchPrefix: 'geode/', autoCleanup: false },
    indicators: { branch: true, changes: true, delegations: true, usage: true },
  };
}

export type FieldErrors = Record<string, string>;
export type Validation = { ok: true; value: CodeSettings } | { ok: false; errors: FieldErrors };

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const MODEL = /^[\w.:\-[\]/]{1,200}$/;
export const MAX_INSTRUCTIONS_CHARS = 8_000;
// Allowed in a branch-name prefix: git ref characters without spaces, `..`, `@{`, or a leading `-`/`/`.
const PREFIX = /^(?![-/])(?!.*\.\.)(?!.*@\{)(?!.*\/\/)[\w./-]{0,64}$/;

/** Full validation of a PUT body: exact keys, types and per-harness value lists. */
export function validateSettings(input: unknown): Validation {
  const errors: FieldErrors = {};
  const keys = (value: Record<string, unknown>, allowed: string[], path: string) => {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) errors[`${path}${key}`] = 'Unknown setting.';
    for (const key of allowed) if (!(key in value)) errors[`${path}${key}`] = 'Required.';
  };
  const bool = (value: unknown, path: string) => { if (typeof value !== 'boolean') errors[path] = 'Choose on or off.'; };
  if (!object(input)) return { ok: false, errors: { '': 'Settings must be an object.' } };
  keys(input, ['defaultHarness', 'instructions', 'harnesses', 'worktrees', 'indicators'], '');
  if (!['auto', 'none', ...HARNESS_IDS].includes(input.defaultHarness as string)) errors.defaultHarness = 'Choose Automatic, None or an installed harness.';
  if (typeof input.instructions !== 'string' || input.instructions.length > MAX_INSTRUCTIONS_CHARS) errors.instructions = `Keep the instructions to at most ${MAX_INSTRUCTIONS_CHARS.toLocaleString('en-US')} characters.`;
  if (object(input.harnesses)) {
    keys(input.harnesses, [...HARNESS_IDS], 'harnesses.');
    for (const id of HARNESS_IDS) {
      const value = input.harnesses[id], path = `harnesses.${id}.`;
      if (!object(value)) { errors[`harnesses.${id}`] = 'Required.'; continue; }
      keys(value, ['enabled', 'binaryPath', 'model', 'effort', 'permission', ...(id === 'codex' ? ['network'] : [])], path);
      bool(value.enabled, `${path}enabled`);
      if (id === 'codex') bool(value.network, `${path}network`);
      if (typeof value.binaryPath !== 'string' || value.binaryPath.length > 4096 || (value.binaryPath.trim() !== '' && !isAbsolute(value.binaryPath.trim()))) errors[`${path}binaryPath`] = 'Enter an absolute path to the executable, or leave it empty to use PATH.';
      if (typeof value.model !== 'string' || (value.model !== '' && !MODEL.test(value.model))) errors[`${path}model`] = 'Enter a model name without spaces, or leave it empty for the default.';
      if (typeof value.effort !== 'string' || (value.effort !== '' && !(EFFORTS[id] as readonly string[]).includes(value.effort))) errors[`${path}effort`] = `Choose one of ${EFFORTS[id].join(', ')}, or the default.`;
      if (!(PERMISSION_PROFILES[id] as readonly string[]).includes(value.permission as string)) errors[`${path}permission`] = `Choose one of ${PERMISSION_PROFILES[id].join(', ')}.`;
    }
    const chosen = input.defaultHarness as string;
    if ((HARNESS_IDS as readonly string[]).includes(chosen) && object(input.harnesses[chosen]) && (input.harnesses[chosen] as Record<string, unknown>).enabled === false) {
      errors.defaultHarness = `Enable ${HARNESS_NAMES[chosen as HarnessId]} to make it the default.`;
    }
  } else errors.harnesses = 'Required.';
  if (object(input.worktrees)) {
    const value = input.worktrees;
    keys(value, ['byDefault', 'location', 'branchPrefix', 'autoCleanup'], 'worktrees.');
    bool(value.byDefault, 'worktrees.byDefault');
    bool(value.autoCleanup, 'worktrees.autoCleanup');
    if (typeof value.location !== 'string' || value.location.length > 4096 || (value.location.trim() !== '' && !isAbsolute(value.location.trim()))) errors['worktrees.location'] = 'Enter an absolute folder, or leave it empty to place worktrees beside the repository.';
    if (typeof value.branchPrefix !== 'string' || !PREFIX.test(value.branchPrefix)) errors['worktrees.branchPrefix'] = 'Use letters, digits, ".", "_", "-" or "/" (up to 64), for example geode/.';
  } else errors.worktrees = 'Required.';
  if (object(input.indicators)) {
    keys(input.indicators, ['branch', 'changes', 'delegations', 'usage'], 'indicators.');
    for (const key of ['branch', 'changes', 'delegations', 'usage']) bool(input.indicators[key], `indicators.${key}`);
  } else errors.indicators = 'Required.';
  if (Object.keys(errors).length) return { ok: false, errors };
  const value = structuredClone(input) as CodeSettings;
  value.instructions = value.instructions.trim();
  for (const id of HARNESS_IDS) value.harnesses[id].binaryPath = value.harnesses[id].binaryPath.trim();
  value.worktrees.location = value.worktrees.location.trim();
  return { ok: true, value };
}

/**
 * Stored settings merged over defaults field by field, so a value from an older or newer
 * version that no longer validates falls back to its default instead of failing the page.
 */
export function normalizeSettings(stored: unknown): CodeSettings {
  const result = defaultSettings();
  if (!object(stored)) return result;
  const merged = structuredClone(result) as unknown as Record<string, unknown>;
  const overlay = (target: Record<string, unknown>, source: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(source)) {
      if (!(key in target)) continue;
      if (object(target[key]) && object(value)) overlay(target[key] as Record<string, unknown>, value);
      else if (typeof value === typeof target[key]) target[key] = value;
    }
  };
  overlay(merged, stored);
  const checked = validateSettings(merged);
  if (checked.ok) return checked.value;
  // Reset only the failing fields.
  for (const path of Object.keys(checked.errors)) {
    const parts = path.split('.');
    let source: unknown = result, target: unknown = merged;
    for (const part of parts.slice(0, -1)) { source = (source as Record<string, unknown>)[part]; target = (target as Record<string, unknown>)[part]; }
    const last = parts.at(-1)!;
    if (object(target) && object(source) && last in source) target[last] = structuredClone(source[last]);
  }
  const retried = validateSettings(merged);
  return retried.ok ? retried.value : result;
}

export type HarnessChoice =
  | { harness: HarnessId; reason: 'requested' | 'default' | 'automatic' }
  | { harness: null; reason: 'none-configured' | 'none-available'; detail: string };

/**
 * Which harness a delegation uses (D5): the owner-named one, else the default.
 * A named harness that is disabled or unusable is an error the model can report, not a silent switch.
 */
export function chooseHarness(settings: CodeSettings, detections: Partial<Record<HarnessId, Detection>>, requested?: HarnessId): HarnessChoice {
  const usable = (id: HarnessId) => settings.harnesses[id].enabled && detections[id]?.usable === true;
  if (requested) {
    if (!settings.harnesses[requested].enabled) throw new Error(`${HARNESS_NAMES[requested]} is turned off in Code settings.`);
    if (!usable(requested)) throw new Error(detections[requested]?.problem ?? `${HARNESS_NAMES[requested]} is not available.`);
    return { harness: requested, reason: 'requested' };
  }
  if (settings.defaultHarness === 'none') return { harness: null, reason: 'none-configured', detail: 'Code settings delegate to no harness; Geode codes directly.' };
  if (settings.defaultHarness !== 'auto' && usable(settings.defaultHarness)) return { harness: settings.defaultHarness, reason: 'default' };
  const first = HARNESS_IDS.find(usable);
  if (first) return { harness: first, reason: 'automatic' };
  return { harness: null, reason: 'none-available', detail: 'No coding harness is installed and signed in; Geode codes directly.' };
}

/** Adapter options from a harness's settings. */
export function runSettings(settings: CodeSettings, id: HarnessId): Pick<RunOptions, 'binaryPath' | 'model' | 'effort' | 'permission' | 'network'> {
  const value = settings.harnesses[id];
  return {
    ...(value.binaryPath ? { binaryPath: value.binaryPath } : {}),
    ...(value.model ? { model: value.model } : {}),
    ...(value.effort ? { effort: value.effort } : {}),
    permission: value.permission,
    ...(id === 'codex' ? { network: settings.harnesses.codex.network } : {}),
  };
}
