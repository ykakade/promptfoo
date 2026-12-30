import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Command } from 'commander';
import { getGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as database from '../src/database';
import * as logs from '../src/logger';
import {
  addCommonOptionsRecursively,
  isMainModule,
  runStartupDbMigrations,
  setupEnvFilesFromArgv,
  shouldSkipDefaultConfigLoading,
  shutdownGracefully,
} from '../src/mainUtils';
import { providerRegistry } from '../src/providers/providerRegistry';
import telemetry from '../src/telemetry';
import {
  getConfigDirectoryPath,
  refreshConfigDirectoryPathFromEnv,
} from '../src/util/config/manage';
import { createDeferred, createTempDir, removeTempDir } from './util/utils';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CLI startup', () => {
  let dir: string;
  const oldArgv = process.argv;
  const oldLevel = logs.getLogLevel();
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    dir = createTempDir();
    vi.stubEnv('PF_ENV_SEQUENCE', undefined);
    vi.stubEnv('PF_ENV_LAYER', undefined);
    vi.stubEnv('PROMPTFOO_CONFIG_DIR', undefined);
    logs.setLogLevel('warn');
  });
  afterEach(() => {
    removeTempDir(dir);
    vi.unstubAllEnvs();
    refreshConfigDirectoryPathFromEnv();
    process.argv = oldArgv;
    logs.setLogLevel(oldLevel);
  });
  function env(name: string, content: string) {
    const file = path.join(dir, name + '.env');
    fs.writeFileSync(file, content);
    return file;
  }

  it('applies argv env files before telemetry and keeps the same selection through the action', async () => {
    const first = env('first', 'PROMPTFOO_CONFIG_DIR=' + dir + '\nPF_ENV_SEQUENCE=first');
    const second = env('second', 'PF_ENV_LAYER=middle\nPF_ENV_SEQUENCE=second');
    const last = env('last', 'PF_ENV_SEQUENCE=last');
    const argv = ['--env-path=' + first, '--env-file', second + ',' + last, 'test'];
    const startup: unknown[] = [];
    vi.spyOn(telemetry, 'initialize').mockImplementation(() => {
      startup.push([
        getConfigDirectoryPath(),
        process.env.PF_ENV_LAYER,
        process.env.PF_ENV_SEQUENCE,
      ]);
    });
    setupEnvFilesFromArgv(argv);
    expect(startup).toEqual([[dir, 'middle', 'last']]);
    env('last', 'PF_ENV_SEQUENCE=changed');
    const program = new Command().name('promptfoo').exitOverride();
    let selected: string | undefined;
    program.command('test').action(() => {
      selected = process.env.PF_ENV_SEQUENCE;
    });
    addCommonOptionsRecursively(program);
    await program.parseAsync(argv, { from: 'user' });
    expect(selected).toBe('last');
  });

  it('ignores empty paths, option tokens and everything after the separator', () => {
    const init = vi.spyOn(telemetry, 'initialize').mockImplementation(() => {});
    setupEnvFilesFromArgv([
      '--env-file=',
      '--env-path',
      '--verbose',
      '--',
      '--env-file',
      env('ignored', 'PF_ENV_SEQUENCE=ignored'),
    ]);
    expect(process.env.PF_ENV_SEQUENCE).toBeUndefined();
    expect(init).toHaveBeenCalledOnce();
  });

  it('passes inherited verbosity, layered files and the positional model to the nested action', async () => {
    const program = new Command().name('promptfoo').enablePositionalOptions().exitOverride();
    const action = vi.fn();
    program
      .command('models')
      .enablePositionalOptions()
      .option('--verbose')
      .command('scan-model <model>')
      .action((model) => {
        action(model, logs.getLogLevel(), process.env.PF_ENV_LAYER, process.env.PF_ENV_SEQUENCE);
      });
    addCommonOptionsRecursively(program);
    const a = env('a', 'PF_ENV_LAYER=base\nPF_ENV_SEQUENCE=initial');
    const b = env('b', 'PF_ENV_SEQUENCE=last');
    await program.parseAsync(
      ['models', '--verbose', 'scan-model', '--env-path', a, '--env-file', b, 'llama-3'],
      { from: 'user' },
    );
    expect(action).toHaveBeenCalledExactlyOnceWith('llama-3', 'debug', 'base', 'last');
    expect(telemetry.record).toHaveBeenCalledExactlyOnceWith('command_used', {
      name: 'models scan-model',
    });
  });

  it('respects command-specific env options and keeps structured scans muted under verbose', async () => {
    const program = new Command().name('promptfoo').enablePositionalOptions().exitOverride();
    const scan = program.command('code-scans').enablePositionalOptions();
    const action = vi.fn();
    scan
      .command('run')
      .option('--env-path <file>')
      .option('--json')
      .action(() => {
        action(logs.getLogLevel(), process.env.PF_ENV_SEQUENCE);
      });
    addCommonOptionsRecursively(program);
    const file = env('scan', 'PF_ENV_SEQUENCE=scan');
    process.argv = ['node', 'pf', 'code-scans', 'run', '--env-path', file, '--json', '-v'];
    await program.parseAsync();
    expect(action).toHaveBeenCalledWith('warn', 'scan');
  });

  it('skips default config discovery only for the leading code-scans command', () => {
    expect(
      shouldSkipDefaultConfigLoading([
        '-v',
        '--verbose',
        '--env-file',
        'eval',
        '--env-path=.env',
        'code-scans',
        'run',
      ]),
    ).toBe(true);
    expect(shouldSkipDefaultConfigLoading(['--env-path', 'code-scans', 'eval', 'code-scans'])).toBe(
      false,
    );
    expect(shouldSkipDefaultConfigLoading(['--', 'code-scans'])).toBe(false);
  });

  it('recognizes the executable through a relative chain of symlinks', () => {
    const module = path.join(dir, 'main file.mjs');
    const url = pathToFileURL(module).href;
    const link = path.join(dir, 'alias');
    fs.writeFileSync(module, '');
    fs.symlinkSync(module, link);
    const bin = path.join(dir, 'bin');
    fs.symlinkSync(link, bin);
    expect(isMainModule(url, path.relative(process.cwd(), bin))).toBe(true);
    const other = path.join(dir, 'importer');
    fs.writeFileSync(other, '');
    expect(isMainModule(url, other)).toBe(false);
    expect(isMainModule(url, undefined)).toBe(false);
    fs.unlinkSync(module);
    expect(isMainModule(url, bin)).toBe(false);
  });
});

