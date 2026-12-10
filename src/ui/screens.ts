/**
 * Экраны приложения. Каждая функция возвращает строку HTML; обработчики
 * навешиваются делегированием в main.ts по data-атрибутам.
 */

import { normaliseTopicUrl, topicDisplayHost, type Topic } from '../lib/topic';
import { COMMENT_WORK_BITS } from '../nostr/pow';
import type { CommentView, OpenedTopic } from '../state/store';
import { compareCounterpartyCounts } from '../trust/counterparties';
import type { ServerContext } from './context';
import { absoluteTime, attr, escapeHtml, groupDigits, initial, plural, relativeTime, safeUrl } from './format';

const ICONS = ['≋', '✿', '◇', '✦', '❖', '◈'];

function iconFor(host: string): string {
    let hash = 0;
    for (const char of host) hash = (hash * 31 + char.charCodeAt(0)) % 997;
    return ICONS[hash % ICONS.length] as string;
}

function colourFor(host: string): string {
    let hash = 0;
    for (const char of host) hash = (hash * 17 + char.charCodeAt(0)) % 997;
    return ['', 'mint', 'pink'][hash % 3] as string;
}

export function topicIcon(topic: Topic): string {
    return `<span class="topic-icon ${colourFor(topic.host)}" aria-hidden="true">${iconFor(topic.host)}</span>`;
}

function trustLabel(count: number | null): string {
    return count === null ? 'Нет данных' : `${groupDigits(count)} ${plural(count, 'контрагент', 'контрагента', 'контрагентов')}`;
}

/**
 * Имя автора. Для своего ключа берётся локальный профиль из сессии: пока
 * событие kind 0 не вернулось с релеев, в кэше профилей его ещё нет, и вместо
 * имени показывался бы обрезок ключа.
 */
function authorName(ctx: ServerContext, pubkey: string): string {
    const profile = ctx.store.profiles.get(pubkey);
    if (profile?.name) return profile.name;
    const session = ctx.session.session;
    if (session && session.keyPair.publicKey === pubkey && session.profile.name) return session.profile.name;
    return `${pubkey.slice(0, 6)}…${pubkey.slice(-4)}`;
}

/** Профиль с учётом локальной сессии. */
function profileOf(ctx: ServerContext, pubkey: string) {
    const session = ctx.session.session;
    const stored = ctx.store.profiles.get(pubkey);
    return stored ?? (session?.keyPair.publicKey === pubkey ? session.profile : undefined);
}

export function renderHome(ctx: ServerContext): string {
    const topics = ctx.store.topics();
    const hasSession = Boolean(ctx.session.session);

    return `
        <section class="hero">
            <div>
                <h1>Откройте<br><span>обсуждение</span></h1>
                <p>Вставьте ссылку на страницу, чтобы открыть её обсуждение. Комментарии хранятся на выбранных вами релеях Nostr.</p>
                <form id="lookup-form">
                    <label for="target-link">Ссылка на источник</label>
                    <div class="lookup">
                        <input id="target-link" name="target" type="url" placeholder="https://…" maxlength="2048" required
                            aria-describedby="lookup-help">
                        <button class="button primary" type="submit">Открыть <span aria-hidden="true">→</span></button>
                    </div>
                    <small id="lookup-help">Одна и та же ссылка всегда ведёт в одну и ту же тему.</small>
                </form>
            </div>
            <div class="diagram" aria-hidden="true">
                <div class="bubble"><i></i><b></b></div>
                <div class="bubble"><i></i><b></b></div>
                <div class="bubble"><i></i><b></b></div>
            </div>
        </section>

        <section aria-labelledby="topics-title">
            <div class="section-head">
                <h2 id="topics-title">Мои обсуждения</h2>
                <div class="row">
                    <button class="button secondary" type="button" data-open="trust">Сеть доверия</button>
                    <button class="button primary" type="button" data-open="new-topic">Открыть обсуждение</button>
                </div>
            </div>
            ${topics.length === 0 ? renderEmptyTopics(ctx) : `<div class="cards">${topics.map(renderTopicCard).join('')}</div>`}
        </section>
        ${hasSession ? '' : renderReadOnlyNote()}
    `;
}

function renderEmptyTopics(ctx: ServerContext): string {
    const hasRelays = ctx.store.getSettings().relays.length > 0;
    return `
        <div class="panel empty">
            <strong>Вы ещё не открывали обсуждения</strong>
            <p>Откройте обсуждение по ссылке. Тема появится здесь.</p>
            ${hasRelays ? '' : `<div class="row" style="justify-content:center; margin-top:16px">
                <button class="button secondary" type="button" data-open="relays">Выбрать релей</button>
            </div>`}
        </div>`;
}

