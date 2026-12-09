/**
 * Экраны приложения. Каждая функция возвращает строку HTML; обработчики
 * навешиваются делегированием в main.ts по data-атрибутам.
 */

import { normaliseTopicUrl, topicDisplayHost, type Topic } from '../lib/topic';
import { TIER_LABEL, type TrustTier } from '../trust/graph';
import type { CommentView } from '../state/store';
import { DEFAULT_POLICY, requiredDifficulty } from '../trust/policy';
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

function badge(tier: TrustTier): string {
    return `<span class="badge" data-tier="${tier}">${escapeHtml(TIER_LABEL[tier])}</span>`;
}

/**
 * Имя автора. Для своего ключа берётся локальный профиль из сессии: пока
 * событие kind 0 не вернулось с релеев, в кэше профилей его ещё нет, и вместо
 * имени показывался бы обрезок ключа.
 */
function authorName(ctx: ServerContext, pubkey: string): string {
    const session = ctx.session.session;
    if (session && session.keyPair.publicKey === pubkey && session.profile.name) return session.profile.name;
    const profile = ctx.store.profiles.get(pubkey);
    if (profile?.name) return profile.name;
    return `${pubkey.slice(0, 6)}…${pubkey.slice(-4)}`;
}

/** Профиль с учётом локальной сессии. */
function profileOf(ctx: ServerContext, pubkey: string) {
    const session = ctx.session.session;
    const stored = ctx.store.profiles.get(pubkey);
    if (session && session.keyPair.publicKey === pubkey) {
        return {
            name: session.profile.name || stored?.name || '',
            about: session.profile.about || stored?.about || '',
        };
    }
    return { name: stored?.name ?? '', about: stored?.about ?? '' };
}

export function renderHome(ctx: ServerContext): string {
    const topics = ctx.store.topics().slice(0, 9);
    const stats = ctx.store.stats();
    const hasSession = Boolean(ctx.session.session);

    return `
        <section class="hero">
            <div>
                <h1>Откройте<br><span>обсуждение</span></h1>
                <p>Ветка — комментарии к любой странице в интернете. Без сервера, без регистрации по почте:
                    вход по ключу, чтение открыто всем.</p>
                <form id="lookup-form">
                    <label for="target-link">Ссылка на источник</label>
                    <div class="lookup">
                        <input id="target-link" name="target" type="url" placeholder="https://…" maxlength="2048" required
                            aria-describedby="lookup-help">
                        <button class="button primary" type="submit">Открыть <span aria-hidden="true">→</span></button>
                    </div>
                    <small id="lookup-help">Одна и та же ссылка всегда ведёт в одну и ту же тему.</small>
                </form>
                <div class="hero-note">
                    <span>◆ ${groupDigits(stats.comments)} ${plural(stats.comments, 'комментарий', 'комментария', 'комментариев')}</span>
                    <span>◈ ${groupDigits(stats.topics)} ${plural(stats.topics, 'тема', 'темы', 'тем')}</span>
                    <span>⌘ ${groupDigits(stats.authors)} ${plural(stats.authors, 'автор', 'автора', 'авторов')}</span>
                </div>
            </div>
            <div class="diagram" aria-hidden="true">
                <div class="bubble"><i></i><b></b></div>
                <div class="bubble"><i></i><b></b></div>
                <div class="bubble"><i></i><b></b></div>
            </div>
        </section>

        <section aria-labelledby="topics-title">
            <div class="section-head">
                <h2 id="topics-title">Обсуждения</h2>
                <div class="row">
                    <button class="button secondary" type="button" data-open="trust">Сеть доверия</button>
                    <button class="button primary" type="button" data-open="new-topic">Открыть обсуждение</button>
                </div>
            </div>
            ${topics.length === 0 ? renderEmptyTopics(ctx) : `<div class="cards">${topics.map((entry) => renderTopicCard(ctx, entry)).join('')}</div>`}
        </section>
        ${hasSession ? '' : renderReadOnlyNote()}
    `;
}

