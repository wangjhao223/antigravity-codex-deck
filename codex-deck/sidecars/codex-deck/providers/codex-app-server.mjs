import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { buildCodexEnv, probeCodexVersion } from './codex-env.mjs';
import { prepareRuntimeModelCatalogOverlay } from './model-catalog-sync.mjs';
import {
  createEvent,
  formatCommand,
  mapFileChangeKind,
  mapPermissionMode,
  normalizeTokenUsage,
} from './interface.mjs';

function extractItemText(item) {
  if (!item || typeof item !== 'object') {
    return '';
  }
  if (typeof item.text === 'string') {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('');
  }
  if (Array.isArray(item.summary)) {
    return item.summary
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('\n');
  }
  return '';
}

function ensureNormCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    return {
      streamedItemIds: new Set(),
      streamedReasoningIds: new Set(),
      commandOutputIds: new Set(),
      compactionCompleted: false,
    };
  }
  if (!(ctx.streamedItemIds instanceof Set)) {
    ctx.streamedItemIds = new Set();
  }
  if (!(ctx.streamedReasoningIds instanceof Set)) {
    ctx.streamedReasoningIds = new Set();
  }
  if (!(ctx.commandOutputIds instanceof Set)) {
    ctx.commandOutputIds = new Set();
  }
  if (typeof ctx.compactionCompleted !== 'boolean') {
    ctx.compactionCompleted = false;
  }
  return ctx;
}

function formatStartedToolStatus(item) {
  const type = item?.type;
  if (!type || type === 'userMessage' || type === 'agentMessage' || type === 'reasoning') {
    return null;
  }
  switch (type) {
    case 'mcpToolCall': {
      const target = [item.server, item.tool].filter(Boolean).join('/');
      return target ? `MCP tool: ${target}` : 'MCP tool call started';
    }
    case 'webSearch':
      return item.query ? `Web search: ${item.query}` : 'Web search started';
    case 'fileChange':
      return 'Applying file changes...';
    case 'collabAgentToolCall':
      return item.tool ? `Subagent tool: ${item.tool}` : 'Subagent tool started';
    case 'imageView':
      return item.path ? `Viewing image: ${item.path}` : 'Viewing image';
    case 'contextCompaction':
      return 'Compacting conversation context...';
    case 'plan':
      return 'Updating plan...';
    default:
      return `Tool started: ${type}`;
  }
}

function buildSubagentEventPayload(item, phase) {
  if (!item || typeof item !== 'object') return null;
  if (item.type === 'collabAgentToolCall') {
    const rawStatus = String(item.status || (phase === 'completed' ? 'completed' : 'inProgress'));
    return {
      callId: item.id || randomUUID(),
      kind: 'collab',
      tool: item.tool || 'subagent',
      status: rawStatus,
      model: item.model || null,
      reasoningEffort: item.reasoningEffort || null,
      prompt: item.prompt || '',
      receiverThreadIds: Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [],
      agentsStates: item.agentsStates && typeof item.agentsStates === 'object' ? item.agentsStates : {},
    };
  }
  if (item.type === 'subAgentActivity') {
    return {
      callId: item.id || item.agentThreadId || randomUUID(),
      kind: item.kind || 'activity',
      tool: 'subAgentActivity',
      status: phase === 'completed' ? 'completed' : 'running',
      agentPath: item.agentPath || '',
      agentThreadId: item.agentThreadId || '',
      model: item.model || null,
      reasoningEffort: item.reasoningEffort || null,
      prompt: '',
      receiverThreadIds: item.agentThreadId ? [item.agentThreadId] : [],
      agentsStates: {},
    };
  }
  return null;
}

function mapTurnStatus(status, hasError) {
  switch (String(status || '').toLowerCase()) {
    case 'completed':
      return 'completed';
    case 'interrupted':
    case 'aborted':
    case 'cancelled':
    case 'canceled':
      return 'aborted';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return hasError ? 'failed' : 'completed';
  }
}

export function formatAppServerError(errObj, fallbackMsg = '') {
  if (typeof errObj === 'string') {
    return errObj.trim() || fallbackMsg;
  }
  if (errObj && typeof errObj === 'object') {
    const message = typeof errObj.message === 'string' ? errObj.message.trim() : '';
    const details = typeof errObj.additionalDetails === 'string' ? errObj.additionalDetails.trim() : '';
    if (message && details && !message.includes(details)) {
      return `${message}\n${details}`;
    }
    return message || details || fallbackMsg;
  }
  return fallbackMsg;
}

/**
 * Pure mapper from codex app-server JSON-RPC notifications into normalized Codex Deck events.
 * @param {{ method?: string, params?: Record<string, any> }} msg
 * @param {Record<string, any>} [ctx]
 */
export function normalizeAppServerNotification(msg, ctx = {}) {
  const state = ensureNormCtx(ctx);
  const method = msg?.method;
  const params = msg?.params ?? {};
  const events = [];

  if (!method || typeof method !== 'string') {
    return { events };
  }

  switch (method) {
    case 'turn/started': {
      const providerTurnId = params.turn?.id || params.turnId || undefined;
      return providerTurnId ? { events, providerTurnId } : { events };
    }

    case 'item/reasoning/summaryPartAdded': {
      if (params.itemId) {
        state.streamedReasoningIds.add(params.itemId);
      }
      if (typeof params.summaryIndex === 'number' && params.summaryIndex > 0) {
        events.push(createEvent('thinking_delta', { text: '\n\n' }));
      }
      return { events };
    }

    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta': {
      if (params.itemId) {
        state.streamedReasoningIds.add(params.itemId);
      }
      const text = params.delta ?? params.text ?? '';
      if (typeof text === 'string' && text.length > 0) {
        events.push(createEvent('thinking_delta', { text }));
      }
      return { events };
    }

    case 'item/agentMessage/delta': {
      if (params.itemId) {
        state.streamedItemIds.add(params.itemId);
      }
      const text = params.delta ?? params.text ?? '';
      if (typeof text === 'string' && text.length > 0) {
        events.push(createEvent('text_delta', { text }));
      }
      return { events };
    }

    case 'item/started': {
      const item = params.item;
      if (!item || typeof item !== 'object') {
        return { events };
      }
      if (item.type === 'commandExecution') {
        const callId = item.callId || item.id || params.itemId || randomUUID();
        const command = formatCommand(item.command ?? item.cmd);
        const payload = { callId, command };
        if (item.cwd) {
          payload.cwd = item.cwd;
        }
        events.push(createEvent('command_start', payload));
      } else if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        const subPayload = buildSubagentEventPayload(item, 'started');
        if (subPayload) {
          events.push(createEvent('subagent_update', subPayload));
        }
        const statusMsg = formatStartedToolStatus(item);
        if (statusMsg) {
          events.push(createEvent('status', { message: statusMsg }));
        }
      } else if (item.type === 'contextCompaction') {
        const itemId = item.id || params.itemId || undefined;
        events.push(
          createEvent('compaction_start', {
            ...(itemId ? { itemId } : {}),
            trigger: 'auto',
          })
        );
      } else {
        const statusMsg = formatStartedToolStatus(item);
        if (statusMsg) {
          events.push(createEvent('status', { message: statusMsg }));
        }
      }
      return { events };
    }

    case 'item/commandExecution/outputDelta': {
      const callId = params.callId || params.itemId || '';
      const chunk = params.delta ?? params.chunk ?? '';
      if (callId) {
        state.commandOutputIds.add(callId);
      }
      if (typeof chunk === 'string' && chunk.length > 0) {
        events.push(createEvent('command_output', { callId, chunk }));
      }
      return { events };
    }

    case 'item/completed': {
      const item = params.item;
      if (!item || typeof item !== 'object') {
        return { events };
      }
      if (item.type === 'commandExecution') {
        const callId = item.callId || item.id || params.itemId || '';
        const aggregated = item.aggregatedOutput ?? item.output;
        if (
          callId &&
          !state.commandOutputIds.has(callId) &&
          typeof aggregated === 'string' &&
          aggregated.length > 0
        ) {
          events.push(createEvent('command_output', { callId, chunk: aggregated }));
        }
        const exitCode =
          typeof item.exitCode === 'number'
            ? item.exitCode
            : item.status === 'failed' || item.status === 'declined'
              ? 1
              : 0;
        events.push(createEvent('command_end', { callId, exitCode }));
      } else if (item.type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        for (const change of changes) {
          if (!change || typeof change !== 'object') {
            continue;
          }
          const path = change.path || change.kind?.move_path || '';
          const payload = {
            path,
            kind: mapFileChangeKind(change.kind),
          };
          if (typeof change.diff === 'string') {
            payload.diff = change.diff;
          }
          events.push(createEvent('file_change', payload));
        }
      } else if (item.type === 'agentMessage') {
        const itemId = item.id || params.itemId;
        if (!itemId || !state.streamedItemIds.has(itemId)) {
          const text = extractItemText(item);
          if (text) {
            events.push(createEvent('text_delta', { text }));
          }
        }
        if (Array.isArray(item.questions) && item.questions.length > 0) {
          const normalizedQuestions = item.questions
            .filter((q) => q && typeof q === 'object' && typeof q.title === 'string' && q.title.trim())
            .map((q) => ({
              title: q.title.trim(),
              options: Array.isArray(q.options)
                ? q.options.filter((opt) => typeof opt === 'string' && opt.trim()).map((opt) => opt.trim())
                : null,
            }));
          if (normalizedQuestions.length > 0) {
            events.push(createEvent('agent_questions', { questions: normalizedQuestions }));
          }
        }
      } else if (item.type === 'reasoning') {
        const itemId = item.id || params.itemId;
        if (!itemId || !state.streamedReasoningIds.has(itemId)) {
          const text = extractItemText(item);
          if (text) {
            events.push(createEvent('thinking_delta', { text }));
          }
        }
      } else if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        const subPayload = buildSubagentEventPayload(item, 'completed');
        if (subPayload) {
          events.push(createEvent('subagent_update', subPayload));
        }
      } else if (item.type === 'contextCompaction') {
        state.compactionCompleted = true;
        const itemId = item.id || params.itemId || undefined;
        const error = formatAppServerError(item.error, '') || undefined;
        const failed = item.status === 'failed' || Boolean(error);
        const status = failed ? 'failed' : 'completed';
        events.push(
          createEvent('compaction_end', {
            ...(itemId ? { itemId } : {}),
            status,
            ...(error ? { error } : {}),
          })
        );
        return {
          events,
          compactionDone: {
            status,
            ...(error ? { error } : {}),
          },
        };
      } else if (item.error) {
        const errMsg = formatAppServerError(item.error, '');
        if (errMsg) {
          events.push(createEvent('status', { message: errMsg }));
        }
      }
      return { events };
    }

    case 'turn/plan/updated': {
      const rawPlan = Array.isArray(params.plan) ? params.plan : [];
      const steps = rawPlan
        .filter((s) => s && typeof s === 'object' && typeof s.step === 'string')
        .map((s) => ({
          step: s.step,
          status: String(s.status || 'pending'),
        }));
      events.push(
        createEvent('plan_update', {
          explanation: typeof params.explanation === 'string' ? params.explanation : '',
          steps,
        })
      );
      return { events };
    }

    case 'thread/tokenUsage/updated': {
      const raw =
        params.tokenUsage?.total ?? params.tokenUsage?.last ?? params.tokenUsage ?? params.usage;
      const usage = normalizeTokenUsage(raw);
      if (usage) {
        const cw = params.tokenUsage?.modelContextWindow;
        if (typeof cw === 'number' && cw > 0) {
          usage.contextWindow = cw;
        }
        const lastTotal = params.tokenUsage?.last?.totalTokens;
        if (typeof lastTotal === 'number' && lastTotal >= 0) {
          usage.lastTotalTokens = lastTotal;
        }
        if (params.tokenUsage?.total) {
          usage.isCumulative = true;
        }
        const lastUsage = normalizeTokenUsage(params.tokenUsage?.last);
        if (lastUsage) {
          usage.lastInputTokens = lastUsage.inputTokens;
          usage.lastOutputTokens = lastUsage.outputTokens;
          usage.lastCachedTokens = lastUsage.cachedTokens;
        }
      }
      return usage ? { events, usage } : { events };
    }

    case 'thread/compacted': {
      if (!state.compactionCompleted) {
        state.compactionCompleted = true;
        events.push(createEvent('compaction_end', { status: 'completed', legacy: true }));
      }
      return { events, compactionDone: { status: 'completed' } };
    }

    case 'error': {
      const errMsg = formatAppServerError(params.error, params.message || 'Unknown app-server error');
      if (params.willRetry) {
        events.push(createEvent('status', { message: `Retrying: ${errMsg}` }));
        return { events };
      }
      return { events, error: errMsg };
    }

    case 'turn/completed': {
      const turn = params.turn ?? {};
      const errMsg = formatAppServerError(turn.error, '') || undefined;
      const status = mapTurnStatus(turn.status, Boolean(errMsg));
      const turnDone = errMsg ? { status, error: errMsg } : { status };
      const result = { events, turnDone };
      if (turn.id) {
        result.providerTurnId = turn.id;
      }
      return result;
    }

    default:
      return { events };
  }
}

