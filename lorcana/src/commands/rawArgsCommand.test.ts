import { describe, expect, test } from 'bun:test';
import { rawArgsCommand } from './rawArgsCommand';

async function collect(tokens: string[]): Promise<string[]> {
  let received: string[] = [];
  const cmd = rawArgsCommand('demo', 'demo command', (args) => {
    received = args;
  });
  await cmd.parseAsync(tokens, { from: 'user' });
  return received;
}

describe('rawArgsCommand', () => {
  test('passes flag tokens through untouched and in order', async () => {
    expect(await collect(['--force', '--width', '1101', '--format=webp']))
      .toEqual(['--force', '--width', '1101', '--format=webp']);
  });

  test('passes short flags through (including -h, which commander must not intercept)', async () => {
    expect(await collect(['-f', '-h'])).toEqual(['-f', '-h']);
    expect(await collect(['--help'])).toEqual(['--help']);
  });

  test('empty invocation yields an empty args array', async () => {
    expect(await collect([])).toEqual([]);
  });

  test('exposes the command name and description for CLI registration', () => {
    const cmd = rawArgsCommand('images', '[1.2] Download card and set images with dedupe', () => {});
    expect(cmd.name()).toBe('images');
    expect(cmd.description()).toBe('[1.2] Download card and set images with dedupe');
  });
});