function renderEmptyTopics(ctx: ServerContext): string {
    const relays = ctx.store.getRelayStates();
    const open = relays.filter((relay) => relay.status === 'open').length;
    return `
        <div class="panel empty">
            <strong>Пока ни одной темы</strong>
            <p>${relays.length === 0 ? 'Релеи не настроены.' : open === 0 ? 'Ни один релей ещё не подключился — подождите пару секунд или откройте список релеев.' : 'На подключённых релеях нет свежих комментариев. Откройте первую тему по ссылке.'}</p>
            <div class="row" style="justify-content:center; margin-top:16px">
                <button class="button secondary" type="button" data-open="relays">Релеи (${open}/${relays.length})</button>
                <button class="button primary" type="button" data-open="new-topic">Открыть обсуждение</button>
            </div>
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

function renderTopicCard(ctx: ServerContext, entry: { topic: Topic; title: string | null; count: number; lastAt: number }): string {
    const title = entry.title ?? topicDisplayHost(entry.topic);
    return `
        <a class="card" href="#/thread/${encodeURIComponent(entry.topic.id)}">
            ${topicIcon(entry.topic)}
            <small>${escapeHtml(topicDisplayHost(entry.topic))}</small>
            <h3>${escapeHtml(title)}</h3>
            <p>${escapeHtml(entry.topic.id.replace(/^https?:\/\//, ''))}</p>
            <div class="card-bottom">
                <small>${entry.count} ${plural(entry.count, 'комментарий', 'комментария', 'комментариев')}</small>
                <span aria-hidden="true">↗</span>
            </div>
        </a>`;
}

export function renderTopic(ctx: ServerContext, topic: Topic): string {
    const views = ctx.store.collectTopicViews(topic);
    const total = ctx.store.topicCount(topic);
    const title = findTitle(views) ?? topicDisplayHost(topic);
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
                    <h1 class="page-title">${escapeHtml(title)}</h1>
                    <p>Обсуждение страницы. Тема определяется ссылкой, а не сервером.</p>
                </div>
                <dl>
                    <dt>Источник</dt>
                    <dd class="source-url">${host
                        ? `<a class="text-link" href="${attr(host)}" target="_blank" rel="noopener noreferrer">${escapeHtml(topic.id)} ↗</a>`
                        : escapeHtml(topic.id)}</dd>
                    <dt>Комментариев</dt><dd id="topic-total">${total}</dd>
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
                        ? `<span class="comment-meta">вы пишете как <strong>${escapeHtml(authorName(ctx, session.keyPair.publicKey))}</strong> · ${badge('self')}</span>`
                        : '<button class="button secondary" type="button" data-open="login">Войти по ключу</button>'}
                </div>

                ${session ? renderComposer(ctx, null) : renderLoginPrompt()}

                <div id="thread-comments" aria-live="polite">
                    ${views.length === 0 ? renderEmptyThread(ctx) : renderCommentList(ctx, ctx.store.topicTree(topic), topic)}
                </div>
            </section>
        </div>`;
}

function findTitle(views: CommentView[]): string | null {
    const withTitle = views.filter((view) => view.parsed.title);
    if (withTitle.length === 0) return null;
    withTitle.sort((left, right) => left.event.created_at - right.event.created_at);
    return withTitle[0]?.parsed.title ?? null;
}

function renderLoginPrompt(): string {
    return `
        <div class="panel composer row" id="registration-prompt">
            <p>Читать можно без ключа. Чтобы ответить — войдите по ключу или создайте новый.</p>
            <button class="button secondary" type="button" data-open="login">Войти по ключу</button>
        </div>`;
}

function renderEmptyThread(ctx: ServerContext, ): string {
    const open = ctx.store.getRelayStates().filter((relay) => relay.status === 'open').length;
    return `
        <div class="panel empty">
            <strong>Комментариев пока нет</strong>
            <p>${open === 0 ? 'Ни один релей не подключился: событий может быть больше, чем видно.' : 'Начните обсуждение — комментарий уйдёт на релеи и станет виден всем.'}</p>
        </div>`;
}

/**
 * Пояснение под кнопкой «Опубликовать». Пользователю важна не сложность в битах,
 * а сколько это займёт времени — поэтому говорим про задержку, а биты остаются
 * в подсказке для тех, кто понимает.
 */
function composeHint(required: number): { text: string; title: string } {
    if (required <= 8) {
        return {
            text: 'Отправка мгновенная: вам доверяют, проверка не нужна',
            title: `Требуется ${required} бит доказательства работы`,
        };
    }
    if (required <= 10) {
        return {
            text: 'Отправка займёт мгновение: вы в сети доверия',
            title: `Требуется ${required} бит доказательства работы`,
        };
    }
    const seconds = Math.max(1, Math.round(2 ** required / 150_000));
    return {
        text: `Перед отправкой компьютер решит задачу, чтобы отсечь спам: примерно ${seconds} с`,
        title: `Требуется ${required} бит доказательства работы (NIP-13)`,
    };
}

export function renderComposer(ctx: ServerContext, parent: CommentView | null): string {
    const session = ctx.session.session;
    if (!session) return renderLoginPrompt();
    const hint = composeHint(anonymousDifficulty(ctx));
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
            <small id="compose-identity" class="compose-hint" title="${attr(hint.title)}">${escapeHtml(hint.text)}</small>
            <div class="mining" id="mining" hidden>
                <div class="mining-bar"><div class="mining-fill" id="mining-fill"></div></div>
                <div class="mining-text"><span id="mining-status">Ищу доказательство работы…</span><span id="mining-rate"></span></div>
            </div>
        </form>`;
}

/** Требуемая работа для анонимной публикации — подсказка в композере. */
function anonymousDifficulty(ctx: ServerContext): number {
    const session = ctx.session.session;
    if (!session) return requiredDifficulty(ctx.store.trust, null);
    return requiredDifficulty(ctx.store.trust, session.keyPair.publicKey);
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
    // Без входа сеть доверия не построена: доверия нет ни у кого, и помечать
    // каждого «неизвестным» с недостаточной работой было бы нечестно и шумно.
    const trustKnown = Boolean(ctx.store.root);
    const lowWork = trustKnown && !view.admission.accepted;
    const followHref = normaliseTopicUrl(view.parsed.topic)?.id ?? view.parsed.topic;

    return `
        <ul style="list-style:none;padding:0;margin:0">
            <li>
                <article class="comment ${lowWork ? 'low-work' : ''}" id="comment-${attr(view.event.id)}" tabindex="-1">
                    <div class="comment-head">
                        <span class="avatar" aria-hidden="true">${escapeHtml(initial(name))}</span>
                        <strong>${escapeHtml(name)}</strong>
                        ${trustKnown ? badge(view.standing.tier) : ''}
                        ${view.difficulty > 0 ? `<span class="badge work" title="Доказательство работы (NIP-13)">⛏ ${view.difficulty} бит</span>` : ''}
                        ${lowWork ? `<span class="badge" data-tier="weak" title="Автор не набрал работу, которую требует ваш уровень доверия">мало работы</span>` : ''}
                    </div>
                    <p>${escapeHtml(view.parsed.content)}</p>
                    <div class="comment-meta">
                        <time datetime="${new Date(view.event.created_at * 1000).toISOString()}" title="${attr(absoluteTime(view.event.created_at))}">${escapeHtml(relativeTime(view.event.created_at))}</time>
                        <span title="${attr(view.event.id)}">${escapeHtml(view.event.id.slice(0, 10))}…</span>
                        ${isOwn ? '<span>ваш</span>' : ''}
                    </div>
                    <div class="comment-foot">
                        ${session ? `<button class="quiet" type="button" data-reply="${attr(view.event.id)}">Ответить</button>` : ''}
                        ${session && !isOwn ? `<button class="quiet" type="button" data-follow="${attr(view.event.pubkey)}">${ctx.store.trust.byKey.get(view.event.pubkey)?.follows ? 'Отписаться' : 'Доверять'}</button>` : ''}
                        ${!session ? `<a class="quiet" href="#/thread/${encodeURIComponent(followHref)}">Открыть тему</a>` : ''}
                        ${lowWork ? `<span class="comment-note" title="Событие подписано верно, но работа ниже политики">нужно ${view.required} бит для этого автора</span>` : ''}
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
    const standing = ctx.store.trust.byKey.get(pubkey);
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
                            ${badge(standingTier(ctx, pubkey))}
                            <span title="${attr(pubkey)}">${escapeHtml(pubkey.slice(0, 12))}…</span>
                        </div>
                    </div>
                </div>
                <div>
                    <h2 style="font-size:1.05rem">О себе</h2>
                    <p class="profile-bio">${escapeHtml(profile?.about || 'Участник пока ничего о себе не рассказал.')}</p>
                </div>
                <dl>
                    <dt>Доверие</dt><dd>${standing ? `${Math.round(standing.trust * 100)}%${standing.distance >= 0 ? `, расстояние ${standing.distance}` : ', вне сети'}` : 'нет данных'}</dd>
                    <dt>Комментариев</dt><dd>${views.length}</dd>
                    <dt>Публичный ключ</dt><dd class="source-url"><code>${escapeHtml(pubkey)}</code></dd>
                    ${npub ? `<dt>npub</dt><dd class="source-url"><code>${escapeHtml(npub)}</code></dd>` : ''}
                </dl>
                <div class="row">
                    ${isSelf
                        ? `<button class="button secondary" type="button" data-open="profile">Редактировать профиль</button>
                           <button class="quiet" type="button" id="profile-logout">Выйти</button>`
                        : `${session ? `<button class="button ${ctx.store.trust.byKey.get(pubkey)?.follows ? 'secondary' : 'primary'}" type="button" data-follow="${attr(pubkey)}">${ctx.store.trust.byKey.get(pubkey)?.follows ? 'Отписаться' : 'Доверять'}</button>` : ''}`}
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

function standingTier(ctx: ServerContext, pubkey: string): TrustTier {
    const entry = ctx.store.trust.byKey.get(pubkey);
    if (!entry) return 'unknown';
    if (entry.distance === 0) return 'self';
    if (entry.trust >= 0.6) return 'trusted';
    if (entry.trust >= 0.15) return 'known';
    if (entry.trust > 0) return 'weak';
    return 'unknown';
}

export function renderTrust(ctx: ServerContext): string {
    const root = ctx.store.root;
    const snapshot = ctx.store.trust;
    const session = ctx.session.session;
    const nodes = snapshot.nodes.filter((node) => node.pubkey !== root).slice(0, 60);
    const tiers = { trusted: 0, known: 0, weak: 0 };
    for (const node of snapshot.nodes) {
        if (node.distance === 0) continue;
        if (node.trust >= 0.6) tiers.trusted += 1;
        else if (node.trust >= 0.15) tiers.known += 1;
        else if (node.trust > 0) tiers.weak += 1;
    }

    if (!session) {
        return `
            <p>Доверие считается только для вашего ключа: это ваш личный взгляд на сеть, а не общая репутация.</p>
            <p>Войдите по ключу — и Ветка построит граф подписок (NIP-02) от вашего профиля: кому доверяете вы,
                кому доверяют они. Чем ближе автор к вам, тем выше он в обсуждении и тем меньше работы ему нужно.</p>
            <div class="row filter-actions"><button class="button primary" type="button" data-open="login">Войти по ключу</button></div>`;
    }

    return `
        <div class="stat-grid">
            <div class="stat"><b>${snapshot.size}</b><small>${plural(snapshot.size, 'узел', 'узла', 'узлов')} в графе</small></div>
            <div class="stat"><b>${tiers.trusted}</b><small>${plural(tiers.trusted, 'доверенный', 'доверенных', 'доверенных')}</small></div>
            <div class="stat"><b>${tiers.known}</b><small>${plural(tiers.known, 'знакомый', 'знакомых', 'знакомых')}</small></div>
            <div class="stat"><b>${tiers.weak}</b><small>${plural(tiers.weak, 'слабая связь', 'слабых связи', 'слабых связей')}</small></div>
        </div>
        <h3>Как читать уровни</h3>
        <ul class="trust-legend">
            <li>${badge('self')} ваш ключ — ${DEFAULT_POLICY.self} бит</li>
            <li>${badge('trusted')} вы подписаны лично — ${DEFAULT_POLICY.trusted} бит</li>
            <li>${badge('known')} друг вашего контакта — ${DEFAULT_POLICY.acquaintance} бит</li>
            <li>${badge('weak')} дальше двух шагов — ${DEFAULT_POLICY.distant} бит</li>
            <li>${badge('unknown')} вне сети — ${DEFAULT_POLICY.stranger} бит</li>
        </ul>
        <h3>Ближайшие узлы</h3>
        ${nodes.length === 0
            ? '<p>Граф подписок пуст: подпишитесь на кого-нибудь в обсуждении кнопкой «Доверять».</p>'
            : `<ul class="relay-list">${nodes.map((node) => `
                <li class="relay-item">
                    <span><a class="text-link" href="#/profile/${encodeURIComponent(node.pubkey)}">${escapeHtml(authorName(ctx, node.pubkey))}</a></span>
                    <span class="relay-state">${TIER_LABEL[standingTier(ctx, node.pubkey)]} · ${Math.round(node.trust * 100)}%${node.distance >= 0 ? ` · ${node.distance} шаг(а)` : ''}</span>
                </li>`).join('')}</ul>`}
        <p class="hint">Доверие не передаётся по наследству и не покупается: кольцо подписок не даёт веса, потому что масса
            делится на число исходящих связей.</p>
        <div class="row filter-actions">
            <button class="button secondary" type="button" id="refresh-trust">Пересчитать сеть</button>
        </div>`;
}

export function renderAbout(ctx: ServerContext): string {
    const snapshot = ctx.store.trust;
    return `
        <div class="page">
            <nav class="breadcrumb" aria-label="Путь">
                <a class="text-link" href="#/">Обсуждения</a><span aria-hidden="true">/</span>
                <span aria-current="page">Как это работает</span>
            </nav>
            <section class="panel details">
                <h1 class="page-title">Как работает Ветка</h1>
                <p>Ветка не имеет собственного сервера. Комментарии — это события протокола Nostr: их хранят
                    независимые релеи, а подлинность подтверждается подписью автора.</p>

                <h2 style="font-size:1.15rem">Тема — это ссылка</h2>
                <p>Идентификатор обсуждения — нормализованная ссылка на страницу (без меток вида utm_, без
                    фрагмента, с отсортированными параметрами). Поэтому два человека, открывшие одну статью,
                    попадают в одну ветку, даже если пользуются разными клиентами.</p>

                <h2 style="font-size:1.15rem">Вход по ключу</h2>
                <p>Ключ — пара из секретного и публичного. Секретный не покидает браузер: им подписывается
                    комментарий, остальные проверяют подпись. Потеря ключа означает потерю профиля, поэтому
                    Ветка предлагает сохранить зашифрованную копию (scrypt + AES-GCM).</p>

                <h2 style="font-size:1.15rem">Сеть доверия</h2>
                <p>Доверие считается на вашем устройстве по графу подписок. Это персонализированный PageRank:
                    вес течёт от вашего ключа по вашим подпискам и дальше, делясь на число исходящих связей.
                    Кольцо из тысячи аккаунтов, подписанных друг на друга, не получает веса — масса просто
                    ходит по кругу.</p>

                <h2 style="font-size:1.15rem">Работа вместо капчи</h2>
                <p>Перед отправкой компьютер решает криптографическую задачу: ищет nonce, при котором хеш
                    события начинается с нужного числа нулевых бит (NIP-13). Чем ниже доверие автора, тем
                    больше бит требуется. Свой ключ и близкие контакты публикуют даром, незнакомец платит
                    вычислительным временем за каждый комментарий.</p>

                <h2 style="font-size:1.15rem">Что видно в интерфейсе</h2>
                <p>Рядом с именем — уровень доверия и число бит работы. Комментарии с недостаточной работой не
                    исчезают: они помечаются и уходят вниз, чтобы разговор не рвался, если вы позже подпишетесь
                    на их автора.</p>

                <div class="stat-grid">
                    <div class="stat"><b>${groupDigits(snapshot.size)}</b><small>узлов в вашей сети</small></div>
                    <div class="stat"><b>${groupDigits(ctx.store.stats().comments)}</b><small>комментариев в кэше</small></div>
                    <div class="stat"><b>${groupDigits(ctx.store.cachedCount)}</b><small>событий сохранено</small></div>
                </div>
                <div class="row filter-actions">
                    <button class="button primary" type="button" data-open="login">Войти по ключу</button>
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
