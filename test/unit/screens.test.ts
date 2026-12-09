// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { normaliseTopicUrl } from '../../src/lib/topic';
import { SessionManager } from '../../src/state/session';
import { Store } from '../../src/state/store';
import {
  countTree,
  renderAbout,
  renderCommentList,
  renderHome,
  renderProfile,
  renderTopic,
  renderTrust,
  sliceTree,
} from '../../src/ui/screens';
import type { CommentView } from '../../src/state/store';
import type { ServerContext } from '../../src/ui/context';

function context(): ServerContext {
  const store = new Store(
    { relays: [], sort: 'trust', hideUntrusted: false, showLowWork: true },
    () => {
      throw new Error('WebSocket не нужен в этом тесте');
    },
  );
  const session = new SessionManager();
  return { store, session, notify: vi.fn() };
}

describe('экраны рендерятся без исключений', () => {
  it('главная', () => {
    const html = renderHome(context());
    expect(html).toContain('Откройте');
    expect(html).toContain('lookup-form');
  });

  it('тема без комментариев и без входа', () => {
    const ctx = context();
    const topic = normaliseTopicUrl('https://example.com/article')!;
    const html = renderTopic(ctx, topic);
    expect(html).toContain('Комментарии');
    expect(html).toContain('Войти по ключу');
    expect(html).toContain('https://example.com/article');
  });

  it('тема со входом показывает композер', () => {
    const ctx = context();
    ctx.session.create({ name: 'Тест', about: '' });
    ctx.session.updateProfile({ name: 'Тест' });
    const topic = normaliseTopicUrl('https://example.com/article')!;
    const html = renderTopic(ctx, topic);
    expect(html).toContain('id="composer"');
    expect(html).toContain('Опубликовать');
  });

  it('профиль', () => {
    const ctx = context();
    const created = ctx.session.create({ name: 'Автор', about: 'О себе' });
    ctx.session.updateProfile({ name: 'Автор' });
    const html = renderProfile(ctx, created.keyPair.publicKey);
    expect(html).toContain('Автор');
    expect(html).toContain('npub');
  });

  it('«как это работает» и сеть доверия', () => {
    const ctx = context();
    expect(renderAbout(ctx)).toContain('Как работает Ветка');
    expect(renderTrust(ctx)).toContain('Войти по ключу');
    ctx.session.create({ name: 'Я', about: '' });
    expect(renderTrust(ctx)).toContain('узлов в графе');
  });

  it('пустой список комментариев', () => {
    const ctx = context();
    const topic = normaliseTopicUrl('https://example.com/a')!;
    expect(renderCommentList(ctx, [], topic)).toContain('Комментариев пока нет');
  });

  it('экранирует пользовательский текст', () => {
    const ctx = context();
    const topic = normaliseTopicUrl('https://example.com/a')!;
    const html = renderTopic(ctx, topic);
    expect(html).not.toContain('<script>');
    const evil = normaliseTopicUrl('https://example.com/<script>alert(1)</script>');
    // Некорректная ссылка не должна стать темой вовсе.
    expect(evil === null || !renderTopic(ctx, evil).includes('<script>alert')).toBe(true);
  });

  it('без входа уровни доверия не показываются', () => {
    const ctx = context();
    const topic = normaliseTopicUrl('https://example.com/a')!;
    const id = 'd'.repeat(64);
    const view: CommentView = {
      event: { id, pubkey: 'a'.repeat(64), created_at: 1, kind: 1111, tags: [], content: 'текст', sig: 'b'.repeat(128) },
      parsed: { id, pubkey: 'a'.repeat(64), createdAt: 1, content: 'текст', parentId: null, parentPubkey: null, topic: topic.id, topicKind: 'web', title: null },
      difficulty: 8,
      required: 20,
      standing: { trust: 0, distance: -1, tier: 'unknown' },
      admission: { accepted: false, difficulty: 8, required: 20, reason: 'insufficient-work' },
      score: 0,
      replies: [],
    };
    const html = renderCommentList(ctx, [view], topic);
    expect(html).not.toContain('неизвестный');
    expect(html).not.toContain('мало работы');
    // Работа всё равно видна: это факт о событии, а не оценка доверия.
    expect(html).toContain('8 бит');
  });

  it('со входом уровни доверия и пометки возвращаются', () => {
    const ctx = context();
    const created = ctx.session.create({ name: 'Я', about: '' });
    ctx.store.setRoot(created.keyPair.publicKey);
    const topic = normaliseTopicUrl('https://example.com/a')!;
    const id = 'e'.repeat(64);
    const view: CommentView = {
      event: { id, pubkey: 'a'.repeat(64), created_at: 1, kind: 1111, tags: [], content: 'текст', sig: 'b'.repeat(128) },
      parsed: { id, pubkey: 'a'.repeat(64), createdAt: 1, content: 'текст', parentId: null, parentPubkey: null, topic: topic.id, topicKind: 'web', title: null },
      difficulty: 4,
      required: 20,
      standing: { trust: 0, distance: -1, tier: 'unknown' },
      admission: { accepted: false, difficulty: 4, required: 20, reason: 'insufficient-work' },
      score: 0,
      replies: [],
    };
    const html = renderCommentList(ctx, [view], topic);
    expect(html).toContain('неизвестный');
    expect(html).toContain('мало работы');
  });

  it('обрезает дерево по бюджету, сохраняя структуру', () => {
    const topic = normaliseTopicUrl('https://example.com/a')!;
    const view = (id: string, replies: ReturnType<typeof sliceTree> = []): CommentView => ({
      event: {
        id: id.padEnd(64, '0'),
        pubkey: 'a'.repeat(64),
        created_at: 1,
        kind: 1111,
        tags: [['I', topic.id]],
        content: `текст ${id}`,
        sig: 'b'.repeat(128),
      },
      parsed: {
        id: id.padEnd(64, '0'),
        pubkey: 'a'.repeat(64),
        createdAt: 1,
        content: `текст ${id}`,
        parentId: null,
        parentPubkey: null,
        topic: topic.id,
        topicKind: 'web',
        title: null,
      },
      difficulty: 0,
      required: 8,
      standing: { trust: 0, distance: -1, tier: 'unknown' },
      admission: { accepted: false, difficulty: 0, required: 8, reason: 'no-work' },
      score: 0,
      replies,
    });

    const tree = [view('one', [view('one-a', [view('one-a-1')])]), view('two'), view('three')];
    expect(countTree(tree)).toBe(5);
    expect(countTree(sliceTree(tree, 2))).toBe(2);
    expect(countTree(sliceTree(tree, 3))).toBe(3);
    // Обход в глубину: при бюджете 2 попадают родитель и его первый ответ,
    // но не ответ на ответ — и ни один ответ не появляется без родителя.
    const sliced = sliceTree(tree, 2);
    expect(sliced).toHaveLength(1);
    expect(sliced[0]?.replies).toHaveLength(1);
    expect(sliced[0]?.replies[0]?.replies).toHaveLength(0);
    expect(countTree(sliceTree(tree, Infinity))).toBe(5);
  });

  it('в обрезанном списке есть кнопка «показать все»', () => {
    const ctx = context();
    const topic = normaliseTopicUrl('https://example.com/a')!;
    const makeView = (id: string): CommentView => ({
      event: { id, pubkey: 'a'.repeat(64), created_at: 1, kind: 1111, tags: [], content: id, sig: 'b'.repeat(128) },
      parsed: { id, pubkey: 'a'.repeat(64), createdAt: 1, content: id, parentId: null, parentPubkey: null, topic: topic.id, topicKind: 'web', title: null },
      difficulty: 0,
      required: 8,
      standing: { trust: 0, distance: -1, tier: 'unknown' },
      admission: { accepted: false, difficulty: 0, required: 8, reason: 'no-work' },
      score: 0,
      replies: [],
    });
    const views = Array.from({ length: 10 }, (_, index) => makeView(`${index}`.padStart(64, 'c')));
    const html = renderCommentList(ctx, views, topic, 4);
    expect(html).toContain('data-show-all');
    expect(html).toContain('Показано 4 из 10');
  });
});
