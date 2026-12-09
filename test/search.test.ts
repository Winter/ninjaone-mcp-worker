import { describe, expect, it } from 'vitest';
import { catalog } from '../src/catalog.ts';
import { searchTools } from '../src/search.ts';
import { HELD_OUT, TUNING, type SearchCase } from './search-queries.ts';

const top = (query: string, count = 5) => searchTools(query).hits.slice(0, count).map((hit) => hit.name);

/** How many phrases have one of their expected tools in the first five results. */
function hitCount(cases: SearchCase[]): { hits: number; misses: string[] } {
  const misses = cases.filter((item) => !top(item.query).some((name) => item.expect.includes(name))).map((item) => item.query);
  return { hits: cases.length - misses.length, misses };
}

describe('search phrases', () => {
  it('only expect tools that exist', () => {
    const names = new Set(catalog.tools.map((tool) => tool.name));
    const unknown = [...TUNING, ...HELD_OUT].flatMap((item) => item.expect).filter((name) => !names.has(name));
    expect(unknown).toEqual([]);
  });

  // The floors sit a little under what was measured, so a keyword change that
  // costs a phrase or two passes, and one that costs many does not.
  it('finds a right tool in the first five for the phrases used to choose keywords', () => {
    const { hits, misses } = hitCount(TUNING);
    expect(hits, `missed: ${misses.join(' | ')}`).toBeGreaterThanOrEqual(47);
  });

  it('does nearly as well on phrases that were not used to choose keywords', () => {
    const { hits, misses } = hitCount(HELD_OUT);
    expect(hits, `missed: ${misses.join(' | ')}`).toBeGreaterThanOrEqual(31);
  });
});

describe('keywords', () => {
  it('finds tools by words NinjaOne does not use', () => {
    expect(top('restart a computer', 1)).toEqual(['reboot_device']);
    expect(top('list customers')).toContain('get_organizations');
    expect(top('malware detections')).toContain('query_antivirus_threats');
  });

  it('never repeats a word the tool name already has', () => {
    for (const tool of catalog.tools) {
      const inName = new Set(tool.name.split('_'));
      expect((tool.keywords ?? []).filter((word) => inName.has(word)), tool.name).toEqual([]);
    }
  });

  it('gives every tool at least one extra word', () => {
    expect(catalog.tools.filter((tool) => !tool.keywords?.length).map((tool) => tool.name)).toEqual([]);
  });
});

describe('word forms', () => {
  it('treats plurals and endings alike', () => {
    expect(top('rebooting devices', 1)).toEqual(['reboot_device']);
    expect(top('patches')).toEqual(top('patch'));
    expect(top('policies', 1)).toEqual(top('policy', 1));
  });

  it('matches the start of a word', () => {
    expect(top('antivir')).toContain('query_antivirus_status');
  });

  it('only matches two-letter words whole', () => {
    const result = searchTools('os');
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.length).toBeLessThan(40);
    expect(searchTools('or organization').hits.length).toBe(searchTools('organization').hits.length);
  });
});

describe('typos', () => {
  it('reads a misspelt word as the nearest catalogue word and says so', () => {
    const result = searchTools('rebot devce');
    expect(result.hits[0]!.name).toBe('reboot_device');
    expect(result.corrections).toEqual([
      { from: 'rebot', to: ['reboot'] },
      { from: 'devce', to: ['device'] },
    ]);
    expect(result.unmatched).toEqual([]);
  });

  it('handles swapped letters', () => {
    const result = searchTools('anitvirus');
    expect(result.corrections).toEqual([{ from: 'anitvirus', to: ['antivirus'] }]);
    expect(result.hits.slice(0, 5).map((hit) => hit.name)).toContain('query_antivirus_status');
  });

  it('searches for the corrected word in all its forms', () => {
    const result = searchTools('tickts');
    expect(result.corrections).toEqual([{ from: 'tickts', to: ['tickets'] }]);
    expect(result.hits.map((hit) => hit.name)).toEqual(expect.arrayContaining(['get_ticket', 'get_ticket_board_tickets']));
  });

  it('corrects a misspelt word with an ending', () => {
    const result = searchTools('rebotting servrs');
    expect(result.corrections).toEqual([
      { from: 'rebotting', to: ['reboot'] },
      { from: 'servrs', to: ['server'] },
    ]);
    expect(result.hits[0]!.name).toBe('reboot_device');
  });

  it('settles on one word when one is clearly nearest', () => {
    expect(searchTools('thrats').corrections).toEqual([{ from: 'thrats', to: ['threats'] }]);
    expect(searchTools('organisaton').corrections).toEqual([{ from: 'organisaton', to: ['organisation'] }]);
  });

  it('does not guess when the word matches something as written', () => {
    expect(searchTools('device').corrections).toEqual([]);
    expect(searchTools('patch reboot ticket').corrections).toEqual([]);
  });

  it('ranks a guessed word below the same word spelt right', () => {
    const exact = searchTools('reboot').hits[0]!;
    const guessed = searchTools('rebot').hits[0]!;
    expect(guessed.name).toBe(exact.name);
    expect(guessed.score).toBeLessThan(exact.score);
  });

  it('does not guess at short words or nonsense', () => {
    for (const query of ['zzzz', 'nope', 'qqqq xyzw', 'xqzvwplm']) {
      const result = searchTools(query);
      expect(result.hits, query).toEqual([]);
      expect(result.corrections, query).toEqual([]);
    }
    expect(searchTools('nope').unmatched).toEqual(['nope']);
  });

  it('still answers from the words it does recognise', () => {
    const result = searchTools('reboot zzzz');
    expect(result.unmatched).toEqual(['zzzz']);
    expect(result.hits[0]!.name).toBe('reboot_device');
  });
});

describe('bounds', () => {
  it('returns nothing for an empty query or one of only filler words', () => {
    expect(searchTools('').hits).toEqual([]);
    expect(searchTools('show me all the').hits).toEqual([]);
    expect(searchTools('!!! ---').hits).toEqual([]);
  });

  it('corrects at most three words and reads at most twelve', () => {
    const result = searchTools('rebot devce pathces anitvirus sofware inventroy');
    expect(result.corrections.length).toBe(3);
    const long = searchTools(Array.from({ length: 40 }, (_, at) => `madeup${at}word`).join(' '));
    expect(long.unmatched.length).toBeLessThanOrEqual(12);
  });

  it('stays quick on a long line of nonsense', () => {
    const query = Array.from({ length: 200 }, (_, at) => `zq${at}xvwkjh`).join(' ');
    const started = performance.now();
    for (let run = 0; run < 20; run++) searchTools(query);
    expect((performance.now() - started) / 20).toBeLessThan(50);
  });
});
