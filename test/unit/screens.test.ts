// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { normaliseTopicUrl } from '../../src/lib/topic';
import { SessionManager } from '../../src/state/session';
import { Store } from '../../src/state/store';
import {
  renderAbout,
  renderCommentList,
  renderHome,
  renderProfile,
  renderTopic,
  renderTrust,
} from '../../src/ui/screens';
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
});
