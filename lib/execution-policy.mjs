import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORT, REASONING_EFFORTS, SANDBOX_MODES } from './paths.mjs';

const AUTO_REASONING_EFFORTS = REASONING_EFFORTS.slice(0, REASONING_EFFORTS.indexOf(AUTO_MAX_REASONING_EFFORT) + 1);

export function concreteChoice(value) {
  const choice = typeof value === 'string' ? value.trim() : '';
  return choice && choice !== AGENT_AUTO ? choice : null;
}

export function toSandboxPolicy(sandboxMode, cwd) {
  if (sandboxMode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  if (sandboxMode === 'read-only') {
    return { type: 'readOnly', networkAccess: false };
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [cwd],
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
    networkAccess: false,
  };
}

export function resolveExecutionPolicy({ settings, conv, configDefaults, models }, {
  model = null, reasoningEffort = null, sandbox = null, forceModel = false, mode = 'code',
} = {}) {
  const uiLock = typeof conv?.uiLockOverride === 'boolean' ? conv.uiLockOverride : settings.defaultUiLockOverride;
  const forced = forceModel === true;
  const locked = uiLock && !forced;
  const prefModel = conv?.model || settings.defaultModel;
  const prefEffort = conv?.reasoningEffort || settings.defaultReasoningEffort;
  const prefSandbox = conv?.sandbox || settings.defaultSandbox;
  const agentAutoModel = prefModel === AGENT_AUTO;
  const agentAutoReasoningEffort = prefEffort === AGENT_AUTO;
  const fixedModel = agentAutoModel ? null : prefModel;
  const fixedEffort = agentAutoReasoningEffort ? null : prefEffort;
  const cleanModel = concreteChoice(model);
  const cleanEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : null;
  const cleanSandbox = SANDBOX_MODES.includes(sandbox) ? sandbox : null;

  const chosenModel = (locked && fixedModel) || cleanModel || fixedModel || concreteChoice(configDefaults.model);
  const chosenEffort = (locked && fixedEffort) || cleanEffort || fixedEffort
    || concreteChoice(configDefaults.model_reasoning_effort) || (agentAutoReasoningEffort ? 'high' : null);
  const capAutoEffort = agentAutoReasoningEffort && !(forced && cleanEffort);
  return {
    ...resolveModelEffort(models, chosenModel, chosenEffort, {
      capAutoEffort, allowModelFallback: agentAutoModel && !(forced && cleanModel),
    }),
    sandbox: mode === 'ask' || mode === 'review' ? 'read-only' : (uiLock ? prefSandbox : cleanSandbox || prefSandbox),
    agentAutoModel,
    agentAutoReasoningEffort,
    maxAutoReasoningEffort: AUTO_MAX_REASONING_EFFORT,
    source: !forced && (agentAutoModel || agentAutoReasoningEffort) ? 'agent_auto' : (locked ? 'ui_lock' : 'merged'),
  };
}

export function resolveModelEffort(models, chosenModel, chosenEffort, { capAutoEffort, allowModelFallback }) {
  if (capAutoEffort && chosenEffort && !AUTO_REASONING_EFFORTS.includes(chosenEffort)) chosenEffort = AUTO_MAX_REASONING_EFFORT;
  if (!chosenModel && capAutoEffort) chosenModel = models.find((m) => m.isDefault && !m.hidden)?.id || null;
  let meta = chosenModel && models.find((m) => m.id === chosenModel);
  let effortIncompatibleReason;
  let modelFallbackReason;
  if (capAutoEffort && Array.isArray(meta?.supportedReasoningEfforts)) {
    const allowedFor = (m) => AUTO_REASONING_EFFORTS.filter((e) => m.supportedReasoningEfforts?.includes(e));
    let allowed = allowedFor(meta);
    if (!allowed.length) {
      const reason = `模型 ${chosenModel} 在自动上限 ${AUTO_MAX_REASONING_EFFORT} 内没有兼容的思考档位`;
      const candidates = models.filter((m) => !m.hidden && allowedFor(m).length);
      const fallback = allowModelFallback && (candidates.find((m) => m.isDefault) || candidates[0]);
      if (fallback) {
        meta = fallback;
        chosenModel = meta.id;
        allowed = allowedFor(meta);
        modelFallbackReason = `${reason}，已选用 ${chosenModel}`;
      } else {
        effortIncompatibleReason = `${reason}，请选择兼容模型或手动指定该模型支持的档位。`;
      }
    }
    if (!allowed.includes(chosenEffort)) {
      chosenEffort = chosenEffort !== AUTO_MAX_REASONING_EFFORT && allowed.includes(meta.defaultReasoningEffort)
        ? meta.defaultReasoningEffort : allowed.at(-1) || null;
    }
  } else if (chosenEffort && meta?.supportedReasoningEfforts?.length && !meta.supportedReasoningEfforts.includes(chosenEffort)) {
    chosenEffort = meta.supportedReasoningEfforts.includes(meta.defaultReasoningEffort)
      ? meta.defaultReasoningEffort : meta.supportedReasoningEfforts[0];
  }

  return {
    model: chosenModel,
    reasoningEffort: chosenEffort,
    ...(effortIncompatibleReason && { effectiveEffortUnsupported: true, effortIncompatibleReason }),
    ...(modelFallbackReason && { modelFallbackReason }),
  };
}
