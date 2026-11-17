import { describe, expect, test, spyOn } from 'bun:test';
import { resolveFetchSources, countCatalogCards, createFetchCommand, executeFetchCommand, hasChineseFetchers } from './fetch-api';

// zh is a source only in a build that registers the Chinese fetchers; these
// tests run in both (the public copy has none).
const withZh = await hasChineseFetchers();
const sourcesLine = `  -s, --source <source>   Fetch specific source: all (default), ravensburger, jp${withZh ? ', zh' : ''}`;

describe('resolveFetchSources', () => {
  test('defaults to all sources except zh', () => {
    const r = resolveFetchSources({});
    expect(r.source).toBe('all');
    expect(r.valid).toBe(true);
    expect(r.fetchRavensburger).toBe(true);
    expect(r.fetchJp).toBe(true);
    expect(r.fetchZh).toBe(false); // zh is skipped unless explicitly requested
  });

  test('--language implies ravensburger, overriding --source', () => {
    const r = resolveFetchSources({ language: 'en', source: 'jp' });
    expect(r.source).toBe('ravensburger');
    expect(r.valid).toBe(true);
    expect(r.fetchRavensburger).toBe(true);
    expect(r.fetchJp).toBe(false);
    expect(r.fetchZh).toBe(false);
  });

  test('source ravensburger fetches only ravensburger', () => {
    const r = resolveFetchSources({ source: 'ravensburger' });
    expect(r.fetchRavensburger).toBe(true);
    expect(r.fetchJp).toBe(false);
    expect(r.fetchZh).toBe(false);
  });

  test('source jp fetches only jp', () => {
    const r = resolveFetchSources({ source: 'jp' });
    expect(r.fetchRavensburger).toBe(false);
    expect(r.fetchJp).toBe(true);
    expect(r.fetchZh).toBe(false);
  });

  test('source zh fetches only zh', () => {
    const r = resolveFetchSources({ source: 'zh' });
    expect(r.fetchRavensburger).toBe(false);
    expect(r.fetchJp).toBe(false);
    expect(r.fetchZh).toBe(true);
  });

  test('invalid source flagged with valid=false', () => {
    const r = resolveFetchSources({ source: 'bogus' });
    expect(r.valid).toBe(false);
    expect(r.source).toBe('bogus');
    expect(r.validSources).toEqual(['all', 'ravensburger', 'jp', 'zh']);
  });

  test('without the Chinese fetchers zh is not a source', () => {
    const r = resolveFetchSources({ source: 'zh' }, false);
    expect(r.valid).toBe(false);
    expect(r.validSources).toEqual(['all', 'ravensburger', 'jp']);
    expect(resolveFetchSources({}, false).fetchZh).toBe(false);
  });
});

describe('countCatalogCards', () => {
  test('sums array categories and ignores non-arrays', () => {
    expect(countCatalogCards({
      characters: [1, 2, 3],
      actions: [1],
      meta: { not: 'an array' },
      count: 42,
    })).toBe(4);
  });

  test('empty record counts zero', () => {
    expect(countCatalogCards({})).toBe(0);
  });
});

describe('createFetchCommand (raw-args commander factory)', () => {
  test('has the legacy name and description', () => {
    const cmd = createFetchCommand();
    expect(cmd.name()).toBe('fetch');
    expect(cmd.description()).toBe('[1] Fetch and cache API data from Ravensburger');
  });

  test('-h flows through to the legacy help printer without fetching anything', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const cmd = createFetchCommand();
      await cmd.parseAsync(['-h'], { from: 'user' });
      const lines = logSpy.mock.calls.map(c => c[0]);
      expect(lines[0]).toBe('lorcana-cli fetch - Fetch fresh card data from all sources');
      expect(lines).toContain('  bun lorcana fetch [options]');
      expect(lines).toContain(sourcesLine);
      expect(lines.some(l => String(l).includes('--source zh'))).toBe(withZh);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('--help long form also prints legacy help', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const cmd = createFetchCommand();
      await cmd.parseAsync(['--help'], { from: 'user' });
      const lines = logSpy.mock.calls.map(c => c[0]);
      expect(lines[0]).toBe('lorcana-cli fetch - Fetch fresh card data from all sources');
    } finally {
      logSpy.mockRestore();
    }
  });

  test('mixed flags still reach the help short-circuit (raw tokens forwarded in order)', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const cmd = createFetchCommand();
      // -l/-s/-v are parsed by safeParseArgs inside the executor; -h short-circuits before any fetch
      await cmd.parseAsync(['-l', 'en', '-s', 'jp', '-v', '-h'], { from: 'user' });
      const lines = logSpy.mock.calls.map(c => c[0]);
      expect(lines[0]).toBe('lorcana-cli fetch - Fetch fresh card data from all sources');
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('executeFetchCommand', () => {
  test('--help prints legacy help and returns', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await executeFetchCommand(['--help']);
      const lines = logSpy.mock.calls.map(c => c[0]);
      expect(lines[0]).toBe('lorcana-cli fetch - Fetch fresh card data from all sources');
    } finally {
      logSpy.mockRestore();
    }
  });

  test('invalid --source logs an error and exits 1', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(executeFetchCommand(['--source', 'bogus'])).rejects.toThrow('exit:1');
      const errs = errSpy.mock.calls.map(c => String(c[0]));
      const valid = withZh ? 'all, ravensburger, jp, zh' : 'all, ravensburger, jp';
      expect(errs.some(e => e.includes(`Invalid source: bogus. Must be one of: ${valid}`))).toBe(true);
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