function renderReadOnlyNote(): string {
    return `
        <section class="section-head" aria-labelledby="read-note-title">
            <h2 id="read-note-title" style="font-size:1.05rem">Читать может любой, писать — владелец ключа</h2>
        </section>
        <div class="panel">
            <p>Комментарии хранятся на открытых релеях Nostr. Чтобы оставить свой, создайте ключ — это одна кнопка,
                и никакой почты. Ключ остаётся у вас: подпись комментария проверяется математикой, а не сервером.</p>
            <div class="row profile-actions">
                <button class="button primary" type="button" data-open="login">Создать ключ</button>
                <button class="button secondary" type="button" data-open="trust">Посмотреть, как работает доверие</button>
            </div>
        </div>`;
}

function renderTopicCard(entry: OpenedTopic): string {
    const topic = normaliseTopicUrl(entry.url);
    if (!topic) return '';
    const title = entry.title || topicDisplayHost(topic);
    return `
        <a class="card" href="#/thread/${encodeURIComponent(topic.id)}">
            ${topicIcon(topic)}
            <small>${escapeHtml(topicDisplayHost(topic))}</small>
            <h3>${escapeHtml(title)}</h3>
            <p>${escapeHtml(topic.id.replace(/^https?:\/\//, ''))}</p>
        </a>`;
}

export function renderTopic(ctx: ServerContext, topic: Topic): string {
    const views = ctx.store.collectTopicViews(topic);
    const total = ctx.store.topicCount(topic);
    const title = ctx.store.topicTitle(topic) ?? topicDisplayHost(topic);
    const host = safeUrl(topic.id);
    const session = ctx.session.session;
    const relays = ctx.store.getRelayStates();
    const open = relays.filter((relay) => relay.status === 'open').length;

    return `
        <div class="page">
            <nav class="breadcrumb" aria-label="Путь">
                <a class="text-link" href="#/">Обсуждения</a><span aria-hidden="true">/</span>
                <span aria-current="page">Тема</span>
            </nav>

            <section class="panel details">
                <div>
                    ${topicIcon(topic)}
                    <h1 class="page-title" id="thread-topic-title">${escapeHtml(title)}</h1>
                    <p>Обсуждение страницы. Тема определяется ссылкой, а не сервером.</p>
                </div>
                <dl>
                    <dt>Источник</dt>
                    <dd class="source-url">${host
                        ? `<a class="text-link" href="${attr(host)}" target="_blank" rel="noopener noreferrer">${escapeHtml(topic.id)} ↗</a>`
                        : escapeHtml(topic.id)}</dd>
                    <dt>Загружено комментариев</dt><dd id="topic-total">${total}</dd>
                    <dt>Релеи</dt><dd id="topic-relays">${open} из ${relays.length} подключено</dd>
                </dl>
                <div class="row">
                    <button class="button secondary" type="button" data-open="filters">Сортировка</button>
                    <button class="button secondary" type="button" data-open="trust">Доверие</button>
                    <button class="quiet" type="button" id="share-topic">Скопировать ссылку</button>
                </div>
            </section>

            <section aria-labelledby="thread-title">
                <div class="section-head">
                    <h2 id="thread-title">Комментарии · <span id="comment-count">${total}</span></h2>
                    ${session
                        ? `<span class="comment-meta">вы пишете как <strong>${escapeHtml(authorName(ctx, session.keyPair.publicKey))}</strong></span>`
                        : '<button class="button secondary" type="button" data-open="login">Войти по ключу</button>'}
                </div>

                ${session ? renderComposer(ctx, null) : renderLoginPrompt()}

                <div id="thread-comments" aria-live="polite">
                    ${views.length === 0 ? renderEmptyThread(ctx) : renderCommentList(ctx, ctx.store.topicTree(topic), topic)}
                </div>
            </section>
        </div>`;
}

function renderLoginPrompt(): string {
    return `
        <div class="panel composer row" id="registration-prompt">
            <p>Читать можно без ключа. Чтобы ответить — войдите по ключу или создайте новый.</p>
            <button class="button secondary" type="button" data-open="login">Войти по ключу</button>
        </div>`;
}

