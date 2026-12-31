import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { endTree, killTree, onStop, refuseWhenStopped, watch } from '../shared/children.mts';
import { CLIS, type Cli, detectCli } from '../shared/config.mts';
import { deadline, elapsedMs } from '../shared/durations.mts';
import { hasCode, message } from '../shared/errors.mts';
import { recordCommands } from './command-records.mts';
import type { Recorder } from './observe.mts';
import { isRecord } from '../shared/records.mts';
import type { Fields } from '../shared/render.mts';
import { addUsage, emptyUsage, type Usage } from '../shared/usage.mts';
import { keepTail, oneOf, type Participant } from '../shared/text.mts';
import { worktreeEnv } from '../shared/worktree-env.mts';

type Runtime = {
  env?: Record<string, string>;
};

export type AgentRequest = {
  name: string;
  cwd: string;
  prompt: string;
  cli: Cli;
  cliDefaulted?: boolean;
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
  thinking?: string;
  sessionId?: string;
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
    }
  | {
      type: 'rate_limit_event';
      rate_limit_info: { status: string; resetsAt?: number };
    };

const ACCOUNT_ERRORS: ReadonlySet<AssistantError> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'cloud_credential_error',
  'model_not_found',
  'rate_limit',
  'overloaded',
]);

const PASSING_ERRORS: ReadonlySet<AssistantError> = new Set(['rate_limit', 'overloaded']);

const OVERLOADED_MARKER = /overloaded|\b529\b/i;

const RATE_LIMIT_MARKER = /\b429\b|rate[\s_-]?limit|usage[\s_-]?limit|quota/i;

function passingError(failure: string): AssistantError | undefined {
  if (OVERLOADED_MARKER.test(failure)) {
    return 'overloaded';
  }
  return RATE_LIMIT_MARKER.test(failure) ? 'rate_limit' : undefined;
}

const BRIEF_FAILURE_MARKER =
  /request timed out|fetch failed|upstream_interrupted|stream disconnected before completion|other side closed|stream ended before message_stop|connection to the API was lost/i;

const AGENT_STDERR_TAIL = 2000;

const AGENT_DRAIN_MS = 200;

export class AccountError extends Error {
  readonly role: string;
  readonly error: AssistantError;
  readonly resetsAt?: number;

  constructor(role: string, error: AssistantError, failure: string, resetsAt?: number) {
    super(`The ${role} agent failed with the account error ${error}: ${failure}`);
    this.role = role;
    this.error = error;
    this.resetsAt = resetsAt;
  }
}

export class AgentSetupError extends Error {}

export function passesWithTime(failure: unknown): failure is AccountError {
  return failure instanceof AccountError && PASSING_ERRORS.has(failure.error);
}

