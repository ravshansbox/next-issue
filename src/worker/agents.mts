import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { endTree, killTree, onStop, refuseWhenStopped, watch } from '../shared/children.mts';
import type { Cli } from '../shared/config.mts';
import { deadline, elapsedMs } from '../shared/durations.mts';
import { hasCode, message } from '../shared/errors.mts';
import type { Recorder } from './observe.mts';
import { isRecord } from '../shared/records.mts';
import type { Fields } from '../shared/render.mts';
import { addUsage, emptyUsage, type Usage } from '../shared/usage.mts';
import { keepTail } from '../shared/text.mts';

export type Profile = {
  disallowedTools: string[];
  readOnly: boolean;
};

type Runtime = {
  env?: Record<string, string>;
};

export type AgentRequest = {
  name: string;
  cwd: string;
  prompt: string;
  profile: Profile;
  cli: Cli;
  model?: string;
  timeoutMs?: number;
  runtime?: Runtime;
};

export type AgentResult = {
  text: string;
  usage: Usage;
  turns: number;
  toolCalls: number;
  ms: number;
  model?: string;
  sessionId?: string;
};

export const REVIEWING: Profile = {
  disallowedTools: ['Write', 'Edit', 'NotebookEdit'],
  readOnly: true,
};

export const CODING: Profile = {
  disallowedTools: [],
  readOnly: false,
};

type AssistantError =
  | 'authentication_failed'
  | 'oauth_org_not_allowed'
  | 'account_on_hold'
  | 'verification_required'
  | 'billing_error'
  | 'rate_limit'
  | 'overloaded'
  | 'invalid_request'
  | 'model_not_found'
  | 'server_error'
  | 'unknown'
  | 'max_output_tokens'
  | 'cloud_credential_error';

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; is_error?: boolean };

type ModelUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
};

type StreamMessage =
  | { type: 'system'; subtype: string; model: string; session_id: string }
  | {
      type: 'assistant';
      parent_tool_use_id: string | null;
      error?: AssistantError;
      message: {
        id: string;
        content: ContentBlock[];
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_read_input_tokens?: number | null;
          cache_creation_input_tokens?: number | null;
        };
      };
    }
  | { type: 'user'; message: { content: string | ContentBlock[] } }
  | {
      type: 'result';
      subtype: string;
      is_error: boolean;
      result?: string;
      errors?: string[];
      modelUsage: Record<string, ModelUsage>;
    };

const ACCOUNT_ERRORS: ReadonlySet<AssistantError> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'cloud_credential_error',
  'rate_limit',
  'overloaded',
]);

const PASSING_ERRORS: ReadonlySet<AssistantError> = new Set(['rate_limit', 'overloaded']);

const OVERLOADED_MARKER = /overloaded|\b529\b/i;

const RATE_LIMIT_MARKER = /\b429\b|rate[\s_-]?limit|quota/i;

function passingError(failure: string): AssistantError | undefined {
  if (OVERLOADED_MARKER.test(failure)) {
    return 'overloaded';
  }
  return RATE_LIMIT_MARKER.test(failure) ? 'rate_limit' : undefined;
}

const AGENT_STDERR_TAIL = 2000;

const AGENT_DRAIN_MS = 200;

export class AccountError extends Error {
  readonly role: string;
  readonly error: AssistantError;

  constructor(role: string, error: AssistantError, failure: string) {
    super(`The ${role} agent failed with the account error ${error}: ${failure}`);
    this.role = role;
    this.error = error;
  }
}

export function passesWithTime(failure: unknown): failure is AccountError {
  return failure instanceof AccountError && PASSING_ERRORS.has(failure.error);
}

type PiUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

type PiMessage = {
  role: string;
  content?: Array<{ type: string; text?: string }>;
  model?: string;
  usage?: PiUsage;
  stopReason?: string;
  errorMessage?: string;
};

type PiEvent =
  | { type: 'session'; id: string }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_execution_end'; toolCallId: string; toolName: string; isError: boolean }
  | { type: 'message_end'; message: PiMessage };

const PI_FAILURES: ReadonlySet<string> = new Set(['error', 'aborted']);

const PI_TOOLS: Record<string, string> = {
  Write: 'write',
  Edit: 'edit',
};