export function renderEmptyThread(ctx: ServerContext): string {
    const configured = ctx.store.getSettings().relays.length;
    const connected = ctx.store.getRelayStates().some(({ status }) => status === 'open');
    const status = configured === 0
        ? 'Выберите релей, чтобы загрузить комментарии и участвовать в обсуждении.'
        : !connected
          ? 'Нет соединения с выбранными релеями.'
          : ctx.store.isLoading ? 'Загружаем комментарии…' : 'С подключённых релеев комментарии пока не получены.';
    return `
        <div class="panel empty">
            <p>${status}</p>
            ${connected ? '' : '<button class="button secondary" type="button" data-open="relays">Мои релеи</button>'}
        </div>`;
}

export function renderComposer(ctx: ServerContext, parent: CommentView | null): string {
    const session = ctx.session.session;
    if (!session) return renderLoginPrompt();
    return `
        <form id="composer" class="panel composer" data-parent="${parent ? attr(parent.event.id) : ''}"
            data-parent-pubkey="${parent ? attr(parent.event.pubkey) : ''}">
            <div class="composer-top">
                <label for="comment-text" id="composer-label">${parent ? `Ответ для ${escapeHtml(authorName(ctx, parent.event.pubkey))}` : 'Новый комментарий'}</label>
                <span class="counter" id="comment-counter">0 / 2000</span>
            </div>
            <textarea id="comment-text" name="text" maxlength="2000" required
                placeholder="Поделитесь мыслью"></textarea>
            <div class="row">
                <button class="button primary" type="submit" id="publish-button">Опубликовать</button>
                <button class="quiet" id="cancel-reply" type="button" ${parent ? '' : 'hidden'}>Отменить ответ</button>
            </div>
            <small class="compose-hint">Перед отправкой браузер выполнит короткую проверку от спама (${COMMENT_WORK_BITS} бит, NIP-13).</small>
            <div class="mining" id="mining" hidden>
                <div class="mining-bar"><div class="mining-fill" id="mining-fill"></div></div>
                <div class="mining-text"><span id="mining-status">Ищу доказательство работы…</span><span id="mining-rate"></span></div>
            </div>
        </form>`;
}

export function renderCommentList(ctx: ServerContext, views: CommentView[], topic: Topic, budget = Number.POSITIVE_INFINITY): string {
    if (views.length === 0) return renderEmptyThread(ctx);
    const sliced = sliceTree(views, budget);
    const hidden = countTree(views) - countTree(sliced);
    return `
        <div class="tree">${sliced.map((view) => renderComment(ctx, view, topic)).join('')}</div>
        ${hidden > 0
            ? `<div class="panel more-panel">
                   <p>Показано ${countTree(sliced)} из ${countTree(views)} комментариев — остальные свёрнуты, чтобы страница не тормозила.</p>
                   <button class="button secondary" type="button" data-show-all>Показать все ${countTree(views)}</button>
               </div>`
            : ''}`;
}

/** Обрезает дерево по бюджету узлов, сохраняя структуру ответов. */
export function sliceTree(views: CommentView[], budget: number): CommentView[] {
    if (!Number.isFinite(budget)) return views;
    let left = budget;
    const walk = (list: CommentView[]): CommentView[] => {
        const result: CommentView[] = [];
        for (const view of list) {
            if (left <= 0) return result;
            left -= 1;
            result.push({ ...view, replies: walk(view.replies) });
        }
        return result;
    };
    return walk(views);
}

export function countTree(views: CommentView[]): number {
    let total = 0;
    for (const view of views) total += 1 + countTree(view.replies);
    return total;
}

