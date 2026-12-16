// Code Mode v2 settings model, validation, normalization, and serialized revision hash.
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  EFFORTS,
  HARNESS_IDS,
  HARNESS_NAMES,
  PERMISSION_MODES,
  SUPPORTED_PERMISSION_MODES,
  type CodeSettings,
  type HarnessId,
  type HarnessSettings,
  type PermissionMode,
  type ProjectSettingsOverrides,
} from '../shared/types';

export type FieldErrors = Record<string, string>;
export type Validation<T = CodeSettings> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const MODEL_RE = /^[\w.:\-[\]/]{1,200}$/;
const BRANCH_PREFIX_RE = /^(?![-/])(?!.*\.\.)(?!.*@\{)(?!.*\/\/)[\w./-]{0,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const isHarnessChoice = (v: unknown): v is CodeSettings['defaultHarness'] => v === 'auto' || (HARNESS_IDS as readonly string[]).includes(String(v));
const isOptionalAbsPath = (v: unknown): v is string => typeof v === 'string' && v.length <= 4096 && (!v.trim() || isAbsolute(v.trim()));
const isOptionalModel = (v: unknown): v is string => typeof v === 'string' && (v === '' || MODEL_RE.test(v));
const isValidEnvEntry = (k: string, v: unknown): v is string => ENV_KEY_RE.test(k) && typeof v === 'string' && v.length <= 16_384 && !/[\0\r\n]/.test(v);
const isValidArg = (a: unknown): a is string => typeof a === 'string' && a.length <= 4096 && !a.includes('\0');
const isModelList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 256 && v.every(m => typeof m === 'string' && MODEL_RE.test(m));

const defaultHarnessSettings = (): HarnessSettings => ({
  enabled: true, binaryPath: '', model: '', effort: '', permissionMode: 'full-access',
  env: {}, args: [], disabledModels: [], customModels: [],
});

export function defaultSettings(): CodeSettings {
  return {
    defaultHarness: 'auto',
    forwardConnectorsMcp: true,
    harnesses: { claude: defaultHarnessSettings(), codex: defaultHarnessSettings(), agy: defaultHarnessSettings() },
    worktrees: { location: '', branchPrefix: 'geode/', autoCleanup: false },
  };
}

export function cloneSettings(s: CodeSettings): CodeSettings {
  const cloneHarness = (h: HarnessSettings): HarnessSettings => ({
    enabled: h.enabled, binaryPath: h.binaryPath, model: h.model, effort: h.effort, permissionMode: h.permissionMode,
    env: { ...h.env }, args: [...h.args], disabledModels: [...(h.disabledModels ?? [])], customModels: [...(h.customModels ?? [])],
  });
  return {
    defaultHarness: s.defaultHarness,
    forwardConnectorsMcp: s.forwardConnectorsMcp,
    harnesses: { claude: cloneHarness(s.harnesses.claude), codex: cloneHarness(s.harnesses.codex), agy: cloneHarness(s.harnesses.agy) },
    worktrees: { ...s.worktrees },
  };
}

export function settingsRevision(settings: CodeSettings): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex').slice(0, 16);
}

/** Ensures a permission mode is natively supported by the target CLI; falls back to 'supervised' if unsupported (R4, R20). */
export function resolveSupportedPermissionMode(harness: HarnessId, mode: unknown): PermissionMode {
  return typeof mode === 'string' && (SUPPORTED_PERMISSION_MODES[harness] as readonly string[]).includes(mode)
    ? (mode as PermissionMode)
    : 'supervised';
}

const REQUIRED_HARNESS_KEYS = ['enabled', 'binaryPath', 'model', 'effort', 'permissionMode', 'env', 'args'] as const;
const OPTIONAL_HARNESS_KEYS = ['disabledModels', 'customModels'] as const;

export function validateSettings(input: unknown): Validation<CodeSettings> {
  const errors: FieldErrors = {};
  const checkKeys = (value: Record<string, unknown>, required: readonly string[], prefix: string, optional: readonly string[] = []) => {
    for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) errors[`${prefix}${key}`] = 'Unknown setting.';
    for (const key of required) if (!(key in value)) errors[`${prefix}${key}`] = 'Required.';
  };
  if (!isObj(input)) return { ok: false, errors: { '': 'Settings must be an object.' } };

  checkKeys(input, ['defaultHarness', 'forwardConnectorsMcp', 'harnesses', 'worktrees'], '');
  if (!isHarnessChoice(input.defaultHarness)) errors.defaultHarness = 'Choose Automatic, Claude Code, Codex, or Antigravity.';
  if (typeof input.forwardConnectorsMcp !== 'boolean') errors.forwardConnectorsMcp = 'Choose on or off.';

  if (isObj(input.harnesses)) {
    checkKeys(input.harnesses, HARNESS_IDS, 'harnesses.');
    for (const id of HARNESS_IDS) {
      const value = input.harnesses[id];
      const prefix = `harnesses.${id}.`;
      if (!isObj(value)) { errors[`harnesses.${id}`] = 'Required.'; continue; }
      checkKeys(value, REQUIRED_HARNESS_KEYS, prefix, OPTIONAL_HARNESS_KEYS);
      if (typeof value.enabled !== 'boolean') errors[`${prefix}enabled`] = 'Choose on or off.';
      if (!isOptionalAbsPath(value.binaryPath)) errors[`${prefix}binaryPath`] = 'Enter an absolute path to the executable, or leave empty to use PATH.';
      if (!isOptionalModel(value.model)) errors[`${prefix}model`] = 'Enter a model name without spaces, or leave empty for the CLI default.';
      if (typeof value.effort !== 'string' || (value.effort !== '' && !(EFFORTS[id] as readonly string[]).includes(value.effort))) {
        errors[`${prefix}effort`] = `Choose one of ${EFFORTS[id].join(', ')}, or default.`;
      }
      if (typeof value.permissionMode !== 'string' || !(SUPPORTED_PERMISSION_MODES[id] as readonly string[]).includes(value.permissionMode)) {
        errors[`${prefix}permissionMode`] = `Choose one of ${SUPPORTED_PERMISSION_MODES[id].join(', ')}.`;
      }
      if (!isObj(value.env)) {
        errors[`${prefix}env`] = 'Environment variables must be a key/value object.';
      } else {
        const entries = Object.entries(value.env);
        if (entries.length > 64) errors[`${prefix}env`] = 'At most 64 extra environment variables.';
        for (const [k, v] of entries) {
          if (!isValidEnvEntry(k, v)) { errors[`${prefix}env`] = `Invalid environment variable "${k}".`; break; }
        }
      }
      if (!Array.isArray(value.args) || value.args.length > 64 || !value.args.every(isValidArg)) {
        errors[`${prefix}args`] = 'Extra arguments must be an array of at most 64 strings.';
      }
      if (value.disabledModels !== undefined && !isModelList(value.disabledModels)) {
        errors[`${prefix}disabledModels`] = 'Hidden models must be a list of valid model IDs.';
      }
      if (value.customModels !== undefined && !isModelList(value.customModels)) {
        errors[`${prefix}customModels`] = 'Custom models must be a list of valid model IDs without spaces.';
      }
    }
    const chosen = input.defaultHarness as string;
    if ((HARNESS_IDS as readonly string[]).includes(chosen) && isObj(input.harnesses[chosen]) && (input.harnesses[chosen] as Record<string, unknown>).enabled === false) {
      errors.defaultHarness = `Enable ${HARNESS_NAMES[chosen as HarnessId]} to make it the default.`;
    }
  } else {
    errors.harnesses = 'Required.';
  }

  if (isObj(input.worktrees)) {
    const wt = input.worktrees;
    checkKeys(wt, ['location', 'branchPrefix', 'autoCleanup'], 'worktrees.');
    if (typeof wt.autoCleanup !== 'boolean') errors['worktrees.autoCleanup'] = 'Choose on or off.';
    if (!isOptionalAbsPath(wt.location)) errors['worktrees.location'] = 'Enter an absolute folder, or leave empty to place worktrees beside the repository.';
    if (typeof wt.branchPrefix !== 'string' || !BRANCH_PREFIX_RE.test(wt.branchPrefix)) {
      errors['worktrees.branchPrefix'] = 'Use letters, digits, ".", "_", "-" or "/" (up to 64), e.g. geode/.';
    }
  } else {
    errors.worktrees = 'Required.';
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  const value = cloneSettings(input as unknown as CodeSettings);
  for (const id of HARNESS_IDS) {
    value.harnesses[id].binaryPath = value.harnesses[id].binaryPath.trim();
    value.harnesses[id].disabledModels = [...new Set(value.harnesses[id].disabledModels ?? [])];
    value.harnesses[id].customModels = [...new Set(value.harnesses[id].customModels ?? [])];
  }
  value.worktrees.location = value.worktrees.location.trim();
  return { ok: true, value };
}

/** Merge stored settings safely over defaults; invalid permission modes fall back to 'supervised'. */
export function normalizeSettings(stored: unknown): CodeSettings {
  const result = defaultSettings();
  if (!isObj(stored)) return result;
  if (isHarnessChoice(stored.defaultHarness)) result.defaultHarness = stored.defaultHarness;
  if (typeof stored.forwardConnectorsMcp === 'boolean') result.forwardConnectorsMcp = stored.forwardConnectorsMcp;
  if (isObj(stored.harnesses)) {
    for (const id of HARNESS_IDS) {
      const raw = stored.harnesses[id];
      if (!isObj(raw)) continue;
      const target = result.harnesses[id];
      if (typeof raw.enabled === 'boolean') target.enabled = raw.enabled;
      if (isOptionalAbsPath(raw.binaryPath)) target.binaryPath = raw.binaryPath.trim();
      if (isOptionalModel(raw.model)) target.model = raw.model;
      if (typeof raw.effort === 'string' && (raw.effort === '' || (EFFORTS[id] as readonly string[]).includes(raw.effort))) target.effort = raw.effort;
      if ('permissionMode' in raw) target.permissionMode = resolveSupportedPermissionMode(id, raw.permissionMode);
      if (isObj(raw.env)) {
        const cleanEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.env)) if (isValidEnvEntry(k, v)) cleanEnv[k] = v;
        target.env = cleanEnv;
      }
      if (Array.isArray(raw.args)) target.args = raw.args.filter(isValidArg).slice(0, 64);
      if (Array.isArray(raw.disabledModels)) {
        target.disabledModels = [...new Set(raw.disabledModels.filter((m): m is string => typeof m === 'string' && MODEL_RE.test(m)))].slice(0, 256);
      }
      if (Array.isArray(raw.customModels)) {
        target.customModels = [...new Set(raw.customModels.filter((m): m is string => typeof m === 'string' && MODEL_RE.test(m)))].slice(0, 256);
      }
    }
  }
  if (result.defaultHarness !== 'auto' && !result.harnesses[result.defaultHarness].enabled) result.defaultHarness = 'auto';
  if (isObj(stored.worktrees)) {
    const wt = stored.worktrees;
    if (typeof wt.autoCleanup === 'boolean') result.worktrees.autoCleanup = wt.autoCleanup;
    if (isOptionalAbsPath(wt.location)) result.worktrees.location = wt.location.trim();
    if (typeof wt.branchPrefix === 'string' && BRANCH_PREFIX_RE.test(wt.branchPrefix)) result.worktrees.branchPrefix = wt.branchPrefix;
  }
  return result;
}