/**
 * Pure mapper from codex app-server JSON-RPC approval requests into normalized approval payloads.
 * @param {{ id?: string | number, method?: string, params?: Record<string, any> }} msg
 */
export function normalizeAppServerRequest(msg) {
  const method = msg?.method;
  const params = msg?.params ?? {};
  if (!method || typeof method !== 'string') {
    return null;
  }

  const approvalId = params.approvalId
    ? String(params.approvalId)
    : msg.id !== undefined && msg.id !== null
      ? String(msg.id)
      : params.callId
        ? String(params.callId)
        : randomUUID();
  const threadId = String(params.threadId ?? params.conversationId ?? '');
  const turnId = String(params.turnId ?? params.callId ?? '');

  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const net = params.networkApprovalContext;
      const kind = net ? 'network' : 'command';
      const cmd = formatCommand(params.command);
      let summary;
      if (net) {
        const target = [net.protocol || 'network', net.host].filter(Boolean).join(': ');
        summary = cmd ? `Allow network (${target}) for: ${cmd}` : `Allow network (${target})`;
      } else {
        summary = cmd
          ? `Run command: ${cmd}`
          : params.reason || 'Command execution approval requested';
      }
      return {
        approvalId,
        threadId,
        turnId,
        kind,
        summary,
        detail: params,
        respondPayload(decision) {
          return { decision: decision === 'allow' ? 'accept' : 'decline' };
        },
      };
    }

    case 'item/fileChange/requestApproval': {
      const summary =
        params.reason ||
        (params.grantRoot
          ? `Allow file changes in ${params.grantRoot}`
          : 'File change approval requested');
      return {
        approvalId,
        threadId,
        turnId,
        kind: 'file_write',
        summary,
        detail: params,
        respondPayload(decision) {
          return { decision: decision === 'allow' ? 'accept' : 'decline' };
        },
      };
    }

    case 'item/permissions/requestApproval': {
      const perms = params.permissions ?? {};
      const hasNetwork = Boolean(perms.network);
      const hasFs = Boolean(perms.fileSystem);
      const kind = hasNetwork && !hasFs ? 'network' : 'file_write';
      const summary =
        params.reason ||
        (kind === 'network' ? 'Network permission requested' : 'File system permission requested');
      return {
        approvalId,
        threadId,
        turnId,
        kind,
        summary,
        detail: params,
        respondPayload(decision) {
          return {
            permissions: decision === 'allow' ? perms : {},
            scope: 'turn',
          };
        },
      };
    }

    case 'execCommandApproval': {
      const cmd = formatCommand(params.command);
      const summary = cmd
        ? `Run command: ${cmd}`
        : params.reason || 'Command execution approval requested';
      return {
        approvalId,
        threadId,
        turnId,
        kind: 'command',
        summary,
        detail: params,
        respondPayload(decision) {
          return { decision: decision === 'allow' ? 'approved' : 'denied' };
        },
      };
    }

    case 'applyPatchApproval': {
      const summary = params.reason || 'Patch approval requested';
      return {
        approvalId,
        threadId,
        turnId,
        kind: 'file_write',
        summary,
        detail: params,
        respondPayload(decision) {
          return { decision: decision === 'allow' ? 'approved' : 'denied' };
        },
      };
    }

    case 'item/tool/requestUserInput': {
      const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
      const questions = rawQuestions
        .filter((q) => q && typeof q === 'object')
        .map((q, idx) => ({
          id: String(q.id || `q-${idx + 1}`),
          header: typeof q.header === 'string' ? q.header : '',
          question: typeof q.question === 'string' ? q.question : '',
          isOther: Boolean(q.isOther),
          isSecret: Boolean(q.isSecret),
          options: Array.isArray(q.options)
            ? q.options
                .filter((opt) => opt && typeof opt === 'object' && typeof opt.label === 'string')
                .map((opt) => ({
                  label: opt.label,
                  description: typeof opt.description === 'string' ? opt.description : '',
                }))
            : null,
        }));
      const firstQ = questions[0];
      const summary =
        questions.length > 1
          ? `${firstQ?.header || firstQ?.question || 'Codex 提问'}（共 ${questions.length} 题）`
          : firstQ?.header || firstQ?.question || 'Codex 需要你的回答';
      return {
        approvalId,
        threadId,
        turnId,
        kind: 'user_input',
        summary,
        detail: {
          itemId: params.itemId ? String(params.itemId) : '',
          isBlocking: params.isBlocking !== false,
          autoResolutionMs:
            typeof params.autoResolutionMs === 'number' ? params.autoResolutionMs : null,
          questions,
        },
        respondPayload(decision, responsePayload) {
          if (decision !== 'allow') {
            return { answers: {} };
          }
          const incoming = responsePayload?.answers;
          const outAnswers = {};
          if (incoming && typeof incoming === 'object') {
            for (const q of questions) {
              const rawVal = incoming[q.id];
              if (rawVal === undefined || rawVal === null) continue;
              if (Array.isArray(rawVal)) {
                const list = rawVal.map((v) => String(v)).filter((v) => v.length > 0);
                if (list.length > 0) outAnswers[q.id] = { answers: list };
              } else if (typeof rawVal === 'object' && Array.isArray(rawVal.answers)) {
                const list = rawVal.answers.map((v) => String(v)).filter((v) => v.length > 0);
                if (list.length > 0) outAnswers[q.id] = { answers: list };
              } else {
                const text = String(rawVal);
                if (text.length > 0) outAnswers[q.id] = { answers: [text] };
              }
            }
            for (const [k, rawVal] of Object.entries(incoming)) {
              if (outAnswers[k] !== undefined || rawVal === undefined || rawVal === null) continue;
              if (Array.isArray(rawVal)) {
                const list = rawVal.map((v) => String(v)).filter((v) => v.length > 0);
                if (list.length > 0) outAnswers[k] = { answers: list };
              } else if (typeof rawVal === 'object' && Array.isArray(rawVal.answers)) {
                const list = rawVal.answers.map((v) => String(v)).filter((v) => v.length > 0);
                if (list.length > 0) outAnswers[k] = { answers: list };
              } else {
                const text = String(rawVal);
                if (text.length > 0) outAnswers[k] = { answers: [text] };
              }
            }
          }
          return { answers: outAnswers };
        },
      };
    }

    case 'mcpServer/elicitation/request': {
      const serverName = typeof params.serverName === 'string' && params.serverName ? params.serverName : 'MCP';
      const message = typeof params.message === 'string' && params.message ? params.message : '需要补充信息';
      return {
        approvalId,
        threadId,
        turnId,
        kind: 'elicitation',
        summary: `${serverName}: ${message}`,
        detail: {
          serverName,
          mode: params.mode || 'form',
          message,
          requestedSchema: params.requestedSchema ?? null,
          url: typeof params.url === 'string' ? params.url : null,
          elicitationId: typeof params.elicitationId === 'string' ? params.elicitationId : null,
        },
        respondPayload(decision, responsePayload) {
          if (decision !== 'allow') {
            return { action: 'decline', content: null, _meta: null };
          }
          const content =
            responsePayload && typeof responsePayload === 'object' && 'content' in responsePayload
              ? responsePayload.content
              : null;
          return {
            action: 'accept',
            content: content !== undefined ? content : null,
            _meta: null,
          };
        },
      };
    }

    default:
      return null;
  }
}

