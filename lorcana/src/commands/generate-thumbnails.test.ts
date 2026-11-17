import { describe, expect, test } from 'bun:test';
import { filterValidTasks, type ThumbnailTask } from './generate-thumbnails';

function task(overrides: Partial<ThumbnailTask>): ThumbnailTask {
  return {
    cardId: '1-1',
    language: 'en',
    fullPath: '/img/cards/en/full/1-1.jpg',
    thumbnailPath: '/img/cards/en/thumbnail/1-1.jpg',
    ...overrides,
  };
}

describe('filterValidTasks', () => {
  test('drops tasks without analyzed dimensions', () => {
    const tasks = [task({}), task({ cardId: '1-2', sourceWidth: 800, sourceHeight: 1100 })];
    const valid = filterValidTasks(tasks, 0, false);
    expect(valid.map(t => t.cardId)).toEqual(['1-2']);
  });

  test('permissive mode (minWidth 0) keeps small images', () => {
    const tasks = [task({ sourceWidth: 100, sourceHeight: 140 })];
    expect(filterValidTasks(tasks, 0, false)).toHaveLength(1);
  });

  test('strict minWidth drops images below the threshold', () => {
    const tasks = [
      task({ cardId: 'small', sourceWidth: 300, sourceHeight: 420 }),
      task({ cardId: 'big', sourceWidth: 800, sourceHeight: 1100 }),
    ];
    expect(filterValidTasks(tasks, 400, false).map(t => t.cardId)).toEqual(['big']);
  });

  test('allow-upscale keeps images below minWidth', () => {
    const tasks = [task({ cardId: 'small', sourceWidth: 300, sourceHeight: 420 })];
    expect(filterValidTasks(tasks, 400, true).map(t => t.cardId)).toEqual(['small']);
  });

  test('images at exactly minWidth pass in strict mode', () => {
    const tasks = [task({ sourceWidth: 400, sourceHeight: 560 })];
    expect(filterValidTasks(tasks, 400, false)).toHaveLength(1);
  });
});
