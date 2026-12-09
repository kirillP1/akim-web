import { describe, expect, it } from 'vitest';
import { normaliseTopicUrl, topicFallbackLabel, topicKey } from '../../src/lib/topic';
import { buildCommentEvent, parseComment } from '../../src/nostr/comments';
import { signEvent } from '../../src/nostr/event';
import { createKeyPair } from '../../src/nostr/keys';

const pair = createKeyPair();

describe('идентификатор темы — нормализация ссылки', () => {
  it('приводит хост и схему к нижнему регистру', () => {
    expect(normaliseTopicUrl('HTTPS://Example.COM/Article')?.id).toBe('https://example.com/Article');
  });

  it('отбрасывает фрагмент', () => {
    expect(normaliseTopicUrl('https://example.com/a#section-3')?.id).toBe('https://example.com/a');
  });

  it('убирает завершающую косую черту, но сохраняет корень', () => {
    expect(normaliseTopicUrl('https://example.com/a/')?.id).toBe('https://example.com/a');
    expect(normaliseTopicUrl('https://example.com/')?.id).toBe('https://example.com/');
  });

  it('сортирует параметры и выкидывает метки', () => {
    const result = normaliseTopicUrl('https://example.com/a?b=2&a=1&utm_source=x&fbclid=y');
    expect(result?.id).toBe('https://example.com/a?a=1&b=2');
  });

  it('одна и та же страница в разном виде даёт один и тот же id', () => {
    const variants = [
      'https://example.com/post?utm_source=twitter&id=7',
      'HTTPS://EXAMPLE.com/post/?id=7#comments',
      'https://example.com/post?id=7',
    ];
    const ids = variants.map((variant) => normaliseTopicUrl(variant)?.id);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toBe('https://example.com/post?id=7');
  });

  it('не считает темой не-http ссылки и мусор', () => {
    expect(normaliseTopicUrl('ftp://example.com/a')).toBeNull();
    expect(normaliseTopicUrl('javascript:alert(1)')).toBeNull();
    expect(normaliseTopicUrl('пример')).toBeNull();
    expect(normaliseTopicUrl('https://localhost/a')).toBeNull();
    expect(normaliseTopicUrl('https://example.com/a b')).toBeNull();
    expect(normaliseTopicUrl('https://user:pass@example.com/a')).toBeNull();
    expect(normaliseTopicUrl('https://[::1]/a')).toBeNull();
  });

  it('извлекает хост и строит ключ темы', () => {
    const topic = normaliseTopicUrl('https://www.example.com/path/file-name.html');
    expect(topic?.host).toBe('www.example.com');
    expect(topic).not.toBeNull();
    expect(topicKey(topic!)).toHaveLength(64);
    expect(topicFallbackLabel(topic!)).toBe('example.com — file name');
  });
});

describe('комментарии NIP-22 для веб-темы', () => {
  const topic = normaliseTopicUrl('https://example.com/article')!;

  it('собирает теги верхнего уровня: I/i и K/k, без p', () => {
    const event = buildCommentEvent({ topic, content: 'Привет' }, pair.publicKey, 1700000000);
    const names = event.tags.map((tag) => tag[0]);
    expect(names).toContain('I');
    expect(names).toContain('K');
    expect(names).toContain('i');
    expect(names).toContain('k');
    expect(names).not.toContain('p');
    expect(event.kind).toBe(1111);
    expect(event.content).toBe('Привет');
  });

  it('в ответе указывает родителя в e и его автора в p', () => {
    const event = buildCommentEvent(
      { topic, content: 'Ответ', parent: { id: 'a'.repeat(64), pubkey: 'b'.repeat(64) } },
      pair.publicKey,
    );
    expect(event.tags).toContainEqual(['e', 'a'.repeat(64), '', 'b'.repeat(64)]);
    expect(event.tags).toContainEqual(['p', 'b'.repeat(64)]);
    expect(event.tags).toContainEqual(['I', 'https://example.com/article']);
  });

  it('разбирает событие обратно, включая родителя', () => {
    const parent = { id: 'c'.repeat(64), pubkey: 'd'.repeat(64) };
    const signed = signEvent(
      buildCommentEvent({ topic, content: 'Ответ', parent }, pair.publicKey, 1700000000),
      pair.secretKey,
    );
    const parsed = parseComment(signed);
    expect(parsed).toEqual({
      id: signed.id,
      pubkey: pair.publicKey,
      createdAt: 1700000000,
      content: 'Ответ',
      parentId: parent.id,
      parentPubkey: parent.pubkey,
      topic: 'https://example.com/article',
      topicKind: 'web',
      title: null,
    });
  });

  it('не считает комментарием событие другого вида', () => {
    const signed = signEvent(
      { pubkey: pair.publicKey, created_at: 1, kind: 1, tags: [], content: 'заметка' },
      pair.secretKey,
    );
    expect(parseComment(signed)).toBeNull();
  });

  it('не считает комментарием событие без ссылки на тему', () => {
    const signed = signEvent(
      { pubkey: pair.publicKey, created_at: 1, kind: 1111, tags: [['K', 'web']], content: 'мусор' },
      pair.secretKey,
    );
    expect(parseComment(signed)).toBeNull();
  });

  it('помещает заголовок темы в отдельный тег, не портя content', () => {
    const event = buildCommentEvent({ topic, content: 'текст' }, pair.publicKey);
    const withTitle = event.tags.concat([['title', 'Статья про Nostr']]);
    const signed = signEvent({ ...event, tags: withTitle }, pair.secretKey);
    const parsed = parseComment(signed);
    expect(parsed?.title).toBe('Статья про Nostr');
    expect(parsed?.content).toBe('текст');
  });
});