const VALID_APPROVALS_REVIEWERS = new Set(['user', 'auto_review', 'guardian_subagent']);

function normalizeServiceTierOption(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeApprovalsReviewerOption(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return VALID_APPROVALS_REVIEWERS.has(trimmed) ? trimmed : null;
}

function sanitizeCliConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const features = {};
  if (raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features)) {
    for (const [k, v] of Object.entries(raw.features)) {
      if (typeof v === 'boolean') {
        features[k] = v;
      }
    }
  }
  const approvalPolicy =
    typeof raw.approval_policy === 'string'
      ? raw.approval_policy
      : raw.approval_policy && typeof raw.approval_policy === 'object'
        ? raw.approval_policy
        : null;
  return {
    model: typeof raw.model === 'string' ? raw.model : null,
    modelProvider: typeof raw.model_provider === 'string' ? raw.model_provider : null,
    modelReasoningEffort: typeof raw.model_reasoning_effort === 'string' ? raw.model_reasoning_effort : null,
    modelReasoningSummary: typeof raw.model_reasoning_summary === 'string' ? raw.model_reasoning_summary : null,
    serviceTier: typeof raw.service_tier === 'string' ? raw.service_tier : null,
    approvalPolicy,
    approvalsReviewer: typeof raw.approvals_reviewer === 'string' ? raw.approvals_reviewer : null,
    sandboxMode: typeof raw.sandbox_mode === 'string' ? raw.sandbox_mode : null,
    webSearch: typeof raw.web_search === 'string' ? raw.web_search : null,
    planModeReasoningEffort:
      typeof raw.plan_mode_reasoning_effort === 'string' ? raw.plan_mode_reasoning_effort : null,
    features,
  };
}

function unwrapGoalResponse(res) {
  if (!res || typeof res !== 'object') {
    return null;
  }
  if ('goal' in res) {
    return res.goal && typeof res.goal === 'object' ? res.goal : null;
  }
  if (
    typeof res.objective === 'string' ||
    typeof res.status === 'string' ||
    typeof res.id === 'string'
  ) {
    return res;
  }
  return null;
}

export function normalizeModelRecord(raw) {
  const id = raw?.id ?? raw?.model ?? '';
  const model = raw?.model ?? raw?.id ?? '';
  const rawEfforts = Array.isArray(raw?.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
    : [];
  const reasoningEffortOptions = rawEfforts
    .map((entry) => {
      if (typeof entry === 'string') {
        return entry ? { effort: entry, description: '' } : null;
      }
      if (entry && typeof entry === 'object' && typeof entry.reasoningEffort === 'string' && entry.reasoningEffort) {
        return {
          effort: entry.reasoningEffort,
          description: typeof entry.description === 'string' ? entry.description : '',
        };
      }
      return null;
    })
    .filter(Boolean);
  const supportedReasoningEfforts = reasoningEffortOptions.map((opt) => opt.effort);

  const rawServiceTiers = Array.isArray(raw?.serviceTiers) ? raw.serviceTiers : [];
  const serviceTiers = rawServiceTiers
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const tierId = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!tierId) return null;
      return {
        id: tierId,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : tierId,
        description: typeof entry.description === 'string' ? entry.description : '',
      };
    })
    .filter(Boolean);

  const defaultServiceTier =
    typeof raw?.defaultServiceTier === 'string' && raw.defaultServiceTier.trim()
      ? raw.defaultServiceTier.trim()
      : null;

  const additionalSpeedTiers = Array.isArray(raw?.additionalSpeedTiers)
    ? raw.additionalSpeedTiers.filter((t) => typeof t === 'string' && t.length > 0)
    : [];

  const multiAgentVersion =
    typeof raw?.multiAgentVersion === 'string' && raw.multiAgentVersion.trim()
      ? raw.multiAgentVersion.trim()
      : null;

  return {
    id,
    model,
    displayName: raw?.displayName || model || id,
    description: raw?.description || '',
    isDefault: Boolean(raw?.isDefault),
    defaultReasoningEffort: raw?.defaultReasoningEffort || '',
    supportedReasoningEfforts,
    reasoningEffortOptions,
    serviceTiers,
    defaultServiceTier,
    additionalSpeedTiers,
    multiAgentVersion,
  };
}

export class CodexAppServerAdapter {
  /**
   * @param {object} [options]
   * @param {string | null} [options.binPath]
   * @param {Record<string, string | undefined>} [options.env]
   * @param {string | null} [options.dataDir]
   * @param {number} [options.rpcTimeoutMs]
   * @param {number} [options.initTimeoutMs]
   * @param {number} [options.compactionGraceMs]
   * @param {number} [options.compactionTimeoutMs]
   */
  constructor({
    binPath = null,
    env = process.env,
    dataDir = null,
    rpcTimeoutMs = 30000,
    initTimeoutMs = 10000,
    compactionGraceMs = 600,
    compactionTimeoutMs = 180000,
  } = {}) {
    this.binPath = binPath;
    this.env = env;
    this.dataDir = dataDir;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.initTimeoutMs = initTimeoutMs;
    this.compactionGraceMs = compactionGraceMs;
    this.compactionTimeoutMs = compactionTimeoutMs;

    this._child = null;
    this._ready = false;
    this._readyPromise = null;
    this._shuttingDown = false;
    this._shutdownPromise = null;
    this._nextRpcId = 1;
    this._stdoutBuffer = '';
    this._stderrTail = '';
    this._pendingRequests = new Map();
    this._activeTurns = new Map();
    this._pendingApprovals = new Map();
    this._loadedThreads = new Set();
    this._pendingAbortTimers = new Set();

    this.userAgent = null;
    this.codexHome = null;
    this._cachedVersion = null;
    this._globalNotificationHandler = null;
  }

  setGlobalNotificationHandler(fn) {
    this._globalNotificationHandler = typeof fn === 'function' ? fn : null;
  }

  async ensureReady() {
    if (this._shuttingDown) {
      throw new Error('CodexAppServerAdapter is shutting down');
    }
    if (this._ready && this._child && this._child.exitCode === null) {
      return;
    }
    if (this._readyPromise) {
      return this._readyPromise;
    }
    if (!this.binPath) {
      throw new Error('Codex binary not found');
    }

    this._readyPromise = this._spawnAndHandshake().catch((err) => {
      this._readyPromise = null;
      throw err;
    });
    return this._readyPromise;
  }