export function renderComment(ctx: ServerContext, view: CommentView, topic: Topic): string {
    const name = authorName(ctx, view.event.pubkey);
    const session = ctx.session.session;
    const isOwn = session?.keyPair.publicKey === view.event.pubkey;
    const counts = ctx.store.reactionCounts(view.event.id);
    const myVote = session ? ctx.store.reaction(view.event.id, session.keyPair.publicKey)?.vote : undefined;
    const commentId = attr(view.event.id);

    return `
        <ul style="list-style:none;padding:0;margin:0">
            <li>
                <article class="comment" id="comment-${commentId}" tabindex="-1">
                    <div class="comment-head">
                        <span class="avatar" aria-hidden="true">${escapeHtml(initial(name))}</span>
                        <strong>${escapeHtml(name)}</strong>
                        <span class="badge" title="Доверие по данным CyberCore">${escapeHtml(trustLabel(view.counterparties))}</span>
                        ${view.difficulty > 0 ? `<span class="badge work" title="Доказательство работы (NIP-13)">⛏ ${view.difficulty} бит</span>` : ''}
                    </div>
                    <p>${escapeHtml(view.parsed.content)}</p>
                    <div class="comment-meta">
                        <time datetime="${new Date(view.event.created_at * 1000).toISOString()}" title="${attr(absoluteTime(view.event.created_at))}">${escapeHtml(relativeTime(view.event.created_at))}</time>
                        <span title="${attr(view.event.id)}">${escapeHtml(view.event.id.slice(0, 10))}…</span>
                        ${isOwn ? '<span>ваш</span>' : ''}
                    </div>
                    <div class="comment-foot">
                        ${session ? `<button class="quiet" type="button" data-reply="${attr(view.event.id)}">Ответить</button>` : ''}
                        <a class="quiet" href="#/profile/${attr(view.event.pubkey)}">Профиль автора</a>
                        <button class="quiet reaction-button" type="button" data-comment-id="${commentId}" data-reaction="+"
                            aria-pressed="${myVote === '+'}">👍 ${counts.likes}<span class="sr-only"> лайков</span></button>
                        <button class="quiet reaction-button" type="button" data-comment-id="${commentId}" data-reaction="-"
                            aria-pressed="${myVote === '-'}">👎 ${counts.dislikes}<span class="sr-only"> дизлайков</span></button>
                    </div>
                </article>
                ${view.replies.length > 0 ? `<ul>${view.replies.map((reply) => renderComment(ctx, reply, topic)).join('')}</ul>` : ''}
            </li>
        </ul>`;
}

export function renderProfile(ctx: ServerContext, pubkey: string): string {
    const session = ctx.session.session;
    const isSelf = session?.keyPair.publicKey === pubkey;
    const profile = profileOf(ctx, pubkey);
    const views = ctx.store.commentsByAuthor(pubkey);
    const count = ctx.store.counterparties(pubkey);
    const name = profile?.name || `${pubkey.slice(0, 8)}…${pubkey.slice(-6)}`;
    const npub = session && isSelf ? session.keyPair.npub : null;

    return `
        <div class="page">
            <nav class="breadcrumb" aria-label="Путь">
                <a class="text-link" href="#/">Обсуждения</a><span aria-hidden="true">/</span>
                <span aria-current="page">${isSelf ? 'Мой профиль' : 'Профиль'}</span>
            </nav>

            <section class="panel details">
                <div class="profile-head">
                    <span class="avatar profile-avatar" aria-hidden="true">${escapeHtml(initial(name))}</span>
                    <div>
                        <p>${isSelf ? 'Мой профиль' : 'Профиль участника'}</p>
                        <h1 class="page-title">${escapeHtml(name)}</h1>
                        <div class="comment-meta">
                            <span title="${attr(pubkey)}">${escapeHtml(pubkey.slice(0, 12))}…</span>
                        </div>
                    </div>
                </div>
                <div>
                    <h2 style="font-size:1.05rem">О себе</h2>
                    <p class="profile-bio">${escapeHtml(profile?.about || 'Участник пока ничего о себе не рассказал.')}</p>
                </div>
                <dl>
                    <dt>Доверие</dt><dd>${escapeHtml(trustLabel(count))}</dd>
                    ${isSelf && session?.cyberCoreDid ? `<dt>Вход через CyberCore</dt>
                        <dd class="source-url" id="cybercore-verified-did"><code>${escapeHtml(session.cyberCoreDid)}</code></dd>` : ''}
                    ${profile?.agentDid ? `<dt>Заявленный DID</dt><dd class="source-url"><a class="text-link"
                        href="https://vcards.cybercore-hub.ru/catalog/${encodeURIComponent(profile.agentDid)}">${escapeHtml(profile.agentDid)}</a></dd>` : ''}
                    <dt>Комментариев</dt><dd>${views.length}</dd>
                    <dt>Публичный ключ</dt><dd class="source-url"><code>${escapeHtml(pubkey)}</code></dd>
                    ${npub ? `<dt>npub</dt><dd class="source-url"><code>${escapeHtml(npub)}</code></dd>` : ''}
                </dl>
                <div class="row">
                    ${isSelf
                        ? `<button class="button secondary" type="button" data-open="profile">Редактировать профиль</button>
                           <button class="quiet" type="button" id="profile-logout">Выйти</button>`
                        : ''}
                    <a class="button secondary" href="#/">Найти обсуждение</a>
                </div>
            </section>

            <section aria-labelledby="own-comments-title">
                <div class="section-head">
                    <h2 id="own-comments-title">${isSelf ? 'Мои комментарии' : 'Комментарии'} · ${views.length}</h2>
                </div>
                ${views.length === 0
                    ? '<p class="panel empty">Здесь пока нет комментариев.</p>'
                    : `<ul class="profile-comments">${views.map((view) => {
                          const href = `#/thread/${encodeURIComponent(view.parsed.topic)}?comment=${view.event.id}`;
                          const topicView = normaliseTopicUrl(view.parsed.topic);
                          const label = view.parsed.title ?? (topicView ? topicDisplayHost(topicView) : view.parsed.topic);
                          return `<li class="comment">
                              <a class="text-link" href="${attr(href)}">${escapeHtml(label)} ↗</a>
                              <p>${escapeHtml(view.parsed.content)}</p>
                              <small>${view.parsed.parentId ? 'ответ' : 'комментарий'} · ${escapeHtml(relativeTime(view.event.created_at))}</small>
                          </li>`;
                      }).join('')}</ul>`}
            </section>
        </div>`;
}