describe('CLI database migrations', () => {
  async function parse(args: string[], defaultWrite?: boolean) {
    const program = new Command().name('promptfoo').exitOverride();
    let actionCommand: Command | undefined;
    const registerEval = (parent: Command) =>
      parent
        .command('eval')
        .allowExcessArguments(true)
        .option('--description <description>')
        .option('--no-write', 'Do not write results to promptfoo directory', defaultWrite)
        .action((_opts, command: Command) => {
          actionCommand = command;
        });
    registerEval(program);
    registerEval(program.command('redteam'));
    await program.parseAsync(['node', 'promptfoo', ...args], { from: 'node' });
    if (!actionCommand) {
      throw new Error('Expected an eval action');
    }
    return { program, actionCommand };
  }

  const missingBinding = () =>
    Object.assign(new Error("Cannot find module '@libsql/linux-x64-gnu'"), {
      code: 'MODULE_NOT_FOUND',
    });

  it('runs migrations normally', async () => {
    const { program, actionCommand } = await parse(['eval', '--no-write']);
    const migrate = vi.fn().mockResolvedValue(undefined);
    await runStartupDbMigrations(program, actionCommand, migrate);
    expect(migrate).toHaveBeenCalledOnce();
  });

  it('skips a missing libsql binding for an explicit top-level eval --no-write', async () => {
    const { program, actionCommand } = await parse(['eval', '--no-write']);
    const migrate = vi.fn().mockRejectedValue(missingBinding());
    await expect(runStartupDbMigrations(program, actionCommand, migrate)).resolves.toBeUndefined();
    expect(migrate).toHaveBeenCalledOnce();
  });

  it.each([
    ['eval without --no-write', ['eval']],
    ['--no-write consumed as another option value', ['eval', '--description', '--no-write']],
    ['--no-write after the option separator', ['eval', '--', '--no-write']],
    ['redteam eval --no-write', ['redteam', 'eval', '--no-write']],
  ])('propagates a missing binding for %s', async (_label, args) => {
    const { program, actionCommand } = await parse(args);
    const error = missingBinding();
    const migrate = vi.fn().mockRejectedValue(error);
    await expect(runStartupDbMigrations(program, actionCommand, migrate)).rejects.toBe(error);
    expect(migrate).toHaveBeenCalledOnce();
  });

  it('propagates a missing binding when --no-write comes from the config default', async () => {
    const { program, actionCommand } = await parse(['eval'], false);
    const error = missingBinding();
    const migrate = vi.fn().mockRejectedValue(error);
    await expect(runStartupDbMigrations(program, actionCommand, migrate)).rejects.toBe(error);
  });

  it.each([
    ['an unrelated error', new Error('migration failed')],
    [
      'an unrelated missing module',
      Object.assign(new Error("Cannot find module '@libsql/client'"), {
        code: 'MODULE_NOT_FOUND',
      }),
    ],
    [
      'a non-module error mentioning a binding',
      Object.assign(new Error("Cannot find module '@libsql/linux-x64-gnu'"), {
        code: 'EACCES',
      }),
    ],
  ])('propagates %s even for an explicit top-level eval --no-write', async (_label, error) => {
    const { program, actionCommand } = await parse(['eval', '--no-write']);
    const migrate = vi.fn().mockRejectedValue(error);
    await expect(runStartupDbMigrations(program, actionCommand, migrate)).rejects.toBe(error);
  });
});