  async _spawnAndHandshake() {
    const args = [];
    if (this.dataDir) {
      const overlay = await prepareRuntimeModelCatalogOverlay({
        binPath: this.binPath,
        env: this.env,
        dataDir: this.dataDir,
      });
      if (this._shuttingDown) {
        throw new Error('CodexAppServerAdapter is shutting down');
      }
      if (overlay?.overlayPath) {
        args.push('-c', `model_catalog_json=${JSON.stringify(overlay.overlayPath)}`);
      }
    }
    args.push('app-server', '--listen', 'stdio://');

    const child = spawn(this.binPath, args, {
      env: buildCodexEnv(this.env),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this._child = child;
    this._ready = false;
    this._stdoutBuffer = '';
    this._stderrTail = '';

    child.stdin?.on('error', () => {
      // ignore EPIPE on abrupt child close
    });

    child.stdout?.on('data', (chunk) => {
      if (this._child !== child) {
        return;
      }
      this._stdoutBuffer += chunk.toString('utf8');
      this._drainStdoutBuffer();
    });

    child.stderr?.on('data', (chunk) => {
      if (this._child !== child) {
        return;
      }
      this._stderrTail = (this._stderrTail + chunk.toString('utf8')).slice(-8192);
    });

    child.on('error', (err) => {
      this._handleProcessExit(child, err?.message || 'Failed to spawn codex app-server');
    });

    child.on('close', (code, signal) => {
      const detail = this._stderrTail.trim();
      const reason = signal
        ? `codex app-server terminated by signal ${signal}${detail ? `: ${detail}` : ''}`
        : `codex app-server exited with code ${code ?? 'unknown'}${detail ? `: ${detail}` : ''}`;
      this._handleProcessExit(child, reason);
    });

    try {
      const initResult = await this._sendRequest(
        'initialize',
        {
          clientInfo: { name: 'codex-deck', title: 'Codex Deck', version: '0.1.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        this.initTimeoutMs,
      );
      this.userAgent = initResult?.userAgent ?? null;
      this.codexHome = initResult?.codexHome ?? null;
      this._sendNotification('initialized');
      if (this._child !== child || child.exitCode !== null) {
        throw new Error('codex app-server exited during initialization');
      }
      this._ready = true;
    } catch (err) {
      this._killChildForcefully(child);
      this._handleProcessExit(child, err?.message || 'codex app-server handshake failed');
      throw err;
    }
  }

  _drainStdoutBuffer() {
    let newlineIndex = this._stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this._stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
      this._stdoutBuffer = this._stdoutBuffer.slice(newlineIndex + 1);
      const trimmed = rawLine.trim();
      if (trimmed) {
        this._handleIncomingLine(trimmed);
      }
      newlineIndex = this._stdoutBuffer.indexOf('\n');
    }
  }

  _handleIncomingLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      this._handleRpcResponse(msg);
    } else if (hasId && hasMethod) {
      this._handleServerRequest(msg);
    } else if (hasMethod) {
      this._handleNotification(msg);
    }
  }

  _handleRpcResponse(msg) {
    const pending = this._pendingRequests.get(msg.id);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this._pendingRequests.delete(msg.id);

    if (msg.error) {
      const err = new Error(msg.error.message || `JSON-RPC error in ${pending.method}`);
      err.code = msg.error.code;
      err.data = msg.error.data;
      pending.reject(err);
    } else {
      pending.resolve(msg.result);
    }
  }

  _handleServerRequest(msg) {
    const child = this._child;
    const normalized = normalizeAppServerRequest(msg);
    if (!normalized) {
      this._writeMessage(child, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported server request: ${msg.method}` },
      });
      return;
    }

    let approvalId = normalized.approvalId;
    if (this._pendingApprovals.has(approvalId)) {
      approvalId = `${approvalId}-${randomUUID().slice(0, 8)}`;
    }

    const turnCtx = this._activeTurns.get(normalized.threadId);
    if (!turnCtx || turnCtx.done || !turnCtx.onApprovalRequest) {
      this._writeMessage(child, {
        jsonrpc: '2.0',
        id: msg.id,
        result: normalized.respondPayload('deny'),
      });
      return;
    }

    this._pendingApprovals.set(approvalId, {
      rpcId: msg.id,
      threadId: normalized.threadId,
      turnId: normalized.turnId,
      request: normalized,
      child,
    });

    turnCtx.onApprovalRequest({
      approvalId,
      threadId: normalized.threadId,
      turnId: normalized.turnId,
      kind: normalized.kind,
      summary: normalized.summary,
      detail: normalized.detail,
    });
  }

  _handleNotification(msg) {
    if (msg.method === 'thread/goal/updated' || msg.method === 'thread/goal/cleared') {
      try {
        this._globalNotificationHandler?.({
          method: msg.method,
          params: msg.params ?? {},
        });
      } catch {
        // Never allow listener exceptions to break stdout framing.
      }
      return;
    }

    if (msg.method === 'serverRequest/resolved') {
      const reqId = msg.params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const reqIdStr = String(reqId);
        for (const [approvalId, pending] of this._pendingApprovals.entries()) {
          if (String(pending.rpcId) === reqIdStr) {
            this._pendingApprovals.delete(approvalId);
            const turnCtx = this._activeTurns.get(pending.threadId);
            if (turnCtx && !turnCtx.done) {
              turnCtx.onApprovalResolved?.({ approvalId, decision: 'external' });
            }
            break;
          }
        }
      }
      return;
    }

    const threadId = msg.params?.threadId;
    if (!threadId) {
      return;
    }
    const turnCtx = this._activeTurns.get(threadId);
    if (!turnCtx || turnCtx.done) {
      if (msg.method === 'thread/tokenUsage/updated') {
        const normGlobal = normalizeAppServerNotification(msg, ensureNormCtx({}));
        if (normGlobal.usage) {
          try {
            this._globalNotificationHandler?.({
              method: 'thread/tokenUsage/updated',
              params: { threadId, usage: normGlobal.usage },
            });
          } catch {
            // Never allow listener exceptions to break stdout framing.
          }
        }
      }
      return;
    }

    const norm = normalizeAppServerNotification(msg, turnCtx.normCtx);

    if (norm.providerTurnId && norm.providerTurnId !== turnCtx.providerTurnId) {
      turnCtx.providerTurnId = norm.providerTurnId;
      turnCtx.onProviderTurnId?.(norm.providerTurnId);
      if (turnCtx.abortRequested && !turnCtx.interruptSent) {
        turnCtx.interruptSent = true;
        this._sendRequest('turn/interrupt', {
          threadId: turnCtx.providerThreadId,
          turnId: turnCtx.providerTurnId,
        }).catch(() => {});
      }
    }

    for (const ev of norm.events) {
      turnCtx.onEvent?.(ev);
    }

    if (norm.usage) {
      turnCtx.onUsage?.(norm.usage);
    }

    if (norm.error) {
      turnCtx.lastError = norm.error;
      turnCtx.onError?.(norm.error);
      if (turnCtx.isCompaction && !turnCtx.done && !turnCtx.compactionGraceTimer) {
        const errMsg = norm.error;
        turnCtx.compactionGraceTimer = setTimeout(() => {
          this._finalizeTurn(turnCtx, { status: 'failed', error: errMsg });
        }, Math.min(400, this.compactionGraceMs));
        turnCtx.compactionGraceTimer.unref?.();
      }
    }

    if (
      norm.compactionDone &&
      turnCtx.isCompaction &&
      !turnCtx.done &&
      !turnCtx.compactionGraceTimer
    ) {
      const donePayload = norm.compactionDone;
      turnCtx.compactionGraceTimer = setTimeout(() => {
        this._finalizeTurn(turnCtx, donePayload);
      }, this.compactionGraceMs);
      turnCtx.compactionGraceTimer.unref?.();
    }

    if (norm.turnDone) {
      if (
        turnCtx.providerTurnId &&
        norm.providerTurnId &&
        norm.providerTurnId !== turnCtx.providerTurnId
      ) {
        return;
      }
      const turnError =
        norm.turnDone.error ??
        (norm.turnDone.status === 'failed' ? turnCtx.lastError || undefined : undefined);
      this._finalizeTurn(turnCtx, {
        status: norm.turnDone.status,
        ...(turnError ? { error: turnError } : {}),
      });
    }
  }

  _finalizeTurn(turnCtx, result) {
    if (turnCtx.done) {
      return;
    }
    turnCtx.done = true;
    if (turnCtx.abortFallbackTimer) {
      clearTimeout(turnCtx.abortFallbackTimer);
      this._pendingAbortTimers.delete(turnCtx.abortFallbackTimer);
      turnCtx.abortFallbackTimer = null;
    }
    if (turnCtx.compactionGraceTimer) {
      clearTimeout(turnCtx.compactionGraceTimer);
      turnCtx.compactionGraceTimer = null;
    }
    if (turnCtx.compactionTimeoutTimer) {
      clearTimeout(turnCtx.compactionTimeoutTimer);
      turnCtx.compactionTimeoutTimer = null;
    }
    if (this._activeTurns.get(turnCtx.providerThreadId) === turnCtx) {
      this._activeTurns.delete(turnCtx.providerThreadId);
    }
    for (const [approvalId, pending] of this._pendingApprovals.entries()) {
      if (pending.threadId === turnCtx.providerThreadId) {
        this._pendingApprovals.delete(approvalId);
      }
    }
    turnCtx.onDone?.(result);
  }

  _handleProcessExit(child, reason) {
    if (this._child !== child) {
      return;
    }
    this._child = null;
    this._ready = false;
    this._readyPromise = null;
    this._stdoutBuffer = '';

    for (const [id, pending] of this._pendingRequests.entries()) {
      clearTimeout(pending.timer);
      this._pendingRequests.delete(id);
      pending.reject(new Error(reason));
    }

    this._pendingApprovals.clear();
    this._loadedThreads.clear();

    const activeSnapshot = Array.from(this._activeTurns.values());
    this._activeTurns.clear();
    for (const turnCtx of activeSnapshot) {
      const status = turnCtx.abortRequested || this._shuttingDown ? 'aborted' : 'failed';
      this._finalizeTurn(turnCtx, {
        status,
        ...(status === 'failed' ? { error: turnCtx.lastError || reason } : {}),
      });
    }
  }

  _writeMessage(child, payload) {
    if (!child || !child.stdin || child.stdin.destroyed || child.exitCode !== null) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  _sendNotification(method, params) {
    const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    this._writeMessage(this._child, payload);
  }

  _sendRequest(method, params, timeoutMs = this.rpcTimeoutMs) {
    const child = this._child;
    if (!child || child.exitCode !== null) {
      return Promise.reject(new Error(`Cannot send ${method}: codex app-server is not running`));
    }

    const id = this._nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRequests.delete(id);
        reject(new Error(`RPC timeout calling ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this._pendingRequests.set(id, { resolve, reject, timer, method });
      const written = this._writeMessage(child, { jsonrpc: '2.0', id, method, params });
      if (!written) {
        clearTimeout(timer);
        this._pendingRequests.delete(id);
        reject(new Error(`Failed to write JSON-RPC request ${method}`));
      }
    });
  }

  _killChildForcefully(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 2000);
    killTimer.unref?.();
  }