export function renderTrust(ctx: ServerContext): string {
    const authors = [...ctx.store.profiles.keys()]
        .map((pubkey) => ({ pubkey, count: ctx.store.counterparties(pubkey) }))
        .sort((left, right) => compareCounterpartyCounts(left.count, right.count))
        .slice(0, 60);
    return `
        <p>Доверие зависит от количества контрагентов автора в CyberCore.</p>
        ${authors.length === 0
            ? '<p>Нет данных</p>'
            : `<ul class="relay-list">${authors.map(({ pubkey, count }) => `
                <li class="relay-item">
                    <a class="text-link" href="#/profile/${attr(pubkey)}">${escapeHtml(authorName(ctx, pubkey))}</a>
                    <span class="relay-state">${escapeHtml(trustLabel(count))}</span>
                </li>`).join('')}</ul>`}
        <div class="row filter-actions">
            <button class="button secondary" type="button" id="refresh-trust">Обновить данные</button>
            ${ctx.session.session ? '' : '<button class="button primary" type="button" data-open="login">Войти по ключу</button>'}
        </div>`;
}

export function renderAbout(ctx: ServerContext): string {
    return `
        <div class="page">
            <nav class="breadcrumb" aria-label="Путь">
                <a class="text-link" href="#/">Обсуждения</a><span aria-hidden="true">/</span>
                <span aria-current="page">Как это работает</span>
            </nav>
            <section class="panel details">
                <h1 class="page-title">Как работает Ветка</h1>
                <h2>Обсуждения</h2>
                <p>Тема определяется по ссылке на страницу. «Ветка» отправляет подписанные комментарии и реакции на выбранные вами релеи Nostr.</p>
                <p>Раздел «Мои обсуждения» сохраняет ссылки, которые вы открыли в этом браузере.</p>

                <h2>Ключ и агент CyberCore</h2>
                <p>Войдите с ключом Nostr или создайте ключ в браузере. В профиле можно привязать DID агента CyberCore. Привязка хранится в подписанном профиле Nostr.</p>

                <h2>Доверие</h2>
                <p>При сортировке «По числу контрагентов» авторы с большим числом идут выше. Пока число недоступно, «Ветка» показывает «Нет данных». Лайки и дизлайки отображаются под комментариями.</p>

                <div class="stat-grid">
                    <div class="stat"><b>${groupDigits(ctx.store.stats().comments)}</b><small>комментариев загружено</small></div>
                    <div class="stat"><b>${groupDigits(ctx.store.cachedCount)}</b><small>событий в кэше</small></div>
                </div>
                <div class="row filter-actions">
                    ${ctx.session.session ? '' : '<button class="button primary" type="button" data-open="login">Войти по ключу</button>'}
                    <button class="button secondary" type="button" data-open="trust">Открыть сеть доверия</button>
                </div>
            </section>
        </div>`;
}

export function renderNotFound(): string {
    return `
        <div class="page panel details">
            <h1 class="page-title">Страница не найдена</h1>
            <p>Возможно, ссылка повреждена. Откройте обсуждение заново по адресу страницы.</p>
            <div class="row"><a class="text-link" href="#/">Вернуться на главную</a></div>
        </div>`;
}

export function renderInvalidTopic(raw: string): string {
    return `
        <div class="page panel details">
            <h1 class="page-title">Это не похоже на ссылку</h1>
            <p>Тема задаётся полным адресом страницы, например <code>https://example.com/article</code>.
                Получено: <code>${escapeHtml(raw.slice(0, 200))}</code></p>
            <div class="row"><a class="text-link" href="#/">Вернуться на главную</a></div>
        </div>`;
}