type CodexItem = {
  id: string;
  type: string;
  text?: string;
  command?: string;
  status?: string;
};

type CodexEvent =
  | { type: 'thread.started'; thread_id: string }
  | {
      type: 'turn.completed';
      usage: {
        input_tokens: number;
        cached_input_tokens: number;
        cache_write_input_tokens?: number;
        output_tokens: number;
      };
    }
  | { type: 'turn.failed'; error: { message: string } }
  | { type: 'item.started' | 'item.completed'; item: CodexItem };

const CODEX_TOOLS: ReadonlySet<string> = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'collab_tool_call',
  'web_search',
]);

const CODEX_TOOL_FAILURES: ReadonlySet<string> = new Set(['failed', 'declined']);

type AgyUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
};

type AgyEvent =
  | { event: 'init'; conversation_id: string }
  | {
      event: 'step_update';
      step_update: {
        step_index: number;
        step_type: string;
        state: string;
        tool_name?: string;
        tool_info?: { parameters?: Record<string, unknown> };
        usage?: AgyUsage;
      };
    }
  | {
      event: 'result';
      result: { status: string; response?: string; error?: string; usage: AgyUsage };
    };

const AGY_REVIEW_SETTINGS = JSON.stringify({ permissions: { deny: ['write_file(*)'] } });

type Engine = {
  command: string;
  arguments: (request: AgentRequest, thinking?: string) => string[];
  thinkingLevels: string[];
  input?: (prompt: string) => string;
  observe: (log: Recorder, session: Session, message: unknown, cwd: string) => void;
};