export function failsBriefly(failure: unknown): failure is Error {
  return (
    failure instanceof Error &&
    !(failure instanceof AccountError) &&
    BRIEF_FAILURE_MARKER.test(failure.message)
  );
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

const PI_PARTIAL_EVENTS: ReadonlySet<string> = new Set(['message_update', 'tool_execution_update']);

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

type Engine = {
  command: string;
  env?: Record<string, string>;
  arguments: (request: AgentRequest, thinking?: string) => string[];
  thinkingLevels: string[];
  toolReportDelayMs?: number;
  observe: (log: Recorder, session: Session, message: unknown, cwd: string) => void;
};

const ENGINES: Record<Cli, Engine> = {
  claude: {
    command: 'claude',
    env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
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
    toolReportDelayMs: 500,
    thinkingLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    observe: (log, session, message) => observeCodex(log, session, message as CodexEvent),
  },
};

type Session = {
  messages: unknown[];
  usages: Map<string, Usage>;
  tools: Map<string, string>;
  runningTools: Set<string>;
  toolCalls: number;
  text: string;
  model?: string;
  sessionId?: string;
  failure?: string;
  accountError?: AssistantError;
  resetsAt?: number;
  final?: Usage;
};

export async function runAgent(recorder: Recorder, setting: AgentRequest): Promise<AgentResult> {
  const { cli, model, thinking } = selectModel(setting.cli, setting.model);
  const engine = ENGINES[cli];
  const request = { ...setting, cli, model };
  if (cli === 'claude') {
    checkModel(request.model);
  }
  const log = recorder.scope({ role: request.name });
  const result = await recordCommands(log, () =>
    runAgentInScope(recorder, setting, engine, request, thinking, log),
  );
  return { ...result, thinking };
}

async function runAgentInScope(
  recorder: Recorder,
  setting: AgentRequest,
  engine: Engine,
  request: AgentRequest,
  thinking: string | undefined,
  log: Recorder,
): Promise<AgentResult> {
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
  let reportWait: NodeJS.Timeout | undefined;
  let reported = false;
  const session: Session = {
    messages: [],
    usages: new Map(),
    tools: new Map(),
    runningTools: new Set(),
    toolCalls: 0,
    text: '',
  };
  const endOnceIdle = (): void => {
    if (reported && !ended && session.runningTools.size === 0) {
      end();
    }
  };
  const release = onStop(end, () => {
    const delayMs = engine.toolReportDelayMs ?? 0;
    if (ended || child?.pid === undefined || (delayMs === 0 && session.runningTools.size === 0)) {
      return undefined;
    }
    reportWait = setTimeout(() => {
      reported = true;
      endOnceIdle();
    }, delayMs);
    return child.pid;
  });
  try {
    refuseWhenStopped();
    let result: AgentResult;
    try {
      child = spawn(engine.command, engine.arguments(request, thinking), {
        cwd: request.cwd,
        env: worktreeEnv(
          { ...process.env, ...request.runtime?.env, ...engine.env, GIT_OPTIONAL_LOCKS: '0' },
          request.cwd,
        ),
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
      child.stdin?.end(request.prompt);
      try {
        for await (const line of readLines(child.stdout!)) {
          if (line.trim() !== '') {
            engine.observe(log, session, JSON.parse(line), request.cwd);
            endOnceIdle();
          }
        }
      } catch (error) {
        killTree(child);
        throw error;
      }
      const code = await exited.catch((error: unknown) => {
        const reason = hasCode(error, 'ENOENT')
          ? 'was not found on PATH'
          : hasCode(error, 'EACCES')
            ? 'could not be run: permission denied'
            : undefined;
        if (reason === undefined) {
          throw error;
        }
        const prefixed = setting.model?.startsWith(`${request.cli}:`) === true;
        const hint = setting.cliDefaulted === true && !prefixed ? installHint() : '';
        throw new AgentSetupError(
          `The ${request.name} agent could not start: ${engine.command} ${reason}.${hint}`,
        );
      });
      if (code !== 0) {
        const tail = stderr.trim();
        const detail = tail === '' ? '' : `: ${tail}`;
        const ending = tail === '' || !/[.!?]$/.test(tail) ? '.' : '';
        const Failure = session.sessionId === undefined ? AgentSetupError : Error;
        throw new Failure(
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
      throw new AccountError(
        request.name,
        session.accountError,
        session.failure ?? '',
        session.accountError === 'rate_limit' ? session.resetsAt : undefined,
      );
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
    clearTimeout(reportWait);
    release();
  }
}

async function* readLines(stream: Readable): AsyncGenerator<string> {
  stream.setEncoding('utf8');
  let pending = '';
  try {
    for await (const chunk of stream) {
      const lines = (chunk as string).split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      yield* lines;
    }
  } catch (error) {
    if (!hasCode(error, 'ERR_STREAM_PREMATURE_CLOSE')) {
      throw error;
    }
  }
  yield pending;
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
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(thinking === undefined ? [] : ['--effort', thinking]),
  ];
}

function piArguments(request: AgentRequest, thinking?: string): string[] {
  return [
    '--mode',
    'json',
    '--no-session',
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(thinking === undefined ? [] : ['--thinking', thinking]),
  ];
}

function codexArguments(request: AgentRequest, thinking?: string): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--dangerously-bypass-approvals-and-sandbox',
    ...(request.model === undefined ? [] : ['--model', request.model]),
    ...(thinking === undefined ? [] : ['--config', `model_reasoning_effort="${thinking}"`]),
    '-',
  ];
}

function installHint(): string {
  return detectCli() === undefined ? ` Install ${oneOf(CLIS)} and make it available on PATH.` : '';
}

export function selectModel(
  fallback: Cli,
  setting: string | undefined,
): { cli: Cli; model?: string; thinking?: string } {
  if (setting === undefined) {
    return { cli: fallback };
  }
  const firstColon = setting.indexOf(':');
  const prefix =
    firstColon === -1 ? undefined : CLIS.find((cli) => cli === setting.slice(0, firstColon));
  const cli = prefix ?? fallback;
  const model = prefix === undefined ? setting : setting.slice(firstColon + 1);
  if (prefix !== undefined && model === '') {
    throw new AgentSetupError(`The setting ${setting} names no model.`);
  }
  return {
    cli,
    ...splitModel(
      model,
      cli,
      ENGINES[cli].thinkingLevels,
      cli === 'pi' || (cli === 'claude' && isBedrockModel(model)),
    ),
  };
}

export function selectedParticipant(cli: Cli, setting: string | undefined): Participant {
  const { model, thinking } = selectModel(cli, setting);
  return { model, thinking };
}

function isBedrockModel(model: string): boolean {
  return model.startsWith('arn:') || /^([a-z-]+\.)?anthropic\./.test(model);
}

function splitModel(
  setting: string | undefined,
  cli: Cli,
  levels: string[],
  allowModelColon: boolean,
): { model?: string; thinking?: string } {
  const colon = setting?.lastIndexOf(':') ?? -1;
  if (setting === undefined || colon === -1 || levels.length === 0) {
    return { model: setting };
  }
  const thinking = setting.slice(colon + 1);
  if (!levels.includes(thinking)) {
    if (allowModelColon) {
      return { model: setting };
    }
    throw new AgentSetupError(
      `The thinking level ${thinking} of the model ${setting} is not supported by ${cli}. Use one of: ${levels.join(', ')}.`,
    );
  }
  return { model: setting.slice(0, colon), thinking };
}

function checkModel(model: string | undefined): void {
  if (model?.includes('/') === true && !isBedrockModel(model)) {
    throw new AgentSetupError(
      `The model ${model} is not a Claude model ID. Use an ID such as opus.`,
    );
  }
}

function observe(log: Recorder, session: Session, message: StreamMessage, cwd: string): void {
  session.messages.push(message);
  if (message.type === 'system' && message.subtype === 'init') {
    session.model = message.model;
    session.sessionId = message.session_id;
  } else if (message.type === 'rate_limit_event') {
    const { status, resetsAt } = message.rate_limit_info;
    session.resetsAt =
      status === 'rejected' && resetsAt !== undefined ? resetsAt * 1000 : undefined;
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
        session.runningTools.add(block.id);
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
      if (block.type !== 'tool_result') {
        continue;
      }
      session.runningTools.delete(block.tool_use_id);
      if (block.is_error === true) {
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
  if (!PI_PARTIAL_EVENTS.has(event.type)) {
    session.messages.push(event);
  }
  if (event.type === 'session') {
    session.sessionId = event.id;
  } else if (event.type === 'tool_execution_start') {
    session.toolCalls += 1;
    session.runningTools.add(event.toolCallId);
    log.event('tool', toolFields(event.toolName, event.args, cwd));
  } else if (event.type === 'tool_execution_end') {
    session.runningTools.delete(event.toolCallId);
    if (event.isError) {
      log.event('tool.error', { tool: event.toolName });
    }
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
    if (event.type === 'item.completed') {
      session.runningTools.delete(item.id);
    } else if (CODEX_TOOLS.has(item.type)) {
      session.runningTools.add(item.id);
    }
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
  read: 'path',
  write: 'path',
  edit: 'path',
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
