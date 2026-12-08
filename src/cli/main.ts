import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type {
  ClaudeDiffResponse,
  ClaudeOverviewResponse,
  ClaudeDoneResponse,
  ClaudeStatus,
  InboxResponse,
  RevisionListResponse,
  SearchResponse,
  Thread,
  TreeResponse,
  ThreadListResponse,
} from '../shared/api.ts';
import { headingSlug } from '../shared/anchors.ts';
import { APP_DIR } from '../server/options.ts';
import { toPosix, trimLogFile } from '../server/util.ts';
import { dataDir, ensureGitExclude, isPidAlive, readConfig, readServerJson, serverJsonPath, writeConfig } from '../server/project.ts';
import { CliError, Client, notRunning, resolveProjectDir, runningServer } from './client.ts';
import { attachFiles, attachmentResolver } from './attachments.ts';
import { doctorReport, webBundleState } from './doctor.ts';
import { diffBody, formatInbox, formatLog, formatOverview, formatSearch, formatThread, formatThreadList, triggerLine } from './format.ts';

interface CommandHelp {
  usage: string;
  summary: string;
  details?: string[];
}

const COMMANDS: Record<string, CommandHelp> = {
  start: {
    usage: 'cmu start [--docs <dir>] [--port <n>]',
    summary: 'start the server in the background (idempotent), print its URL',
    details: [
      '--docs  docs folder relative to the project (default: remembered value, else docs/; created if missing)',
      '--port  port to try first (default: derived from the project path, next free one if taken)',
    ],
  },
  stop: { usage: 'cmu stop', summary: 'stop the server' },
  url: { usage: 'cmu url', summary: 'print the URL of the running server' },
  serve: { usage: 'cmu serve [--docs <dir>] [--port <n>]', summary: 'run the server in the foreground' },
  doctor: {
    usage: 'cmu doctor',
    summary: 'check the setup: versions, folders, data size, counts, web bundle, server',
  },
  wait: {
    usage: 'cmu wait [--timeout <seconds>]',
    summary: 'block until the user sends something, print one line, exit (for run_in_background)',
    details: ['--timeout  give up after n seconds: prints "claude-md-ui: no trigger within <n>s", exit code 2 (default: wait forever)'],
  },
  watch: { usage: 'cmu watch', summary: 'like wait, but keep running: one line per trigger (for the Monitor tool)' },
  inbox: {
    usage: 'cmu inbox [--json] [--peek | --last]',
    summary: 'show what the user sent: messages with location and quote, changed documents with diff; marks it delivered',
    details: [
      'diff lines: " " context, "-" removed, "+" added, "~" word-level change in a long line: [-old-]{+new+}',
      '--json  raw API response',
      '--peek  show the content without marking it delivered (debugging, or after an interrupted session)',
      '--last  print the most recently delivered inbox again, unchanged (if a read was interrupted); changes nothing',
    ],
  },
  reply: {
    usage: 'cmu reply <thread> [-m text | stdin] [--resolve] [--attach <file>]…',
    summary: 'answer in a thread (Markdown); --resolve also resolves it',
    details: ['--attach  show the user a file in the thread (image, pdf, txt, log, json, csv, md; at most 10 MB; repeatable): copied to .claude-md-ui/attachments/ and linked below the message'],
  },
  ask: {
    usage: 'cmu ask [<file>] [--quote text] [-m text | stdin]',
    summary: 'open a thread yourself: anchored at the quote (must occur exactly once), whole document without --quote, project-level without file',
  },
  resolve: { usage: 'cmu resolve <thread>', summary: 'mark a thread resolved' },
  done: { usage: 'cmu done [<trigger>]', summary: 'mark delivered triggers handled without replying (default: all)' },
  status: {
    usage: 'cmu status [-m text | --clear]',
    summary: 'without options: overview (URL, Claude state, pending triggers, collected messages, open threads, unreported changes); -m sets the status line shown to the user, --clear removes it',
  },
  threads: {
    usage: 'cmu threads [--open] [--unanswered] [--file f]',
    summary: 'list threads, one per line',
    details: ['--unanswered  open threads with a delivered user message after your last reply: what you still owe an answer to'],
  },
  thread: { usage: 'cmu thread <id>', summary: 'one thread with quote and all messages' },
  search: { usage: 'cmu search <query>', summary: 'full-text search over messages and documents' },
  log: { usage: 'cmu log [--file f] [--limit n]', summary: 'edit history, newest first (kinds: baseline create edit rename delete restore revert)' },
  open: {
    usage: 'cmu open <file>[#heading]',
    summary: 'print the app URL of a document (and heading) to hand the user a clickable link',
  },
  diff: {
    usage: 'cmu diff <rev> | cmu diff <file> --unreported',
    summary: 'diff of a revision against its predecessor, or of the changes the last inbox announced for a file',
  },
};