const ALLOWED_PROJECT_KEYS = ['defaultHarness', 'model', 'effort', 'permissionMode', 'forwardConnectorsMcp'];

export function validateProjectOverrides(input: unknown): Validation<ProjectSettingsOverrides> {
  if (!isObj(input)) return { ok: false, errors: { '': 'Project settings must be an object.' } };
  const errors: FieldErrors = {};
  // Accept legacy `forwardConnectorsMcp` silently and strip it (Connectors toggle is global-only).
  for (const key of Object.keys(input)) if (!ALLOWED_PROJECT_KEYS.includes(key)) errors[key] = 'Unknown project setting.';
  const out: ProjectSettingsOverrides = {};
  if (input.defaultHarness !== undefined) {
    if (isHarnessChoice(input.defaultHarness)) out.defaultHarness = input.defaultHarness;
    else errors.defaultHarness = 'Invalid harness.';
  }
  if (input.model !== undefined) {
    if (isOptionalModel(input.model)) out.model = input.model;
    else errors.model = 'Invalid model name.';
  }
  if (input.effort !== undefined) {
    if (typeof input.effort === 'string' && input.effort.length <= 32) out.effort = input.effort;
    else errors.effort = 'Invalid effort.';
  }
  if (input.permissionMode !== undefined) {
    if (typeof input.permissionMode === 'string' && (PERMISSION_MODES as readonly string[]).includes(input.permissionMode)) {
      out.permissionMode = input.permissionMode as PermissionMode;
    } else errors.permissionMode = 'Invalid permission mode.';
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: out };
}
