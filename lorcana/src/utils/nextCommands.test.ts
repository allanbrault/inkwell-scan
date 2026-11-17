import { afterEach, describe, expect, test, spyOn, mock } from 'bun:test';
import {
  PUBLIC_SUGGESTIONS,
  getNextCommandSuggestions,
  showNextCommandSuggestions,
  setCommandSuggestions,
} from './nextCommands';

afterEach(() => {
  mock.restore();
  setCommandSuggestions(PUBLIC_SUGGESTIONS);
});

describe('getNextCommandSuggestions (public workflow)', () => {
  test('build ends the workflow', () => {
    expect(getNextCommandSuggestions('build')).toEqual([]);
  });

  test('unknown command returns empty list', () => {
    expect(getNextCommandSuggestions('does-not-exist')).toEqual([]);
  });

  test('fetch suggests the preparation steps and build', () => {
    expect(getNextCommandSuggestions('fetch').map(s => s.name)).toEqual([
      'thumbnails', 'images', 'hash-thumbnails', 'build',
    ]);
  });

  test('only suggests commands of the public CLI', () => {
    const publicCommands = new Set(['thumbnails', 'images', 'hash-thumbnails', 'build']);
    for (const list of Object.values(PUBLIC_SUGGESTIONS)) {
      for (const s of list) expect(publicCommands.has(s.name)).toBe(true);
    }
  });
});

describe('setCommandSuggestions', () => {
  test('replaces the table', () => {
    setCommandSuggestions({ build: [{ name: 'next', order: '[3]', description: 'Next step' }] });
    expect(getNextCommandSuggestions('build').map(s => s.name)).toEqual(['next']);
    expect(getNextCommandSuggestions('fetch')).toEqual([]);
  });
});

describe('showNextCommandSuggestions', () => {
  test('prints workflow-complete message when no suggestions', () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    showNextCommandSuggestions('build');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Workflow complete');
  });

  test('prints suggestions with bun lorcana prefix', () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    showNextCommandSuggestions('fetch');
    const output = logSpy.mock.calls.flat().join('\n');
    expect(output).toContain('Next suggested commands:');
    expect(output).toContain('bun lorcana build');
  });
});
