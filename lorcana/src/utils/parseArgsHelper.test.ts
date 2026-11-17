import { afterEach, describe, expect, test, spyOn, mock } from 'bun:test';
import { safeParseArgs } from './parseArgsHelper';

interface TestOptions {
  help?: boolean;
  language?: string;
  force?: boolean;
}

afterEach(() => {
  mock.restore();
});

describe('safeParseArgs', () => {
  test('returns parsed values on success', () => {
    const showHelp = mock(() => {});
    const options = safeParseArgs<TestOptions>(
      {
        args: ['--language', 'en', '--force'],
        options: {
          help: { type: 'boolean' },
          language: { type: 'string' },
          force: { type: 'boolean' },
        },
        allowPositionals: false,
      },
      showHelp,
    );

    expect(options).toEqual({ language: 'en', force: true });
    expect(showHelp).not.toHaveBeenCalled();
  });

  test('parses defaults when no args given', () => {
    const options = safeParseArgs<TestOptions>(
      { args: [], options: { help: { type: 'boolean' } }, allowPositionals: false },
      () => {},
    );
    expect(options).toEqual({});
  });

  test('unknown option shows help and exits with code 1', () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const showHelp = mock(() => {});

    expect(() =>
      safeParseArgs<TestOptions>(
        {
          args: ['--nope'],
          options: { help: { type: 'boolean' } },
          allowPositionals: false,
        },
        showHelp,
      ),
    ).toThrow('exit:1');

    expect(showHelp).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy.mock.calls[0]?.[0]).toContain('Unknown option:');
    expect(logSpy).toHaveBeenCalledWith('');
  });

  test('invalid option value shows help and exits with code 1', () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    spyOn(console, 'log').mockImplementation(() => {});
    const showHelp = mock(() => {});

    expect(() =>
      safeParseArgs<TestOptions>(
        {
          // --language declared as string but given as a lone boolean-style flag
          args: ['--language'],
          options: { language: { type: 'string' } },
          allowPositionals: false,
        },
        showHelp,
      ),
    ).toThrow('exit:1');

    expect(showHelp).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy.mock.calls[0]?.[0]).toContain('Invalid option value:');
  });

  test('re-throws unexpected errors without exiting', () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);

    // strict:true with positionals not allowed raises ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL,
    // which safeParseArgs does not handle specially.
    expect(() =>
      safeParseArgs<TestOptions>(
        { args: ['positional'], options: {}, allowPositionals: false },
        () => {},
      ),
    ).toThrow();
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
