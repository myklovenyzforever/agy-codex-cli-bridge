// Both transports validate the caller's fields against the live CDP target before dispatch.
function only(object, keys) {
  return object !== null && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).every((key) => keys.includes(key));
}

export function allowsCapsuleRequest({ windowId, conversationId, project }, method, path, query, body) {
  if (method === 'GET') {
    return path === '/api/state' && only(query, ['conversationId', 'windowId']) && only(body, [])
      && (!Object.hasOwn(query, 'windowId') || query.windowId === windowId)
      && (!Object.hasOwn(query, 'conversationId') || query.conversationId === conversationId);
  }
  if (method !== 'POST' || !only(query, []) || !body || typeof body !== 'object') return false;
  if (Object.hasOwn(body, 'conversationId') && body.conversationId !== conversationId) return false;
  if (Object.hasOwn(body, 'windowId') && body.windowId !== windowId) return false;
  if (path === '/api/refresh') return only(body, ['conversationId']);
  if (path === '/api/capsule/visibility') {
    return only(body, ['windowId', 'conversationId', 'capsuleVisible']) && typeof body.capsuleVisible === 'boolean'
      && (conversationId ? body.conversationId === conversationId : body.windowId === windowId);
  }
  if (path !== '/api/access') return false;
  if (!conversationId) {
    return only(body, ['windowId', 'project', 'pendingNewConversation', 'enabled'])
      && body.windowId === windowId && body.pendingNewConversation === true && typeof body.enabled === 'boolean'
      && (!Object.hasOwn(body, 'project') || (typeof body.project === 'string' && body.project === project));
  }
  if (body.conversationId !== conversationId) return false;
  if (body.claimPendingNew === true) {
    return only(body, ['windowId', 'conversationId', 'claimPendingNew']) && body.windowId === windowId;
  }
  return only(body, ['conversationId', 'enabled']) && typeof body.enabled === 'boolean';
}

function pick(source, keys) {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

// Both transports project only fields used by the capsule, including in click acknowledgements.
export function capsuleState(hub, win, { settings, conv, active, configDefaults, quota }) {
  const cid = win.conversationId;
  const effective = hub.resolveEffectiveParams({ conversationId: cid });
  const access = hub.getConversationAccess(cid, { fallbackToActive: false });
  const last = conv?.lastResult;
  const latest = last?.status === 'failed' && Date.now() - Date.parse(last.finishedAt) < 30_000
    && (!last.windowId || hub.getJobWindowId(last) === win.windowId);
  const draftState = hub.getDraftState(win.windowId);
  const draft = draftState.pendingNewAccess[win.windowId];
  const quotaWindow = (part) => part && pick(part, ['remainingPercent', 'windowHours', 'resetsAt']);
  return {
    ...hub.windowView(win),
    settings: pick(settings, ['defaultModel', 'defaultReasoningEffort', 'defaultCodexEnabled', 'enableWindowOverlay', 'capsuleDockMode', 'uiTheme']),
    conversationStates: conv ? { [cid]: {
      ...pick(conv, ['conversationId', 'updatedAt', 'capsuleVisible']), enabled: access.enabled,
      effectiveCapsuleVisible: conv.capsuleVisible ?? (settings.enableWindowOverlay && settings.capsuleDockMode !== 'sidebar'),
      effectiveModel: effective.model, effectiveReasoningEffort: effective.reasoningEffort,
      agentAutoModel: effective.agentAutoModel, agentAutoReasoningEffort: effective.agentAutoReasoningEffort,
    } } : {},
    pendingNewAccess: draft ? { [win.windowId]: pick(draft, ['enabled', 'project']) } : {},
    pendingNewAccessRevision: draftState.pendingNewAccessRevision,
    configDefaults: pick(configDefaults || {}, ['model', 'model_reasoning_effort']),
    codexAccess: access,
    effectiveDefaults: effective,
    quota: quota && { ...pick(quota, ['ordinaryUsageAllowed', 'fetchedAt']), primary: quotaWindow(quota.primary), secondary: quotaWindow(quota.secondary) },
    activeJobs: active ? [{ ...pick(active, ['conversationId', 'model', 'reasoningEffort', 'phase', 'durationMs', 'startedAt', 'lastStep']),
      speed: active.speed && pick(active.speed, ['estimated', 'streamTps', 'currentTps', 'avgTps']) }] : [],
    history: latest ? [{ conversationId: cid, ...pick(last, ['status', 'finishedAt']) }] : [],
  };
}