const GROUPS: [string, string[]][] = [
  ['lifecycle', ['start', 'stop', 'url', 'serve', 'doctor']],
  ['waking up', ['wait', 'watch', 'inbox']],
  ['answering', ['reply', 'ask', 'resolve', 'done', 'status']],
  ['reading', ['threads', 'thread', 'search', 'log', 'diff', 'open']],
];

const USAGE = [
  'usage: cmu <command> [options]',
  '  --project <dir>  selects the project (default: nearest one with .claude-md-ui above cwd, else cwd)',
  '  cmu <command> --help  shows details of one command',
  ...GROUPS.flatMap(([title, names]) => [title, ...names.map((name) => `  ${COMMANDS[name].usage.padEnd(48)} ${COMMANDS[name].summary}`)]),
  'files can be given relative to the project, the cwd or the docs folder',
].join('\n');

function commandHelp(name: string): string {
  const help = COMMANDS[name];
  return [`usage: ${help.usage}`, `  ${help.summary}`, ...(help.details ?? []).map((line) => `  ${line}`)].join('\n');
}

const OPTIONS = {
  project: { type: 'string' },
  docs: { type: 'string' },
  port: { type: 'string' },
  message: { type: 'string', short: 'm' },
  quote: { type: 'string' },
  file: { type: 'string' },
  limit: { type: 'string' },
  resolve: { type: 'boolean' },
  open: { type: 'boolean' },
  json: { type: 'boolean' },
  unreported: { type: 'boolean' },
  peek: { type: 'boolean' },
  last: { type: 'boolean' },
  unanswered: { type: 'boolean' },
  timeout: { type: 'string' },
  clear: { type: 'boolean' },
  attach: { type: 'string', multiple: true },
  help: { type: 'boolean', short: 'h' },
} as const;

type Flags = {
  project?: string;
  docs?: string;
  port?: string;
  message?: string;
  quote?: string;
  file?: string;
  limit?: string;
  resolve?: boolean;
  open?: boolean;
  json?: boolean;
  unreported?: boolean;
  peek?: boolean;
  last?: boolean;
  unanswered?: boolean;
  timeout?: string;
  clear?: boolean;
  attach?: string[];
  help?: boolean;
};

const print = (text: string) => process.stdout.write(`${text}\n`);

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function messageBody(flags: Flags): Promise<string> {
  const body = flags.message ?? (await readStdin());
  if (!body.trim()) throw new CliError('message is empty: pass -m "text" or pipe it on stdin');
  return body;
}