  async _getVersion() {
    if (this._cachedVersion) {
      return this._cachedVersion;
    }
    if (!this.binPath) {
      return null;
    }
    const probe = await probeCodexVersion(this.binPath, this.env);
    if (probe.ok && probe.version) {
      this._cachedVersion = probe.version;
    }
    return this._cachedVersion;
  }

  async getStatus() {
    if (!this.binPath) {
      return {
        available: false,
        mode: 'app-server',
        binPath: null,
        version: null,
        codexHome: null,
        needsLogin: false,
        supportsApprovals: true,
        supportsSteer: true,
        error: 'Codex binary not found',
      };
    }

    const versionPromise = this._getVersion();
    try {
      await this.ensureReady();
      const [version, accountRes] = await Promise.all([
        versionPromise,
        this._sendRequest('account/read', { refreshToken: false }),
      ]);
      const requiresOpenaiAuth = Boolean(accountRes?.requiresOpenaiAuth);
      const account = accountRes?.account ?? null;
      const needsLogin = Boolean(requiresOpenaiAuth && !account);

      return {
        available: true,
        mode: 'app-server',
        binPath: this.binPath,
        version,
        codexHome: this.codexHome,
        needsLogin,
        account,
        requiresOpenaiAuth,
        supportsApprovals: true,
        supportsSteer: true,
        error: null,
      };
    } catch (err) {
      const version = await versionPromise.catch(() => null);
      return {
        available: false,
        mode: 'app-server',
        binPath: this.binPath,
        version,
        codexHome: this.codexHome,
        needsLogin: false,
        supportsApprovals: true,
        supportsSteer: true,
        error: err?.message || String(err),
      };
    }
  }

  async listModels() {
    await this.ensureReady();
    const models = [];
    let cursor = undefined;
    for (let page = 0; page < 10; page += 1) {
      const params = cursor ? { includeHidden: false, cursor } : { includeHidden: false };
      const res = await this._sendRequest('model/list', params);
      const data = Array.isArray(res?.data) ? res.data : [];
      for (const item of data) {
        models.push(normalizeModelRecord(item));
      }
      if (!res?.nextCursor) {
        break;
      }
      cursor = res.nextCursor;
    }
    return models;
  }