describe('CLI shutdown', () => {
  let previousExitCode: typeof process.exitCode;
  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = 7;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    process.exitCode = previousExitCode;
  });

  const pending = new Promise<never>(() => {});

  function operations() {
    return {
      exit: vi.spyOn(process, 'exit').mockImplementation(() => undefined as never),
      providers: vi.spyOn(providerRegistry, 'shutdownForProcess').mockResolvedValue(undefined),
      events: vi.spyOn(telemetry, 'shutdown').mockResolvedValue(undefined),
      db: vi.spyOn(database, 'closeDbIfOpen').mockResolvedValue(undefined),
      http: vi.spyOn(getGlobalDispatcher(), 'destroy').mockImplementation(async () => {}),
      logger: vi.spyOn(logs, 'closeLogger').mockResolvedValue(undefined),
    };
  }

  it('starts releasing providers alongside telemetry and keeps the log open until release', async () => {
    const calls = operations();
    const providers = createDeferred<void>();
    const events = createDeferred<void>();
    calls.providers.mockReturnValue(providers.promise);
    calls.events.mockReturnValue(events.promise);
    const done = shutdownGracefully();
    expect(calls.providers).toHaveBeenCalledOnce();
    expect(calls.events).toHaveBeenCalledOnce();
    events.resolve();
    await vi.advanceTimersByTimeAsync(150);
    expect(calls.db).toHaveBeenCalledOnce();
    expect(calls.http).toHaveBeenCalledOnce();
    expect(calls.logger).not.toHaveBeenCalled();
    expect(calls.exit).not.toHaveBeenCalled();
    providers.resolve();
    await done;
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(99);
    expect(calls.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.exit).toHaveBeenCalledExactlyOnceWith(7);
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.exit).toHaveBeenCalledOnce();
  });

  it('continues network cleanup at the database timeout and leaves logs open until the database settles', async () => {
    const calls = operations();
    const db = createDeferred<void>();
    calls.db.mockReturnValue(db.promise);
    const done = shutdownGracefully();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.http).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.logger).not.toHaveBeenCalled();
    expect(calls.exit).not.toHaveBeenCalled();
    db.resolve();
    await done;
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.exit).toHaveBeenCalledWith(7);
  });

  it.each(['providers', 'events', 'http', 'logger'] as const)(
    'allows one second for %s then continues to exit',
    async (operation) => {
      const calls = operations();
      calls[operation].mockImplementation(() => pending);
      const result = shutdownGracefully();
      await vi.advanceTimersByTimeAsync(1099);
      expect(calls.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.exit).toHaveBeenCalledWith(7);
      await result;
      expect(calls.db).toHaveBeenCalledOnce();
      expect(calls.logger).toHaveBeenCalledOnce();
    },
  );

  it.each([{ stall: ['db'] }, { stall: ['events', 'http', 'logger'] }] as const)(
    'enforces the overall three second deadline with $stall stalled',
    async ({ stall }) => {
      const calls = operations();
      for (const resource of stall) {
        calls[resource].mockImplementation(() => pending);
      }
      void shutdownGracefully();
      await vi.advanceTimersByTimeAsync(2999);
      expect(calls.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.exit).toHaveBeenCalledWith(7);
    },
  );

  it('closes remaining services through rejected cleanup operations', async () => {
    process.exitCode = undefined;
    const calls = operations();
    for (const resource of [calls.providers, calls.events, calls.http, calls.logger]) {
      resource.mockImplementation(async () => {
        throw new Error('offline');
      });
    }
    await shutdownGracefully();
    expect(calls.http).toHaveBeenCalledOnce();
    expect(calls.logger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.exit).toHaveBeenCalledWith(0);
  });
});