function positiveInt(value: string | undefined, name: string): number {
  const n = Number(value);
  if (!value || !Number.isInteger(n) || n <= 0) throw new CliError(`${name} must be a positive number`);
  return n;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function ping(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/project`);
    return response.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- lifecycle

function docsAndPort(projectDir: string, flags: Flags): { docs: string; port?: number } {
  const config = readConfig(projectDir);
  const docs = flags.docs ?? config.docs ?? 'docs';
  const port = flags.port ? positiveInt(flags.port, 'port') : config.port;
  if (flags.docs || flags.port) writeConfig(projectDir, { ...config, docs, ...(port ? { port } : {}) });
  else if (!config.docs) writeConfig(projectDir, { ...config, docs });
  return { docs, port };
}

async function start(projectDir: string, flags: Flags): Promise<void> {
  const existing = readServerJson(projectDir);
  if (existing && isPidAlive(existing.pid)) {
    for (let i = 0; i < 50 && !(await ping(existing.port)); i++) await sleep(100);
    print(`claude-md-ui running at ${existing.url}`);
    return;
  }
  if (existing) fs.rmSync(serverJsonPath(projectDir), { force: true });
  const { docs, port } = docsAndPort(projectDir, flags);
  const docsAbs = path.resolve(projectDir, docs);
  const createsDocs = !fs.existsSync(docsAbs);
  const bundle = webBundleState();
  if (bundle.state !== 'ok' && process.env.CMU_NO_BUILD !== '1') {
    process.stderr.write(`claude-md-ui: ${bundle.state === 'stale' ? 'web bundle is stale, rebuilding' : 'building the web app'} (npm run build) …\n`);
    const build = spawnSync('npm', ['run', 'build'], { cwd: APP_DIR, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    if (build.status !== 0) throw new CliError('npm run build failed', (build.stderr || build.stdout || '').trim().split('\n').slice(-10));
  }
  ensureGitExclude(projectDir);
  fs.mkdirSync(dataDir(projectDir), { recursive: true });
  const logFile = path.join(dataDir(projectDir), 'server.log');
  trimLogFile(logFile);
  const log = fs.openSync(logFile, 'a');
  const args = [path.join(APP_DIR, 'src', 'server', 'main.ts'), '--project', projectDir, '--docs', docs];
  if (port) args.push('--port', String(port));
  const child = spawn(process.execPath, args, { cwd: projectDir, detached: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  let exited = false;
  child.on('exit', () => (exited = true));
  child.unref();
  for (let i = 0; i < 300; i++) {
    await sleep(100);
    const info = readServerJson(projectDir);
    if (info && info.pid === child.pid && (await ping(info.port))) {
      print(`claude-md-ui running at ${info.url}`);
      if (createsDocs) print(`created docs folder ${toPosix(path.relative(projectDir, docsAbs)) || '.'}/ in ${projectDir}`);
      return;
    }
    if (exited) break;
  }
  const tail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-10);
  throw new CliError(`claude-md-ui did not start (log: ${logFile})`, tail);
}

async function stop(projectDir: string): Promise<void> {
  const info = runningServer(projectDir);
  if (!info) {
    fs.rmSync(serverJsonPath(projectDir), { force: true });
    throw notRunning(projectDir);
  }
  process.kill(info.pid, 'SIGTERM');
  for (let i = 0; i < 150 && isPidAlive(info.pid); i++) await sleep(100);
  if (isPidAlive(info.pid)) throw new CliError(`server process ${info.pid} did not stop`);
  print('claude-md-ui stopped');
}

// ---------------------------------------------------------------- commands

async function run(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const flags = values as Flags;
  const [command, ...rest] = positionals;
  if (command === 'help' && rest[0] && COMMANDS[rest[0]]) {
    print(commandHelp(rest[0]));
    return 0;
  }
  if (command && flags.help && COMMANDS[command]) {
    print(commandHelp(command));
    return 0;
  }
  if (!command || flags.help || command === 'help') {
    print(USAGE);
    return command || flags.help ? 0 : 1;
  }
  if (!COMMANDS[command]) throw new CliError(`unknown command: ${command} (cmu --help lists all commands)`);
  const projectDir = resolveProjectDir(flags.project);
  switch (command) {
    case 'start':
      await start(projectDir, flags);
      return 0;
    case 'stop':
      await stop(projectDir);
      return 0;
    case 'serve': {
      const { docs, port } = docsAndPort(projectDir, flags);
      const { runServer } = await import('../server/main.ts');
      await runServer({ project: projectDir, docs, port });
      return -1;
    }
    case 'url': {
      const info = runningServer(projectDir);
      if (!info) throw notRunning(projectDir);
      print(info.url);
      return 0;
    }
    case 'doctor': {
      const info = runningServer(projectDir);
      const server = info ? { url: info.url, pid: info.pid, reachable: await ping(info.port) } : null;
      print(doctorReport({ projectDir, server }).join('\n'));
      return 0;
    }
  }
  const client = new Client(projectDir);
  const mapPath = await client.mapper();
  switch (command) {
    case 'wait': {
      const seconds = flags.timeout === undefined ? null : positiveInt(flags.timeout, 'timeout');
      const outcome = await client.watch(
        (event) => {
          print(triggerLine(event));
          return true;
        },
        undefined,
        seconds === null ? undefined : seconds * 1000,
      );
      if (outcome === 'timeout') {
        print(`claude-md-ui: no trigger within ${seconds}s`);
        return 2;
      }
      return 0;
    }
    case 'watch':
      await client.watch((event) => {
        print(triggerLine(event));
      });
      return 0;
    case 'inbox': {
      if (flags.peek && flags.last) throw new CliError('--peek and --last cannot be combined');
      const query = flags.last ? '?last=1' : flags.peek ? '?peek=1' : '';
      const inbox = await client.request<InboxResponse>('GET', `/api/claude/inbox${query}`);
      if (flags.json) print(JSON.stringify(inbox, null, 2));
      else if (flags.last && !inbox.deliveredAt) print('no inbox delivered yet');
      else print(formatInbox(inbox, mapPath, attachmentResolver(projectDir)));
      return 0;
    }
    case 'reply': {
      const threadId = positiveInt(rest[0], 'thread');
      const attached = attachFiles(projectDir, (flags.attach ?? []).map((file) => path.resolve(file)));
      const text = attached.length ? ((flags.message ?? (await readStdin())).trim()) : await messageBody(flags);
      const body = attached.length ? [text, attached.join('\n')].filter(Boolean).join('\n\n') : text;
      await client.request<Thread>('POST', '/api/claude/reply', { threadId, body, resolve: flags.resolve === true });
      print(`replied in thread ${threadId}${attached.length ? ` with ${attached.length} attachment${attached.length === 1 ? '' : 's'}` : ''}${flags.resolve ? ', resolved' : ''}`);
      return 0;
    }
    case 'ask': {
      const docsRel = rest[0] ? await client.toDocsRel(rest[0]) : null;
      const body = await messageBody(flags);
      let thread: Thread;
      try {
        thread = await client.request<Thread>('POST', '/api/claude/ask', { path: docsRel, quote: flags.quote, body });
      } catch (error) {
        if (error instanceof CliError && error.code === 'not-found' && docsRel !== null) {
          throw new CliError(`${mapPath(docsRel)} does not exist — write the file first, then ask about it`);
        }
        if (!(error instanceof CliError) || (error.code !== 'quote-not-found' && error.code !== 'quote-ambiguous')) throw error;
        const what = error.code === 'quote-ambiguous' ? 'occurs more than once in' : 'not found in';
        const hint = error.code === 'quote-ambiguous' ? 'quote more text to make it unique' : 'quote the text exactly as it appears in the document';
        const candidates = error.details.length ? `; candidates:\n${error.details.map((line, index) => `  ${index + 1}. ${line}`).join('\n')}` : '';
        throw new CliError(`quote ${what} ${mapPath(docsRel!)} (${hint})${candidates}`);
      }
      const where = thread.path ? mapPath(thread.path) + (thread.anchor?.headingPath.length ? ` › ${thread.anchor.headingPath.join(' › ')}` : '') : 'project';
      print(`thread ${thread.id} created (${where})`);
      return 0;
    }
    case 'resolve': {
      const threadId = positiveInt(rest[0], 'thread');
      await client.request<Thread>('POST', '/api/claude/resolve', { threadId });
      print(`thread ${threadId} resolved`);
      return 0;
    }
    case 'done': {
      const result = await client.request<ClaudeDoneResponse>('POST', '/api/claude/done', rest[0] ? { triggerId: positiveInt(rest[0], 'trigger') } : {});
      print(result.handled.length ? `handled trigger ${result.handled.map((id) => `#${id}`).join(', ')}` : 'nothing to mark as handled');
      return 0;
    }
    case 'status': {
      const statusLine = flags.message ?? (rest.length ? rest.join(' ') : undefined);
      if (statusLine === undefined && !flags.clear) {
        print(formatOverview(await client.request<ClaudeOverviewResponse>('GET', '/api/claude/overview'), mapPath));
        return 0;
      }
      await client.request<ClaudeStatus>('POST', '/api/claude/status', { statusLine: flags.clear ? null : statusLine || null });
      print(!flags.clear && statusLine ? 'status set' : 'status cleared');
      return 0;
    }
    case 'threads': {
      const params = new URLSearchParams();
      if (flags.open) params.set('status', 'open');
      if (flags.unanswered) params.set('unanswered', '1');
      if (flags.file) params.set('path', await client.toDocsRel(flags.file));
      const result = await client.request<ThreadListResponse>('GET', `/api/claude/threads?${params}`);
      print(formatThreadList(result.threads, mapPath, attachmentResolver(projectDir)));
      return 0;
    }
    case 'thread': {
      const thread = await client.request<Thread>('GET', `/api/claude/threads/${positiveInt(rest[0], 'thread')}`);
      print(formatThread(thread, mapPath, attachmentResolver(projectDir)));
      return 0;
    }
    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) throw new CliError('usage: cmu search <query>');
      const result = await client.request<SearchResponse>('GET', `/api/claude/search?${new URLSearchParams({ q })}`);
      print(formatSearch(result.hits, mapPath));
      return 0;
    }
    case 'log': {
      const params = new URLSearchParams();
      if (flags.file) params.set('path', await client.toDocsRel(flags.file));
      if (flags.limit) params.set('limit', String(positiveInt(flags.limit, 'limit')));
      const result = await client.request<RevisionListResponse>('GET', `/api/claude/log?${params}`);
      print(formatLog(result.revisions, mapPath));
      return 0;
    }
    case 'open': {
      if (!rest[0]) throw new CliError('usage: cmu open <file>[#heading]');
      const hash = rest[0].indexOf('#');
      const fileArg = hash === -1 ? rest[0] : rest[0].slice(0, hash);
      const heading = hash === -1 ? '' : rest[0].slice(hash + 1);
      const docsRel = await client.toDocsRel(fileArg);
      const tree = await client.request<TreeResponse>('GET', '/api/tree');
      if (!tree.docs.some((doc) => doc.path === docsRel)) throw new CliError(`${mapPath(docsRel)} is not a document of this project`);
      const slug = heading ? headingSlug(heading) : '';
      print(`${client.server.url.replace(/\/$/, '')}/d/${docsRel.split('/').map(encodeURIComponent).join('/')}${slug ? `#${encodeURIComponent(slug)}` : ''}`);
      return 0;
    }
    case 'diff': {
      const target = rest[0];
      if (!target) throw new CliError('usage: cmu diff <rev> | cmu diff <file> --unreported');
      const params = /^\d+$/.test(target) ? new URLSearchParams({ rev: target }) : new URLSearchParams({ path: await client.toDocsRel(target), unreported: '1' });
      const result = await client.request<ClaudeDiffResponse>('GET', `/api/claude/diff?${params}`);
      const range = `${result.fromRev === null ? 'empty' : `rev ${result.fromRev}`} → ${result.toRev === null ? 'empty' : `rev ${result.toRev}`}`;
      print(`${mapPath(result.path)}  ${range}  +${result.added} −${result.removed}`);
      const body = diffBody(result.diff);
      print(body.length ? body.join('\n') : 'no changes');
      return 0;
    }
    default:
      throw new CliError(`unknown command: ${command} (cmu --help lists all commands)`);
  }
}

run(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof CliError && error.message.startsWith('claude-md-ui:')) {
      process.stdout.write(`${error.message}\n`);
      process.exitCode = error.exitCode;
    } else if (error instanceof CliError) {
      process.stderr.write(`cmu: ${error.message}\n`);
      if (error.details.length) process.stderr.write(`${error.details.map((line, index) => `  ${index + 1}. ${line}`).join('\n')}\n`);
      process.exitCode = error.exitCode;
    } else {
      process.stderr.write(`cmu: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  },
);
