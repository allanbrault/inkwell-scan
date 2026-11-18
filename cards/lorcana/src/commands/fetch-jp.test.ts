import { afterEach, beforeEach, describe, expect, test, spyOn } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  parseCookies,
  getCookieHeader,
  resetCookies,
  getToken,
  JP_SET_TO_SET_NUMBER,
  matchJapaneseCards,
  fetchJapaneseCards,
} from './fetch-jp';
import { checkMatchRegression } from '../utils/catalogGuard';
import { loadSettings } from '../config/settings';

describe('cookie handling', () => {
  beforeEach(() => resetCookies());
  afterEach(() => resetCookies());

  test('parses Set-Cookie headers into the cookie jar', () => {
    parseCookies(['session=abc123; Path=/; HttpOnly', 'csrf=tok; Secure']);
    expect(getCookieHeader()).toBe('session=abc123; csrf=tok');
  });

  test('later cookies overwrite earlier ones with the same name', () => {
    parseCookies(['session=old; Path=/']);
    parseCookies(['session=new; Path=/']);
    expect(getCookieHeader()).toBe('session=new');
  });

  test('empty jar yields empty header', () => {
    expect(getCookieHeader()).toBe('');
  });
});

describe('getToken (mocked fetch)', () => {
  beforeEach(() => resetCookies());
  afterEach(() => resetCookies());

  test('returns csrf token and stores cookies from the response', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      return new Response(JSON.stringify({ csrf: 'csrf-token-123' }), {
        headers: { 'Set-Cookie': 'sess=xyz; Path=/' },
      });
    }) as unknown as typeof fetch);
    try {
      const token = await getToken();
      expect(token).toBe('csrf-token-123');
      expect(getCookieHeader()).toBe('sess=xyz');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://www.takaratomy.co.jp/products/disneylorcana/api1.0/card-search/token.json');
      expect(init.method).toBe('POST');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('JP_SET_TO_SET_NUMBER', () => {
  test('both Fabled promo packs map to set 9', () => {
    expect(JP_SET_TO_SET_NUMBER['FABLED 物語のおもいで 特別プロモーションパックvol.1']).toBe(9);
    expect(JP_SET_TO_SET_NUMBER['FABLED 物語のおもいで 特別プロモーションパックvol.2']).toBe(9);
  });

  test('set 4 key uses the fullwidth right single quote', () => {
    expect(JP_SET_TO_SET_NUMBER['ＵＲＳＵＬＡ’Ｓ　ＲＥＴＵＲＮ　逆襲のアースラ']).toBe(4);
  });
});

describe('matchJapaneseCards', () => {
  const ids = (...list: string[]) => new Set(list);

  test('skips Takara records known to mix two cards', () => {
    const cards = [{ id: 2515, card_file: '161_DLCS11_ChiefTui_WeavingaTale_JA', sets: 'x', card_name: 'ヘン・ウェンの幻視' }];
    const r = matchJapaneseCards(cards, ids('11-161', '10-161'), false);
    expect(r.matchedCards).toHaveLength(0);
    expect(r.unmatchedCount).toBe(1);
  });

  test('prefers the DLCS prefix over the set-name map', () => {
    const cards = [{
      card_file: '032_DLCS3_something',
      sets: 'ＴＨＥ　ＦＩＲＳＴ　ＣＨＡＰＴＥＲ　物語のはじまり', // would map to set 1
      card_name: 'カード',
      version: 'バージョン',
      rules_text: 'rules',
      flavor_text: 'flavor',
    }];
    const r = matchJapaneseCards(cards, ids('3-32'), false);
    expect(r.matchedCards).toHaveLength(1);
    expect(r.matchedCards[0].card_id).toBe('3-32');
    expect(r.matchedCards[0].name).toBe('カード');
    expect(r.matchedCards[0].title).toBe('バージョン');
    expect(r.matchedCards[0].image_url).toBe(
      'https://www.takaratomy.co.jp/products/disneylorcana/cardlist/img/card/032_DLCS3_something.png'
    );
    expect(r.matchedCards[0].image_small_url).toBe('');
    expect(r.matchedBySet.get(3)).toBe(1);
  });

  test('strips leading zeros and keeps variant letters (004a -> 4a)', () => {
    const cards = [{ card_file: '004a_DLCS3_x', sets: 'whatever' }];
    const r = matchJapaneseCards(cards, ids('3-4a'), false);
    expect(r.matchedCards[0].card_id).toBe('3-4a');
  });

  test('falls back to set-name map when no DLCS prefix', () => {
    const cards = [{
      card_file: '012_DLCP_promo',
      sets: 'ＲＥＩＧＮ ＯＦ ＪＡＦＡＲ　ジャファーの王権',
    }];
    const r = matchJapaneseCards(cards, ids('8-12'), false);
    expect(r.matchedCards[0].card_id).toBe('8-12');
  });

  test('records unmapped set names as unmatched', () => {
    const cards = [{ card_file: undefined, sets: '未知のセット' }];
    const r = matchJapaneseCards(cards, ids(), false);
    expect(r.matchedCards).toHaveLength(0);
    expect(r.unmatchedCount).toBe(1);
    expect([...r.unmatchedSets]).toEqual(['未知のセット']);
  });

  test('mapped set but unparseable card_file counts as unmatched', () => {
    const cards = [{
      card_file: 'noprefix',
      sets: 'ＴＨＥ　ＦＩＲＳＴ　ＣＨＡＰＴＥＲ　物語のはじまり',
    }];
    const r = matchJapaneseCards(cards, ids('1-1'), false);
    expect(r.unmatchedCount).toBe(1);
    expect(r.unmatchedSets.size).toBe(0);
  });

  test('card id not in our catalog counts as unmatched', () => {
    const cards = [{ card_file: '001_DLCS1_x', sets: 'x' }];
    const r = matchJapaneseCards(cards, ids('2-1'), false);
    expect(r.matchedCards).toHaveLength(0);
    expect(r.unmatchedCount).toBe(1);
  });

  test('duplicate card ids are skipped (Fabled vol.1 + vol.2)', () => {
    const cards = [
      { card_file: '005_DLCS9_a', sets: 'FABLED 物語のおもいで 特別プロモーションパックvol.1' },
      { card_file: '005_DLCS9_b', sets: 'FABLED 物語のおもいで 特別プロモーションパックvol.2' },
    ];
    const r = matchJapaneseCards(cards, ids('9-5'), false);
    expect(r.matchedCards).toHaveLength(1);
    expect(r.matchedBySet.get(9)).toBe(1);
    // duplicates are neither matched twice nor counted as unmatched
    expect(r.unmatchedCount).toBe(0);
  });

  test('missing text fields default to empty strings', () => {
    const cards = [{ card_file: '001_DLCS1_x', sets: 'x' }];
    const r = matchJapaneseCards(cards, ids('1-1'), false);
    expect(r.matchedCards[0]).toEqual({
      card_id: '1-1',
      name: '',
      title: '',
      rules_text: '',
      flavor_text: '',
      image_url: 'https://www.takaratomy.co.jp/products/disneylorcana/cardlist/img/card/001_DLCS1_x.png',
      image_small_url: '',
    });
  });
});

describe('fetchJapaneseCards without cards_all.json', () => {
  test('warns and returns without touching the network', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lorcana-jp-'));
    const savedOutput = process.env.LORCANA_OUTPUT_DIR;
    process.env.LORCANA_OUTPUT_DIR = tmp; // empty dir: no cards_all.json
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      throw new Error('network must not be called');
    }) as unknown as typeof fetch);
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await fetchJapaneseCards(loadSettings(), false);
      expect(fetchSpy).not.toHaveBeenCalled();
      const warned = warnSpy.mock.calls.map(c => String(c[0]));
      expect(warned.some(w => w.includes('Could not load cards_all.json'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
      logSpy.mockRestore();
      if (savedOutput === undefined) delete process.env.LORCANA_OUTPUT_DIR;
      else process.env.LORCANA_OUTPUT_DIR = savedOutput;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});


describe('getToken error handling', () => {
  beforeEach(() => resetCookies());
  afterEach(() => resetCookies());

  test('throws on a non-2xx token response', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () =>
      new Response('nope', { status: 503, statusText: 'Service Unavailable' })) as unknown as typeof fetch);
    try {
      expect(getToken()).rejects.toThrow(/HTTP 503/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('throws when the body carries no csrf field', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () =>
      new Response(JSON.stringify({ status: 403 }))) as unknown as typeof fetch);
    try {
      expect(getToken()).rejects.toThrow(/no csrf field/);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('checkMatchRegression', () => {
  test('rejects an empty match set even with no previous catalog', () => {
    expect(checkMatchRegression(null, 0, 'catalog_ja.json')).toMatch(/matched 0 cards/);
  });

  test('allows any non-empty count when there is no previous catalog', () => {
    expect(checkMatchRegression(null, 1, 'catalog_ja.json')).toBeNull();
    expect(checkMatchRegression(0, 12, 'catalog_ja.json')).toBeNull();
  });

  test('allows a count at or above the 90% floor', () => {
    expect(checkMatchRegression(2499, 2499, 'catalog_ja.json')).toBeNull();
    expect(checkMatchRegression(2499, 2500, 'catalog_ja.json')).toBeNull();
    expect(checkMatchRegression(2499, 2250, 'catalog_ja.json')).toBeNull();
  });

  test('rejects a count below the 90% floor', () => {
    const msg = checkMatchRegression(2499, 1200, 'catalog_ja.json');
    expect(msg).toMatch(/down from 2499/);
    expect(msg).toMatch(/refusing to overwrite/);
  });
});