  async listSkills({ cwd = '', forceReload = false } = {}) {
    await this.ensureReady();
    const res = await this._sendRequest('skills/list', {
      ...(cwd ? { cwds: [cwd] } : {}),
      forceReload: Boolean(forceReload),
    });
    const entries = Array.isArray(res?.data) ? res.data : [];
    const seen = new Set();
    const skills = [];
    for (const entry of entries) {
      const list = Array.isArray(entry?.skills) ? entry.skills : [];
      for (const s of list) {
        if (!s || s.enabled === false || !s.name) continue;
        const key = `${s.name}:${s.path || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        skills.push({
          name: s.name,
          description: s.interface?.shortDescription || s.shortDescription || s.description || '',
          path: s.path || '',
          scope: s.scope || 'user',
          pluginId: s.pluginId || null,
        });
      }
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
    return skills;
  }

  async listPlugins() {
    await this.ensureReady();
    const res = await this._sendRequest('plugin/installed', {});
    const marketplaces = Array.isArray(res?.marketplaces) ? res.marketplaces : [];
    const plugins = [];
    for (const mp of marketplaces) {
      const mpName = mp?.interface?.displayName || mp?.name || 'unknown';
      const list = Array.isArray(mp?.plugins) ? mp.plugins : [];
      for (const p of list) {
        if (!p || !p.id) continue;
        plugins.push({
          id: p.id,
          name: p.name || p.id,
          displayName: p.interface?.displayName || p.name || p.id,
          description: p.interface?.shortDescription || p.interface?.longDescription || '',
          version: p.localVersion || p.version || null,
          enabled: Boolean(p.enabled),
          installed: Boolean(p.installed),
          marketplace: mpName,
        });
      }
    }
    plugins.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.displayName.localeCompare(b.displayName));
    return plugins;
  }

  async listMcpServers({ threadId = null } = {}) {
    await this.ensureReady();
    const res = await this._sendRequest('mcpServerStatus/list', {
      ...(threadId ? { threadId } : {}),
    });
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    return list.map((srv) => ({
      name: srv?.name || srv?.serverName || 'unknown',
      authStatus: srv?.authStatus || null,
      toolsCount: Array.isArray(srv?.tools)
        ? srv.tools.length
        : srv?.tools && typeof srv.tools === 'object'
          ? Object.keys(srv.tools).length
          : 0,
      resourcesCount: Array.isArray(srv?.resources) ? srv.resources.length : 0,
    }));
  }

  async _ensureThreadLoaded(providerThreadId, cwd = null) {
    if (!this._loadedThreads.has(providerThreadId)) {
      await this._sendRequest('thread/resume', {
        threadId: providerThreadId,
        cwd: cwd || null,
        excludeTurns: true,
      });
      this._loadedThreads.add(providerThreadId);
    }
  }

  async ensureProviderThread({
    cwd = null,
    model = null,
    permissionMode = 'supervised',
    serviceTier = null,
    approvalsReviewer = null,
  } = {}) {
    await this.ensureReady();
    const { sandboxMode, approvalPolicy } = mapPermissionMode(permissionMode);
    const resolvedModel = model && model !== 'default' ? model : null;
    const resolvedServiceTier = normalizeServiceTierOption(serviceTier);
    const resolvedApprovalsReviewer = normalizeApprovalsReviewerOption(approvalsReviewer);
    const startRes = await this._sendRequest('thread/start', {
      model: resolvedModel,
      cwd: cwd || null,
      approvalPolicy,
      sandbox: sandboxMode,
      ephemeral: false,
      ...(resolvedServiceTier ? { serviceTier: resolvedServiceTier } : {}),
      ...(resolvedApprovalsReviewer ? { approvalsReviewer: resolvedApprovalsReviewer } : {}),
    });
    const providerThreadId = startRes?.thread?.id;
    if (!providerThreadId) {
      throw new Error('codex app-server thread/start did not return thread.id');
    }
    this._loadedThreads.add(providerThreadId);
    return { providerThreadId };
  }

  async _listExperimentalFeatures() {
    const features = [];
    let cursor = undefined;
    for (let page = 0; page < 5; page += 1) {
      const params = cursor ? { limit: 100, cursor } : { limit: 100 };
      const res = await this._sendRequest('experimentalFeature/list', params);
      const data = Array.isArray(res?.data) ? res.data : [];
      for (const item of data) {
        if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name) {
          continue;
        }
        features.push({
          name: item.name,
          stage: typeof item.stage === 'string' ? item.stage : 'unknown',
          enabled: Boolean(item.enabled),
          displayName: typeof item.displayName === 'string' ? item.displayName : null,
          description: typeof item.description === 'string' ? item.description : null,
          announcement: typeof item.announcement === 'string' ? item.announcement : null,
        });
      }
      if (!res?.nextCursor) {
        break;
      }
      cursor = res.nextCursor;
    }
    return features;
  }

  async readCliSettings() {
    await this.ensureReady();
    const [configRes, profilesRes, featuresRes] = await Promise.allSettled([
      this._sendRequest('config/read', { includeLayers: false }),
      this._sendRequest('permissionProfile/list', {}),
      this._listExperimentalFeatures(),
    ]);

    const config =
      configRes.status === 'fulfilled'
        ? sanitizeCliConfig(configRes.value?.config ?? configRes.value)
        : null;

    const rawProfiles =
      profilesRes.status === 'fulfilled' && Array.isArray(profilesRes.value?.data)
        ? profilesRes.value.data
        : [];
    const permissionProfiles = rawProfiles
      .filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.id)
      .map((p) => ({
        id: p.id,
        description: typeof p.description === 'string' ? p.description : null,
        allowed: Boolean(p.allowed),
      }));

    const experimentalFeatures = featuresRes.status === 'fulfilled' ? featuresRes.value : [];

    return {
      config,
      permissionProfiles,
      experimentalFeatures,
      fetchedAt: Date.now(),
    };
  }

  async setExperimentalFeature(name, enabled) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(trimmed)) {
      const err = new Error('Invalid feature name');
      err.statusCode = 400;
      err.code = 'INVALID_FEATURE_NAME';
      throw err;
    }
    if (typeof enabled !== 'boolean') {
      const err = new Error('Feature enabled flag must be a boolean');
      err.statusCode = 400;
      err.code = 'INVALID_FEATURE_ENABLED';
      throw err;
    }
    await this.ensureReady();
    const nextEnabled = Boolean(enabled);
    try {
      await this._sendRequest('config/value/write', {
        keyPath: `features.${trimmed}`,
        value: nextEnabled,
        mergeStrategy: 'replace',
      });
      try {
        await this._sendRequest('experimentalFeature/enablement/set', {
          enablement: { [trimmed]: nextEnabled },
        });
      } catch {
        // Non-fatal: config/value/write is the authoritative persistence path.
      }
      return { ok: true, name: trimmed, enabled: nextEnabled };
    } catch (writeErr) {
      try {
        return await this._sendRequest('experimentalFeature/enablement/set', {
          enablement: { [trimmed]: nextEnabled },
        });
      } catch {
        throw writeErr;
      }
    }
  }

  async getThreadGoal({ providerThreadId, cwd = null } = {}) {
    if (!providerThreadId) {
      return null;
    }
    await this.ensureReady();
    await this._ensureThreadLoaded(providerThreadId, cwd);
    const res = await this._sendRequest('thread/goal/get', { threadId: providerThreadId });
    return unwrapGoalResponse(res);
  }

  async setThreadGoal({ providerThreadId, cwd = null, objective, status, tokenBudget } = {}) {
    if (!providerThreadId) {
      const err = new Error('providerThreadId is required to set a thread goal');
      err.statusCode = 400;
      err.code = 'MISSING_PROVIDER_THREAD_ID';
      throw err;
    }
    await this.ensureReady();
    await this._ensureThreadLoaded(providerThreadId, cwd);
    const params = {
      threadId: providerThreadId,
      origin: 'user',
    };
    if (objective !== undefined) {
      params.objective = objective;
    }
    if (status !== undefined) {
      params.status = status;
    }
    if (tokenBudget !== undefined) {
      params.tokenBudget = tokenBudget;
    }
    const res = await this._sendRequest('thread/goal/set', params);
    return unwrapGoalResponse(res);
  }

  async clearThreadGoal({ providerThreadId, cwd = null } = {}) {
    if (!providerThreadId) {
      const err = new Error('providerThreadId is required to clear a thread goal');
      err.statusCode = 400;
      err.code = 'MISSING_PROVIDER_THREAD_ID';
      throw err;
    }
    await this.ensureReady();
    await this._ensureThreadLoaded(providerThreadId, cwd);
    await this._sendRequest('thread/goal/clear', {
      threadId: providerThreadId,
      origin: 'user',
    });
    return { ok: true };
  }

  async compactThread({
    thread,
    turnId,
    onEvent,
    onProviderTurnId,
    onUsage,
    onDone,
    onError,
  } = {}) {
    await this.ensureReady();
    const providerThreadId = thread?.providerThreadId;
    if (!providerThreadId) {
      const err = new Error('当前对话尚未启动 Codex 会话，无需压缩');
      err.statusCode = 400;
      throw err;
    }
    await this._ensureThreadLoaded(providerThreadId, thread.cwd || null);

    if (this._activeTurns.has(providerThreadId)) {
      const err = new Error('对话正在执行或压缩上下文中，请稍候再试');
      err.statusCode = 409;
      throw err;
    }

    const turnCtx = {
      isCompaction: true,
      threadId: thread.id || null,
      providerThreadId,
      turnId: turnId || randomUUID(),
      providerTurnId: null,
      normCtx: ensureNormCtx({}),
      done: false,
      abortRequested: false,
      interruptSent: false,
      abortFallbackTimer: null,
      compactionGraceTimer: null,
      compactionTimeoutTimer: null,
      lastError: null,
      onEvent,
      onProviderTurnId,
      onUsage,
      onDone,
      onError,
    };

    this._activeTurns.set(providerThreadId, turnCtx);

    try {
      await this._sendRequest('thread/compact/start', { threadId: providerThreadId });
    } catch (err) {
      if (turnCtx.compactionGraceTimer) {
        clearTimeout(turnCtx.compactionGraceTimer);
        turnCtx.compactionGraceTimer = null;
      }
      if (turnCtx.compactionTimeoutTimer) {
        clearTimeout(turnCtx.compactionTimeoutTimer);
        turnCtx.compactionTimeoutTimer = null;
      }
      turnCtx.done = true;
      if (this._activeTurns.get(providerThreadId) === turnCtx) {
        this._activeTurns.delete(providerThreadId);
      }
      throw err;
    }

    if (!turnCtx.done) {
      turnCtx.compactionTimeoutTimer = setTimeout(() => {
        this._finalizeTurn(turnCtx, {
          status: 'failed',
          error: '上下文压缩超时，未收到 Codex 完成通知',
        });
      }, this.compactionTimeoutMs);
      turnCtx.compactionTimeoutTimer.unref?.();
    }

    return {
      ok: true,
      providerThreadId,
      providerTurnId: turnCtx.providerTurnId,
    };
  }

  async _resolveProviderTurnIds(providerThreadId) {
    const res = await this._sendRequest('thread/read', {
      threadId: providerThreadId,
      includeTurns: true,
    });
    const rawTurns = Array.isArray(res?.thread?.turns) ? res.thread.turns : [];
    return rawTurns
      .map((t) => (t && typeof t.id === 'string' ? t.id : ''))
      .filter(Boolean);
  }

  async revertThread({ thread, beforeTurnId = null, turnIndex = null }) {
    await this.ensureReady();
    const providerThreadId = thread?.providerThreadId;
    if (!providerThreadId) {
      const err = new Error('当前对话尚未启动 Codex 会话，无法回退');
      err.statusCode = 400;
      throw err;
    }
    await this._ensureThreadLoaded(providerThreadId, thread.cwd || null);

    let resolvedBeforeTurnId = typeof beforeTurnId === 'string' && beforeTurnId.trim() ? beforeTurnId.trim() : null;
    if (!resolvedBeforeTurnId && typeof turnIndex === 'number' && turnIndex >= 0) {
      const remoteTurnIds = await this._resolveProviderTurnIds(providerThreadId);
      resolvedBeforeTurnId = remoteTurnIds[turnIndex] || null;
    }
    if (!resolvedBeforeTurnId) {
      const err = new Error('无法定位要回退的 Codex 轮次 ID');
      err.statusCode = 400;
      throw err;
    }

    await this._sendRequest('thread/revert', {
      threadId: providerThreadId,
      beforeTurnId: resolvedBeforeTurnId,
    });
    return {
      ok: true,
      providerThreadId,
      beforeTurnId: resolvedBeforeTurnId,
    };
  }

  async forkThread({ thread, lastTurnId = null, turnIndex = null }) {
    await this.ensureReady();
    const providerThreadId = thread?.providerThreadId;
    if (!providerThreadId) {
      const err = new Error('当前对话尚未启动 Codex 会话，无法创建分支');
      err.statusCode = 400;
      throw err;
    }

    let resolvedLastTurnId = typeof lastTurnId === 'string' && lastTurnId.trim() ? lastTurnId.trim() : null;
    if (!resolvedLastTurnId && typeof turnIndex === 'number' && turnIndex >= 0) {
      const remoteTurnIds = await this._resolveProviderTurnIds(providerThreadId);
      resolvedLastTurnId = remoteTurnIds[turnIndex] || null;
    }

    const { sandboxMode, approvalPolicy } = mapPermissionMode(thread.permissionMode);
    const model = thread.model && thread.model !== 'default' ? thread.model : null;
    const forkParams = {
      threadId: providerThreadId,
      ephemeral: false,
      excludeTurns: true,
      cwd: thread.cwd || null,
      model,
      approvalPolicy,
      sandbox: sandboxMode,
      ...(resolvedLastTurnId ? { lastTurnId: resolvedLastTurnId } : {}),
    };
    const res = await this._sendRequest('thread/fork', forkParams);
    const newProviderThreadId = res?.thread?.id;
    if (!newProviderThreadId) {
      throw new Error('codex app-server thread/fork did not return thread.id');
    }
    this._loadedThreads.add(newProviderThreadId);
    return {
      ok: true,
      providerThreadId: newProviderThreadId,
      lastTurnId: resolvedLastTurnId,
    };
  }

  async fuzzyFileSearch({ root, query = '' }) {
    await this.ensureReady();
    if (!root) return [];
    const res = await this._sendRequest('fuzzyFileSearch', {
      query: String(query || ''),
      roots: [root],
      cancellationToken: null,
    });
    const files = Array.isArray(res?.files) ? res.files : [];
    const imgExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
    return files.slice(0, 25).map((f) => {
      const rel = String(f.path || '');
      const fullPath = isAbsolute(rel) ? rel : resolve(f.root || root, rel);
      const name = f.file_name || basename(fullPath);
      return {
        root: f.root || root,
        path: fullPath,
        relPath: rel,
        name,
        isImage: imgExts.has(extname(name).toLowerCase()),
        score: f.score ?? 0,
      };
    });
  }

  _buildTurnInput({ prompt, skills = [], attachments = [] }) {
    const input = [];
    const imgExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
    for (const sk of Array.isArray(skills) ? skills : []) {
      if (sk && sk.name && sk.path) {
        input.push({ type: 'skill', name: sk.name, path: sk.path });
      }
    }
    const nonImageFiles = [];
    for (const att of Array.isArray(attachments) ? attachments : []) {
      if (!att || typeof att.path !== 'string' || !att.path.trim()) continue;
      const absPath = att.path.trim();
      const name = typeof att.name === 'string' && att.name.trim() ? att.name.trim() : basename(absPath);
      const isImg = Boolean(att.isImage) || imgExts.has(extname(absPath).toLowerCase());
      if (isImg) {
        input.push({ type: 'localImage', path: absPath });
      } else {
        input.push({ type: 'mention', name, path: absPath });
        nonImageFiles.push({ name, path: absPath });
      }
    }
    let finalText = typeof prompt === 'string' ? prompt : '';
    if (nonImageFiles.length > 0) {
      const refs = nonImageFiles.map((f) => `- ${f.name}: ${f.path}`).join('\n');
      finalText = finalText.trim()
        ? `${finalText}\n\n[导入文件]\n${refs}`
        : `请查看以下导入文件：\n${refs}`;
    } else if (!finalText.trim() && input.length > 0) {
      finalText = '请查看我发送的附件。';
    }
    input.push({ type: 'text', text: finalText, text_elements: [] });
    return input;
  }

  async startTurn({
    thread,
    turnId,
    prompt,
    skills = [],
    attachments = [],
    reviewTarget = null,
    onEvent,
    onProviderThreadId,
    onProviderTurnId,
    onUsage,
    onApprovalRequest,
    onApprovalResolved,
    onDone,
    onError,
  }) {
    await this.ensureReady();

    const { sandboxMode, approvalPolicy, sandboxPolicy } = mapPermissionMode(thread.permissionMode);
    const model = thread.model && thread.model !== 'default' ? thread.model : null;
    const effort = thread.reasoningEffort ? thread.reasoningEffort : null;
    const cwd = thread.cwd || null;
    const serviceTier = normalizeServiceTierOption(thread.serviceTier);
    const approvalsReviewer = normalizeApprovalsReviewerOption(thread.approvalsReviewer);

    let providerThreadId = thread.providerThreadId || null;
    if (!providerThreadId) {
      const startRes = await this._sendRequest('thread/start', {
        model,
        cwd,
        approvalPolicy,
        sandbox: sandboxMode,
        ephemeral: false,
        ...(serviceTier ? { serviceTier } : {}),
        ...(approvalsReviewer ? { approvalsReviewer } : {}),
      });
      providerThreadId = startRes?.thread?.id;
      if (!providerThreadId) {
        throw new Error('codex app-server thread/start did not return thread.id');
      }
      this._loadedThreads.add(providerThreadId);
      onProviderThreadId?.(providerThreadId);
    } else if (!this._loadedThreads.has(providerThreadId)) {
      await this._sendRequest('thread/resume', {
        threadId: providerThreadId,
        model,
        cwd,
        approvalPolicy,
        sandbox: sandboxMode,
        excludeTurns: true,
        ...(serviceTier ? { serviceTier } : {}),
        ...(approvalsReviewer ? { approvalsReviewer } : {}),
      });
      this._loadedThreads.add(providerThreadId);
    }

    if (this._activeTurns.has(providerThreadId)) {
      const err = new Error(`A turn is already active for thread ${providerThreadId}`);
      err.statusCode = 409;
      throw err;
    }

    const turnCtx = {
      threadId: thread.id,
      providerThreadId,
      turnId,
      providerTurnId: null,
      normCtx: ensureNormCtx({}),
      done: false,
      abortRequested: false,
      interruptSent: false,
      abortFallbackTimer: null,
      lastError: null,
      onEvent,
      onProviderTurnId,
      onUsage,
      onApprovalRequest,
      onApprovalResolved,
      onDone,
      onError,
    };

    this._activeTurns.set(providerThreadId, turnCtx);

    let turnRes;
    try {
      if (reviewTarget) {
        turnRes = await this._sendRequest('review/start', {
          threadId: providerThreadId,
          target: reviewTarget,
          delivery: 'inline',
        });
      } else {
        const input = this._buildTurnInput({ prompt, skills, attachments });
        turnRes = await this._sendRequest('turn/start', {
          threadId: providerThreadId,
          input,
          cwd,
          model,
          effort,
          approvalPolicy,
          sandboxPolicy,
          ...(serviceTier ? { serviceTier } : {}),
          ...(approvalsReviewer ? { approvalsReviewer } : {}),
        });
      }
    } catch (err) {
      if (!turnCtx.done) {
        turnCtx.done = true;
        if (this._activeTurns.get(providerThreadId) === turnCtx) {
          this._activeTurns.delete(providerThreadId);
        }
      }
      throw err;
    }

    const returnedTurnId = turnRes?.turn?.id;
    if (returnedTurnId && !turnCtx.providerTurnId && !turnCtx.done) {
      turnCtx.providerTurnId = returnedTurnId;
      turnCtx.onProviderTurnId?.(returnedTurnId);
      if (turnCtx.abortRequested && !turnCtx.interruptSent) {
        turnCtx.interruptSent = true;
        this._sendRequest('turn/interrupt', {
          threadId: providerThreadId,
          turnId: returnedTurnId,
        }).catch(() => {});
      }
    }

    return {
      providerThreadId,
      providerTurnId: turnCtx.providerTurnId,
    };
  }

  _findActiveTurn(thread) {
    const providerThreadId = thread?.providerThreadId;
    if (providerThreadId && this._activeTurns.has(providerThreadId)) {
      return this._activeTurns.get(providerThreadId);
    }
    if (thread?.id) {
      for (const turnCtx of this._activeTurns.values()) {
        if (turnCtx.threadId === thread.id) {
          return turnCtx;
        }
      }
    }
    return null;
  }

  async steerTurn({ thread, providerTurnId, text }) {
    await this.ensureReady();
    const turnCtx = this._findActiveTurn(thread);
    const providerThreadId = thread?.providerThreadId || turnCtx?.providerThreadId;
    const expectedTurnId = providerTurnId || turnCtx?.providerTurnId;
    if (!providerThreadId || !expectedTurnId) {
      const err = new Error('No active turn to steer');
      err.statusCode = 409;
      throw err;
    }

    await this._sendRequest('turn/steer', {
      threadId: providerThreadId,
      expectedTurnId,
      input: [{ type: 'text', text, text_elements: [] }],
    });
    return { ok: true };
  }

  async abortTurn({ thread, providerTurnId }) {
    const turnCtx = this._findActiveTurn(thread);
    if (turnCtx) {
      turnCtx.abortRequested = true;
    }

    const providerThreadId = thread?.providerThreadId || turnCtx?.providerThreadId;
    const targetTurnId = providerTurnId || turnCtx?.providerTurnId;
    if (!this._child || !providerThreadId) {
      return { ok: false };
    }

    if (targetTurnId) {
      if (turnCtx) {
        turnCtx.interruptSent = true;
      }
      try {
        await this._sendRequest(
          'turn/interrupt',
          { threadId: providerThreadId, turnId: targetTurnId },
          3000,
        );
      } catch {
        if (turnCtx && !turnCtx.done) {
          this._killChildForcefully(this._child);
          this._finalizeTurn(turnCtx, { status: 'aborted' });
        }
        return { ok: true };
      }
    }

    if (turnCtx && !turnCtx.done && !turnCtx.abortFallbackTimer) {
      const childRef = this._child;
      const timer = setTimeout(() => {
        this._pendingAbortTimers.delete(timer);
        if (!turnCtx.done) {
          if (childRef && this._child === childRef) {
            this._killChildForcefully(childRef);
          }
          this._finalizeTurn(turnCtx, { status: 'aborted' });
        }
      }, 2000);
      timer.unref?.();
      turnCtx.abortFallbackTimer = timer;
      this._pendingAbortTimers.add(timer);
    }

    return { ok: true };
  }

  async startSideTurn({
    parentProviderThreadId = null,
    sideProviderThreadId = null,
    cwd = null,
    model = null,
    reasoningEffort = null,
    prompt,
    attachments = [],
    onSideProviderThreadId,
    onProviderTurnId,
    onEvent,
    onUsage,
    onDone,
    onError,
  }) {
    await this.ensureReady();
    const resolvedModel = model && model !== 'default' ? model : null;
    const rawEffort = reasoningEffort || null;
    const resolvedEffort = rawEffort === 'persistent' ? 'medium' : rawEffort;
    const readOnlySandboxPolicy = { type: 'readOnly', networkAccess: false };

    let targetThreadId = sideProviderThreadId || null;
    if (!targetThreadId) {
      if (parentProviderThreadId) {
        const forkRes = await this._sendRequest('thread/fork', {
          threadId: parentProviderThreadId,
          ephemeral: true,
          excludeTurns: true,
          cwd,
          model: resolvedModel,
          approvalPolicy: 'never',
          sandbox: 'read-only',
        });
        targetThreadId = forkRes?.thread?.id;
      } else {
        const startRes = await this._sendRequest('thread/start', {
          ephemeral: true,
          cwd,
          model: resolvedModel,
          approvalPolicy: 'never',
          sandbox: 'read-only',
        });
        targetThreadId = startRes?.thread?.id;
      }
      if (!targetThreadId) {
        throw new Error('Failed to create ephemeral side chat thread');
      }
      this._loadedThreads.add(targetThreadId);
      onSideProviderThreadId?.(targetThreadId);
    }

    if (this._activeTurns.has(targetThreadId)) {
      const err = new Error('Side chat already has an active turn');
      err.statusCode = 409;
      throw err;
    }

    const turnCtx = {
      threadId: targetThreadId,
      providerThreadId: targetThreadId,
      turnId: randomUUID(),
      providerTurnId: null,
      normCtx: ensureNormCtx({}),
      done: false,
      abortRequested: false,
      interruptSent: false,
      abortFallbackTimer: null,
      lastError: null,
      onEvent,
      onProviderTurnId,
      onUsage,
      onApprovalRequest: null,
      onApprovalResolved: null,
      onDone,
      onError,
    };

    this._activeTurns.set(targetThreadId, turnCtx);

    let turnRes;
    try {
      const input = this._buildTurnInput({ prompt, attachments });
      turnRes = await this._sendRequest('turn/start', {
        threadId: targetThreadId,
        input,
        cwd,
        model: resolvedModel,
        effort: resolvedEffort,
        approvalPolicy: 'never',
        sandboxPolicy: readOnlySandboxPolicy,
      });
    } catch (err) {
      if (!turnCtx.done) {
        turnCtx.done = true;
        if (this._activeTurns.get(targetThreadId) === turnCtx) {
          this._activeTurns.delete(targetThreadId);
        }
      }
      throw err;
    }

    const returnedTurnId = turnRes?.turn?.id;
    if (returnedTurnId && !turnCtx.providerTurnId && !turnCtx.done) {
      turnCtx.providerTurnId = returnedTurnId;
      turnCtx.onProviderTurnId?.(returnedTurnId);
    }
    return { ok: true, sideProviderThreadId: targetThreadId };
  }

  async abortSideTurn({ sideProviderThreadId, providerTurnId = null }) {
    if (!sideProviderThreadId) return { ok: false };
    return this.abortTurn({
      thread: { providerThreadId: sideProviderThreadId },
      providerTurnId,
    });
  }

  async closeSideThread({ sideProviderThreadId }) {
    if (!sideProviderThreadId || !this._ready) return { ok: true };
    this._loadedThreads.delete(sideProviderThreadId);
    await this._sendRequest('thread/unsubscribe', { threadId: sideProviderThreadId }, 3000).catch(() => {});
    return { ok: true };
  }

  async readExternalThread({ threadId, includeTurns = true } = {}) {
    if (!threadId || typeof threadId !== 'string') {
      const err = new Error('threadId is required');
      err.statusCode = 400;
      throw err;
    }
    await this.ensureReady();
    const res = await this._sendRequest('thread/read', {
      threadId,
      includeTurns: Boolean(includeTurns),
    });
    const raw = res?.thread;
    if (!raw) {
      const err = new Error('Subagent thread not found');
      err.statusCode = 404;
      throw err;
    }

    const toMs = (v, fb = null) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fb;
      return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
    };

    const createdAt = toMs(raw.createdAt, Date.now());
    const updatedAt = toMs(raw.updatedAt, createdAt);
    const rawTurns = Array.isArray(raw.turns) ? raw.turns : [];

    const turns = rawTurns.map((rt, idx) => {
      const items = Array.isArray(rt?.items) ? rt.items : [];
      const startedAt = toMs(rt?.startedAt, createdAt + idx * 1000);
      let finishedAt = toMs(rt?.completedAt, null);
      if (!finishedAt && typeof rt?.durationMs === 'number' && rt.durationMs > 0) {
        finishedAt = startedAt + rt.durationMs;
      }
      const promptParts = [];
      const events = [];

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const itemStart = toMs(item.startedAtMs, startedAt);
        const itemEnd = toMs(item.completedAtMs, itemStart);

        if (item.type === 'userMessage') {
          const content = Array.isArray(item.content) ? item.content : [];
          for (const part of content) {
            if (typeof part === 'string') promptParts.push(part);
            else if (part?.type === 'text' && typeof part.text === 'string') promptParts.push(part.text);
          }
          continue;
        }
        if (item.type === 'reasoning') {
          const text = extractItemText(item);
          if (text) events.push({ ...createEvent('thinking_delta', { text }), ts: itemStart });
          continue;
        }
        if (item.type === 'agentMessage') {
          const text = extractItemText(item);
          if (text) events.push({ ...createEvent('text_delta', { text }), ts: itemEnd });
          continue;
        }
        if (item.type === 'commandExecution') {
          const callId = item.id || randomUUID();
          events.push({
            ...createEvent('command_start', {
              callId,
              command: formatCommand(item.command),
              ...(item.cwd ? { cwd: item.cwd } : {}),
            }),
            ts: itemStart,
          });
          if (typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0) {
            events.push({ ...createEvent('command_output', { callId, chunk: item.aggregatedOutput }), ts: itemEnd });
          }
          const exitCode = typeof item.exitCode === 'number'
            ? item.exitCode
            : (item.status === 'failed' || item.status === 'declined' ? 1 : 0);
          events.push({ ...createEvent('command_end', { callId, exitCode }), ts: itemEnd });
          continue;
        }
        if (item.type === 'fileChange') {
          for (const ch of Array.isArray(item.changes) ? item.changes : []) {
            if (!ch || typeof ch !== 'object') continue;
            events.push({
              ...createEvent('file_change', {
                path: ch.path || ch.kind?.move_path || '',
                kind: mapFileChangeKind(ch.kind),
                ...(typeof ch.diff === 'string' ? { diff: ch.diff } : {}),
              }),
              ts: itemEnd,
            });
          }
          continue;
        }
        if (item.type === 'mcpToolCall') {
          const target = [item.server, item.tool].filter(Boolean).join('/');
          events.push({ ...createEvent('status', { message: target ? `MCP tool: ${target}` : 'MCP tool call' }), ts: itemStart });
          continue;
        }
        if (item.type === 'webSearch') {
          events.push({ ...createEvent('status', { message: item.query ? `Web search: ${item.query}` : 'Web search' }), ts: itemStart });
        }
      }

      const errMsg = typeof rt?.error === 'string' ? rt.error : rt?.error?.message || null;
      return {
        id: String(rt?.id || randomUUID()),
        prompt: promptParts.join('\n').trim(),
        status: mapTurnStatus(rt?.status, Boolean(errMsg)),
        startedAt,
        finishedAt: finishedAt || startedAt,
        durationMs: typeof rt?.durationMs === 'number' ? rt.durationMs : (finishedAt ? finishedAt - startedAt : 0),
        events,
        error: errMsg,
      };
    });

    const rawStatusType = typeof raw.status === 'string' ? raw.status : raw.status?.type || 'unknown';
    return {
      id: raw.id,
      name: raw.name || null,
      preview: raw.preview || '',
      agentNickname: raw.agentNickname || null,
      agentRole: raw.agentRole || null,
      model: raw.model || null,
      reasoningEffort: raw.reasoningEffort || null,
      cwd: raw.cwd || null,
      status: rawStatusType,
      createdAt,
      updatedAt,
      turns,
    };
  }

  async respondApproval(approvalId, decision, responsePayload = null) {
    const pending = this._pendingApprovals.get(approvalId);
    if (!pending) {
      return false;
    }
    this._pendingApprovals.delete(approvalId);

    const child = this._child;
    if (!child || child !== pending.child || child.exitCode !== null) {
      return false;
    }

    const result = pending.request.respondPayload(decision, responsePayload);
    return this._writeMessage(child, {
      jsonrpc: '2.0',
      id: pending.rpcId,
      result,
    });
  }

  async shutdown() {
    this._shuttingDown = true;
    if (this._shutdownPromise) {
      return this._shutdownPromise;
    }

    this._shutdownPromise = (async () => {
      for (const timer of this._pendingAbortTimers) {
        clearTimeout(timer);
      }
      this._pendingAbortTimers.clear();

      const child = this._child;
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        if (child) {
          this._handleProcessExit(child, 'Codex app-server shut down');
        }
        return;
      }

      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(forceKillTimer);
          resolve();
        };

        child.once('close', done);
        child.once('exit', done);

        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM');
        } catch {
          done();
          return;
        }

        const forceKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          done();
        }, 2000);
        forceKillTimer.unref?.();
      });

      this._handleProcessExit(child, 'Codex app-server shut down');
    })();

    return this._shutdownPromise;
  }
}