const ENGINES: Record<Cli, Engine> = {
  claude: {
    command: 'claude',
    arguments: claudeArguments,
    thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    observe: (log, session, message, cwd) => observe(log, session, message as StreamMessage, cwd),
  },
  pi: {
    command: 'pi',
    arguments: piArguments,
    thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    observe: (log, session, message, cwd) => observePi(log, session, message as PiEvent, cwd),
  },
  codex: {
    command: 'codex',
    arguments: codexArguments,
    thinkingLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    observe: (log, session, message) => observeCodex(log, session, message as CodexEvent),
  },
  agy: {
    command: 'agy',
    arguments: agyArguments,
    thinkingLevels: [],
    input: (prompt) => `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
    observe: (log, session, message, cwd) => observeAgy(log, session, message as AgyEvent, cwd),
  },
};

type Session = {
  messages: unknown[];
  usages: Map<string, Usage>;
  tools: Map<string, string>;
  toolCalls: number;
  text: string;
  model?: string;
  sessionId?: string;
  failure?: string;
  accountError?: AssistantError;
  final?: Usage;
};

export async function runAgent(recorder: Recorder, setting: AgentRequest): Promise<AgentResult> {
  const { cli } = setting;
  const engine = ENGINES[cli];
  const { model, thinking } = splitModel(setting.model, cli, engine.thinkingLevels);
  const request = { ...setting, model };
  if (cli === 'claude') {
    checkModel(request.model);
  }
  const log = recorder.scope({ role: request.name });
  const started = Date.now();
  log.event('agent.start', { model: setting.model, timeoutMs: request.timeoutMs });
  let ended = false;
  let stderr = '';
  let child: ChildProcess | undefined;
  const end = (): void => {
    ended = true;
    if (child !== undefined) {
      endTree(child);
    }
  };
  const timer = deadline(request.timeoutMs, end);
  const release = onStop(end);
  const session: Session = {
    messages: [],
    usages: new Map(),
    tools: new Map(),
    toolCalls: 0,
    text: '',
  };
  try {
    refuseWhenStopped();
    let result: AgentResult;
    try {
      child = spawn(engine.command, engine.arguments(request, thinking), {
        cwd: request.cwd,
        env: { ...process.env, ...request.runtime?.env, GIT_OPTIONAL_LOCKS: '0' },
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = keepTail(stderr + chunk, AGENT_STDERR_TAIL);
      });
      const unwatch = watch(child.pid);
      const exited = new Promise<number | null>((resolve, reject) => {
        let drain: NodeJS.Timeout | undefined;
        const settle = (code: number | null): void => {
          clearTimeout(drain);
          resolve(code);
        };
        child?.once('error', reject);
        child?.once('close', settle);
        child?.once('exit', (code) => {
          timer.clear();
          if (child !== undefined) {
            killTree(child);
          }
          drain = setTimeout(() => {
            setImmediate(() => {
              child?.stdout?.destroy();
              child?.stderr?.destroy();
              settle(code);
            });
          }, AGENT_DRAIN_MS);
        });
      });
      exited.then(unwatch, unwatch);
      if (ended) {
        endTree(child);
      }
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(engine.input?.(request.prompt) ?? request.prompt);
      try {
        for await (const line of createInterface({ input: child.stdout! })) {
          if (line.trim() !== '') {
            engine.observe(log, session, JSON.parse(line), request.cwd);
          }
        }
      } catch (error) {
        killTree(child);
        throw error;
      }
      const code = await exited.catch((error: unknown) => {
        throw hasCode(error, 'ENOENT')
          ? new Error(
              `The ${request.name} agent could not start: ${engine.command} was not found on PATH.`,
            )
          : error;
      });
      if (code !== 0) {
        const tail = stderr.trim();
        const detail = tail === '' ? '' : `: ${tail}`;
        const ending = tail === '' || !/[.!?]$/.test(tail) ? '.' : '';
        throw new Error(
          `The ${request.name} agent failed: ${engine.command} exited with code ${code}${detail}${ending}`,
        );
      }
    } catch (error) {
      if (!ended && session.failure === undefined) {
        throw error;
      }
    } finally {
      result = await sessionResult(recorder, request, session, started);
    }
    refuseWhenStopped();
    if (session.accountError !== undefined) {
      throw new AccountError(request.name, session.accountError, session.failure ?? '');
    }
    if (timer.timedOut()) {
      throw new Error(`The ${request.name} agent did not finish in ${request.timeoutMs} ms.`);
    }
    if (session.failure !== undefined) {
      throw new Error(`The ${request.name} agent failed: ${session.failure}`);
    }
    return result;
  } finally {
    timer.clear();
    release();
  }
}

function claudeArguments(request: AgentRequest, thinking?: string): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'bypassPermissions',
    '--allow-dangerously-skip-permissions',
    '--no-session-persistence',
    ...(request.profile.disallowedTools.length === 0
      ? []
      : ['--disallowedTools', request.profile.disallowedTools.join(',')]),
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(thinking === undefined ? [] : ['--effort', thinking]),
  ];
}

function piArguments(request: AgentRequest, thinking?: string): string[] {
  const excluded = request.profile.disallowedTools.flatMap((tool) => PI_TOOLS[tool] ?? []);
  return [
    '--mode',
    'json',
    '--no-session',
    ...(excluded.length === 0 ? [] : ['--exclude-tools', excluded.join(',')]),
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(thinking === undefined ? [] : ['--thinking', thinking]),
  ];
}

function codexArguments(request: AgentRequest, thinking?: string): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    ...(request.profile.readOnly
      ? ['--sandbox', 'read-only', '--config', 'approval_policy="never"']
      : ['--dangerously-bypass-approvals-and-sandbox']),
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(thinking === undefined ? [] : ['--config', `model_reasoning_effort="${thinking}"`]),
    '-',
  ];
}

function agyArguments(request: AgentRequest): string[] {
  return [
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--dangerously-skip-permissions',
    '--no-server',
    ...(request.profile.readOnly ? ['--settings', AGY_REVIEW_SETTINGS] : []),
    ...(request.model === undefined ? [] : ['--model', request.model]),
  ];
}

function splitModel(
  setting: string | undefined,
  cli: Cli,
  levels: string[],
): { model?: string; thinking?: string } {
  const colon = setting?.lastIndexOf(':') ?? -1;
  if (setting === undefined || colon === -1 || levels.length === 0) {
    return { model: setting };
  }
  const thinking = setting.slice(colon + 1);
  if (!levels.includes(thinking)) {
    throw new Error(
      `The thinking level ${thinking} of the model ${setting} is not supported by ${cli}. Use one of: ${levels.join(', ')}.`,
    );
  }
  return { model: setting.slice(0, colon), thinking };
}

function checkModel(model: string | undefined): void {
  if (model?.includes('/') === true) {
    throw new Error(`The model ${model} is not a Claude model ID. Use an ID such as opus.`);
  }
}

function observe(log: Recorder, session: Session, message: StreamMessage, cwd: string): void {
  session.messages.push(message);
  if (message.type === 'system' && message.subtype === 'init') {
    session.model = message.model;
    session.sessionId = message.session_id;
  } else if (
    message.type === 'assistant' &&
    message.parent_tool_use_id === null &&
    message.error === undefined
  ) {
    const { id, usage, content } = message.message;
    session.usages.set(id, {
      ...emptyUsage(),
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
    });
    for (const block of content) {
      if (block.type === 'tool_use') {
        session.toolCalls += 1;
        session.tools.set(block.id, block.name);
        log.event('tool', toolFields(block.name, block.input, cwd));
      } else if (block.type === 'text') {
        session.text = block.text;
      }
    }
  } else if (
    message.type === 'assistant' &&
    message.parent_tool_use_id === null &&
    message.error !== undefined &&
    ACCOUNT_ERRORS.has(message.error)
  ) {
    session.accountError = message.error;
    session.failure = message.message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
  } else if (message.type === 'user' && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type === 'tool_result' && block.is_error === true) {
        log.event('tool.error', { tool: session.tools.get(block.tool_use_id) });
      }
    }
  } else if (message.type === 'result') {
    session.final = emptyUsage();
    for (const usage of Object.values(message.modelUsage)) {
      session.final.input += usage.inputTokens;
      session.final.output += usage.outputTokens;
      session.final.cacheRead += usage.cacheReadInputTokens;
      session.final.cacheWrite += usage.cacheCreationInputTokens;
    }
    if (message.subtype === 'success' && !message.is_error) {
      session.text = message.result ?? '';
    } else {
      session.failure =
        message.subtype === 'success'
          ? (message.result ?? '')
          : (message.errors ?? []).join('; ') || message.subtype;
    }
  }
}

function observePi(log: Recorder, session: Session, event: PiEvent, cwd: string): void {
  session.messages.push(event);
  if (event.type === 'session') {
    session.sessionId = event.id;
  } else if (event.type === 'tool_execution_start') {
    session.toolCalls += 1;
    log.event('tool', toolFields(event.toolName, event.args, cwd));
  } else if (event.type === 'tool_execution_end' && event.isError) {
    log.event('tool.error', { tool: event.toolName });
  } else if (event.type === 'message_end' && event.message.role === 'assistant') {
    const { usage, content = [], model, stopReason = '', errorMessage } = event.message;
    session.usages.set(String(session.usages.size), {
      ...emptyUsage(),
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
    });
    session.model = model ?? session.model;
    session.text = content
      .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
      .join('');
    session.failure = PI_FAILURES.has(stopReason) ? (errorMessage ?? stopReason) : undefined;
    session.accountError =
      stopReason === 'error' && errorMessage !== undefined ? passingError(errorMessage) : undefined;
  }
}

function observeCodex(log: Recorder, session: Session, event: CodexEvent): void {
  session.messages.push(event);
  if (event.type === 'thread.started') {
    session.sessionId = event.thread_id;
  } else if (event.type === 'turn.completed') {
    const { usage } = event;
    session.usages.set(String(session.usages.size), {
      ...emptyUsage(),
      input: usage.input_tokens - usage.cached_input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cached_input_tokens,
      cacheWrite: usage.cache_write_input_tokens ?? 0,
    });
  } else if (event.type === 'turn.failed') {
    if (session.failure === undefined) {
      session.failure = event.error.message;
      session.accountError = passingError(event.error.message);
    }
  } else if (event.type === 'item.started' || event.type === 'item.completed') {
    const { item } = event;
    if (CODEX_TOOLS.has(item.type) && !session.tools.has(item.id)) {
      session.toolCalls += 1;
      session.tools.set(item.id, item.type);
      log.event(
        'tool',
        item.command === undefined
          ? { tool: item.type }
          : { tool: item.type, command: item.command },
      );
    }
    if (event.type === 'item.completed' && item.type === 'agent_message') {
      session.text = item.text ?? '';
    } else if (
      event.type === 'item.completed' &&
      CODEX_TOOLS.has(item.type) &&
      CODEX_TOOL_FAILURES.has(item.status ?? '')
    ) {
      log.event('tool.error', { tool: item.type });
    }
  }
}

function observeAgy(log: Recorder, session: Session, event: AgyEvent, cwd: string): void {
  session.messages.push(event);
  if (event.event === 'init') {
    session.sessionId = event.conversation_id;
  } else if (event.event === 'step_update') {
    const step = event.step_update;
    const key = String(step.step_index);
    if (step.step_type === 'tool' && !session.tools.has(key)) {
      const name = step.tool_name ?? '';
      session.toolCalls += 1;
      session.tools.set(key, name);
      log.event('tool', agyToolFields(name, step.tool_info?.parameters, cwd));
    }
    if (step.step_type === 'tool' && step.state === 'ERROR') {
      log.event('tool.error', { tool: session.tools.get(key) });
    } else if (
      step.step_type === 'agent_response' &&
      step.state === 'DONE' &&
      step.usage !== undefined
    ) {
      session.usages.set(key, agyUsage(step.usage));
    }
  } else if (event.event === 'result') {
    const { status, response, error, usage } = event.result;
    session.final = agyUsage(usage);
    if (status === 'SUCCESS') {
      session.text = response ?? '';
    } else {
      session.failure = error ?? status;
      session.accountError = passingError(session.failure);
    }
  }
}

function agyUsage(usage: AgyUsage): Usage {
  return {
    ...emptyUsage(),
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_tokens,
  };
}

function agyToolFields(name: string, parameters: unknown, cwd: string): Fields {
  if (!isRecord(parameters)) {
    return { tool: name };
  }
  const { CommandLine: command, Path: path } = parameters;
  if (typeof command === 'string') {
    return { tool: name, command };
  }
  if (typeof path === 'string') {
    return { tool: name, path: shortPath(path, cwd) };
  }
  return { tool: name };
}

function totalOf(usage: Usage): Usage {
  return { ...usage, total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite };
}

async function sessionResult(
  recorder: Recorder,
  request: AgentRequest,
  session: Session,
  started: number,
): Promise<AgentResult> {
  let usage = session.final;
  if (usage === undefined) {
    usage = emptyUsage();
    for (const each of session.usages.values()) {
      addUsage(usage, each);
    }
  }
  usage = totalOf(usage);
  const model = request.model ?? session.model;
  const turns = session.usages.size;
  const ms = elapsedMs(started);
  await saveSession(recorder, session).catch((error: unknown) => {
    recorder.event('session.fail', { role: request.name, error: message(error) });
  });
  recorder.usage(request.name, usage, ms, {
    turns,
    toolCalls: session.toolCalls,
    model,
    session: session.sessionId,
  });
  return {
    text: session.text.trim(),
    usage,
    turns,
    toolCalls: session.toolCalls,
    ms,
    model,
    sessionId: session.sessionId,
  };
}

async function saveSession(recorder: Recorder, session: Session): Promise<void> {
  if (session.sessionId === undefined) {
    return;
  }
  await mkdir(recorder.sessionDir, { recursive: true });
  await writeFile(
    join(recorder.sessionDir, `${session.sessionId}.jsonl`),
    session.messages.map((message) => `${JSON.stringify(message)}\n`).join(''),
  );
}

const PATH_FIELDS: Record<string, string> = {
  Read: 'file_path',
  Write: 'file_path',
  Edit: 'file_path',
  Grep: 'path',
  Glob: 'path',
  NotebookEdit: 'notebook_path',
};

export function toolFields(name: string, input: unknown, cwd: string): Fields {
  if (!isRecord(input)) {
    return { tool: name };
  }
  const { command } = input;
  if ((name === 'Bash' || name === 'bash') && typeof command === 'string') {
    return { tool: name, command };
  }
  const field = PATH_FIELDS[name];
  const path = field === undefined ? undefined : input[field];
  if (typeof path === 'string') {
    return { tool: name, path: shortPath(path, cwd) };
  }
  return { tool: name };
}

function shortPath(path: string, cwd: string): string {
  const inside = relative(cwd, resolve(cwd, path));
  if (inside === '') {
    return '.';
  }
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? path : inside;
}
