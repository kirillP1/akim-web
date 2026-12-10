/**
 * Точка входа приложения: маршрутизация, диалоги, отправка комментариев.
 *
 * Рендер целиком на строках: этого достаточно для объёма интерфейса и исключает
 * целый класс ошибок с ручным обновлением DOM. Все значения проходят через
 * escapeHtml/attr, а обработчики навешиваются делегированием.
 */

import './styles.css';
import { agentBindingMarker, createCounterpartySource } from './adapters/cybercore';
import {
    beginCyberCoreLogin, completeCyberCoreLogin, CyberCoreLoginError,
    cyberCoreLoginConfig, isCyberCoreCallback, withoutCyberCoreResponse,
} from './adapters/cybercore-login';
import { MAX_RELAYS, normaliseRelayUrl } from './lib/relay-url';
import { normaliseTopicUrl, safeHostOf, topicDisplayHost, type Topic } from './lib/topic';
import { buildCommentEvent } from './nostr/comments';
import { signEvent, type NostrEvent, type UnsignedEvent } from './nostr/event';
import { parseKeyInput, selfTestKey } from './nostr/keys';
import { applyMined, COMMENT_WORK_BITS, verifyWork } from './nostr/pow';
import { buildReaction, type Vote } from './nostr/reactions';
import { PUBLIC_RELAYS } from './nostr/relay-directory';
import { Store, type SortMode } from './state/store';
import { Miner, type MineOutcome } from './state/miner';
import { SessionManager, readStoredSession, type Profile } from './state/session';
import { RelayPool } from './nostr/relay';
import { EventCache } from './storage/cache';
import { CyberCoreKeyConflict, cyberCoreSigningKey } from './storage/cybercore-keys';
import { loadSettings, saveSettings } from './storage/settings';
import { parseAgentDid } from './trust/counterparties';
import type { ServerContext } from './ui/context';
import { attr, escapeHtml, groupDigits, hashRate, plural } from './ui/format';
import {
    renderAbout,
    renderCommentList,
    renderComposer,
    renderEmptyThread,
    renderHome,
    renderInvalidTopic,
    renderNotFound,
    renderProfile,
    renderTopic,
    renderTrust,
} from './ui/screens';

const app = document.querySelector<HTMLElement>('#app');
if (!app) throw new Error('Не найден контейнер приложения');

const session = new SessionManager();
const cache = new EventCache();
const cyberCoreLogin = cyberCoreLoginConfig(
    import.meta.env.VITE_CYBERCORE_OIDC_ISSUER,
    import.meta.env.VITE_CYBERCORE_OIDC_CLIENT_ID,
    import.meta.env.VITE_CYBERCORE_OIDC_DID_CLAIM,
);
const initialPage = new URL(location.href);
const cyberCoreCallback = isCyberCoreCallback(initialPage);
let cyberCoreBusy = cyberCoreCallback;
if (cyberCoreCallback) history.replaceState(history.state, '', withoutCyberCoreResponse(initialPage));
const settings = loadSettings();
const store = new Store(settings, {
    relay: new RelayPool(settings.relays),
    cache,
    saveSettings,
    counterpartySource: createCounterpartySource(
        import.meta.env.VITE_CYBERCORE_COUNTERPARTIES_URL,
        import.meta.env.VITE_CYBERCORE_REGISTRY_URL,
    ),
});
const miner = new Miner();
const pendingVotes = new Set<string>();

let toastTimer: ReturnType<typeof setTimeout> | undefined;

const ctx: ServerContext = {
    store,
    session,
    notify,
};

function notify(message: string, kind: 'info' | 'error' | 'success' = 'info'): void {
    const toast = document.querySelector<HTMLElement>('#toast');
    if (!toast) return;
    toast.textContent = message;
    toast.dataset.kind = kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toast.textContent = '';
        delete toast.dataset.kind;
    }, 5200);
}

/* ------------------------------------------------------------------ маршруты */

interface Route {
    name: 'home' | 'thread' | 'profile' | 'about' | 'not-found';
    topic?: Topic;
    rawTopic?: string;
    pubkey?: string;
    commentId?: string;
}

function parseRoute(): Route {
    const hash = location.hash || '#/';
    const [pathPart = '', queryPart = ''] = hash.slice(1).split('?');
    const params = new URLSearchParams(queryPart);
    const segments = pathPart.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));

    if (segments.length === 0) return { name: 'home' };
    if (segments[0] === 'about') return { name: 'about' };
    if (segments[0] === 'profile') {
        const pubkey = segments[1] ?? session.pubkey;
        if (!pubkey) return { name: 'home' };
        return { name: 'profile', pubkey };
    }
    if (segments[0] === 'thread' || segments[0] === 'entity') {
        const raw = segments.slice(1).join('/');
        const topic = normaliseTopicUrl(raw);
        const commentId = params.get('comment') ?? undefined;
        if (!topic) return { name: 'not-found', rawTopic: raw };
        return { name: 'thread', topic, rawTopic: raw, ...(commentId ? { commentId } : {}) };
    }
    return { name: 'not-found' };
}

let renderQueued = false;
let lastTopicKey: string | null = null;
let lastHomeMarkup: string | null = null;

/**
 * Перерисовка откладывается до конца текущей задачи, чтобы пачка событий от
 * релеев не вызывала десятки перерисовок. Задержка — setTimeout, а не
 * requestAnimationFrame: в фоновой вкладке кадры не запрашиваются, и страница
 * осталась бы пустой до возврата фокуса.
 */
function render(): void {
    if (renderQueued) return;
    renderQueued = true;
    setTimeout(() => {
        renderQueued = false;
        paint();
    }, 0);
}

function paint(): void {
    const route = parseRoute();
    syncHeader();
    syncRelays();
    if (dialog('trust')?.open) renderTrustDialog();
    if (route.name !== 'thread') store.unloadTopic();
    if (route.name !== 'home') lastHomeMarkup = null;

    switch (route.name) {
        case 'home': {
            lastTopicKey = null;
            const markup = renderHome(ctx);
            if (markup !== lastHomeMarkup) {
                app!.innerHTML = markup;
                lastHomeMarkup = markup;
            }
            break;
        }
        case 'about':
            lastTopicKey = null;
            app!.innerHTML = renderAbout(ctx);
            break;
        case 'profile':
            lastTopicKey = null;
            store.requestProfile(route.pubkey!);
            app!.innerHTML = renderProfile(ctx, route.pubkey!);
            break;
        case 'thread': {
            const topic = route.topic!;
            const key = topic.id;
            const changed = lastTopicKey !== key;
            lastTopicKey = key;
            if (changed) {
                showAllComments = false;
                const loading = store.loadTopic(topic);
                app!.innerHTML = renderTopic(ctx, topic);
                void loading.then(() => {
                    refreshThread(topic, route.commentId);
                });
            } else {
                refreshThread(topic, route.commentId);
            }
            break;
        }
        default:
            lastTopicKey = null;
            app!.innerHTML = route.rawTopic ? renderInvalidTopic(route.rawTopic) : renderNotFound();
    }
}

/** Сколько комментариев рисуем сразу; остальные — по кнопке. */
const RENDER_BUDGET = 250;
let showAllComments = false;
let lastThreadPaint = 0;
let threadPaintTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Обновляет список комментариев. На больших темах (сотни ответов) полная
 * перерисовка на каждое новое событие — это мегабайты HTML и заметные рывки,
 * поэтому обновления склеиваются и по умолчанию рисуется бюджет узлов.
 */
function refreshThread(topic: Topic, focusCommentId?: string): void {
    if (lastTopicKey !== topic.id) return;
    const container = document.querySelector<HTMLElement>('#thread-comments');
    if (!container) return;

    const since = Date.now() - lastThreadPaint;
    if (since < 120) {
        clearTimeout(threadPaintTimer);
        threadPaintTimer = setTimeout(() => refreshThread(topic, focusCommentId), 120 - since);
        return;
    }
    lastThreadPaint = Date.now();

    const views = store.topicTree(topic);
    const total = store.topicCount(topic);
    const title = document.querySelector<HTMLElement>('#thread-topic-title');
    if (title) title.textContent = store.topicTitle(topic) ?? topicDisplayHost(topic);

    const countElement = document.querySelector<HTMLElement>('#comment-count');
    if (countElement) countElement.textContent = String(total);

    // Счётчик в карточке темы на этой же странице тоже должен совпадать.
    const topicTotal = document.querySelector<HTMLElement>('#topic-total');
    if (topicTotal) topicTotal.textContent = String(total);

    const budget = showAllComments ? Number.POSITIVE_INFINITY : RENDER_BUDGET;
    container.innerHTML = views.length
        ? renderCommentList(ctx, views, topic, budget)
        : renderEmptyThread(ctx);

    if (focusCommentId) {
        const target = document.getElementById(`comment-${focusCommentId}`);
        target?.focus();
    }
}

/* --------------------------------------------------------------------- шапка */

function syncHeader(): void {
    const profileButton = document.querySelector<HTMLButtonElement>('#profile-button');
    const profileLink = document.querySelector<HTMLAnchorElement>('#profile-link');
    const current = session.session;
    if (profileButton) {
        profileButton.hidden = Boolean(current);
        profileButton.textContent = 'Войти по ключу';
    }
    if (profileLink) {
        profileLink.hidden = !current;
        if (current) {
            profileLink.textContent = store.profiles.get(current.keyPair.publicKey)?.name
                || current.profile.name || 'Мой профиль';
        }
    }
}

let relayListMarkup = '';
let relayCatalogMarkup = '';

function syncRelays(): void {
    const states = store.getRelayStates();
    const open = states.filter((state) => state.status === 'open').length;
    const dot = document.querySelector<HTMLElement>('#relay-dot');
    const label = document.querySelector<HTMLElement>('#relay-count');
    if (dot) {
        const status = open > 0 ? 'open' : states.some((state) => state.status === 'connecting') ? 'connecting' : states.some((state) => state.status === 'error') ? 'error' : 'idle';
        dot.dataset.status = status;
    }
    const summary = `Подключено ${open} из ${states.length} выбранных`;
    if (label) {
        label.textContent = `Релеи ${open}/${states.length}`;
        label.title = summary;
    }

    const list = document.querySelector<HTMLElement>('#relay-list');
    if (list && dialog('relays')?.open) {
        const status = document.querySelector<HTMLElement>('#relay-summary');
        if (status) status.textContent = summary;
        const markup = states.length === 0 ? '<li>Список релеев пуст.</li>' : states
            .map(
                (state) => `<li class="relay-item">
                    <span class="relay-address">${escapeHtml(state.url)}</span>
                    <span class="relay-state" title="${attr(state.error ?? '')}">${escapeHtml(relayStatusLabel(state.status))}</span>
                    <button class="quiet" type="button" data-remove-relay="${attr(state.url)}" aria-label="Удалить релей ${attr(state.url)}">Удалить</button>
                </li>`,
            )
            .join('');
        if (markup !== relayListMarkup) {
            list.innerHTML = markup;
            relayListMarkup = markup;
        }
        syncRelayCatalog();
    }

    const topicRelays = document.querySelector<HTMLElement>('#topic-relays');
    if (topicRelays) topicRelays.textContent = `${open} из ${states.length} подключено`;
}

function syncRelayCatalog(): void {
    const list = document.querySelector<HTMLElement>('#relay-catalog');
    const input = document.querySelector<HTMLInputElement>('#relay-search');
    if (!list || !input) return;
    const search = input.value.trim().toLowerCase();
    const selected = store.getSettings().relays;
    const matches = PUBLIC_RELAYS.filter(({ name, url }) => `${name} ${url}`.toLowerCase().includes(search));
    const markup = matches.length === 0 ? '<li>Ничего не найдено.</li>' : matches.map(({ name, url }) => `
        <li class="relay-item">
            <span class="relay-address"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(url)}</small></span>
            ${selected.includes(url)
                ? '<span class="relay-state">Добавлен</span>'
                : `<button class="quiet" type="button" data-add-relay="${attr(url)}"
                    aria-label="Добавить релей ${attr(name)}">Добавить</button>`}
        </li>`).join('');
    if (markup !== relayCatalogMarkup) {
        list.innerHTML = markup;
        relayCatalogMarkup = markup;
    }
}

function addRelay(url: string): boolean {
    const relays = store.getSettings().relays;
    if (relays.includes(url)) {
        notify('Этот релей уже в вашем списке', 'info');
        return false;
    }
    if (relays.length >= MAX_RELAYS) {
        notify(`В списке может быть до ${MAX_RELAYS} релеев`, 'error');
        return false;
    }
    store.updateSettings({ relays: [...relays, url] });
    syncRelays();
    return true;
}

function relayStatusLabel(status: string): string {
    switch (status) {
        case 'open':
            return 'подключён';
        case 'connecting':
            return 'подключение…';
        case 'closed':
            return 'закрыт';
        case 'error':
            return 'ошибка';
        default:
            return 'ожидание';
    }
}

/* -------------------------------------------------------------------- диалоги */

function dialog(id: string): HTMLDialogElement | null {
    return document.querySelector<HTMLDialogElement>(`#${id}`);
}

function openDialog(id: string): void {
    const element = dialog(id);
    if (!element) return;
    if (!element.open) element.showModal();
    if (id === 'relays') syncRelays();
    if (id === 'trust') renderTrustDialog();
    if (id === 'profile') fillProfileDialog();
}

function closeDialog(id: string): void {
    const element = dialog(id);
    if (element?.open) element.close();
}

/* ------------------------------------------------------- диалог сети доверия */

function renderTrustDialog(): void {
    const body = document.querySelector<HTMLElement>('#trust-body');
    if (!body) return;
    const content = renderTrust(ctx);
    if (body.dataset.rendered === content) return;
    body.innerHTML = content;
    body.dataset.rendered = content;
}

/* -------------------------------------------------------------- диалог профиля */

function fillProfileDialog(): void {
    const current = session.session;
    if (!current) return;
    const nameInput = document.querySelector<HTMLInputElement>('#profile-name');
    const bioInput = document.querySelector<HTMLTextAreaElement>('#profile-bio');
    const profile = store.profiles.get(current.keyPair.publicKey) ?? current.profile;
    const didInput = document.querySelector<HTMLInputElement>('#profile-did');
    const proof = document.querySelector<HTMLElement>('#profile-agent-proof');
    if (nameInput) nameInput.value = profile.name;
    if (bioInput) bioInput.value = profile.about;
    if (didInput) didInput.value = current.cyberCoreDid ?? profile.agentDid ?? '';
    if (proof) proof.textContent = agentBindingMarker(current.keyPair.publicKey);
    const saveKey = document.querySelector<HTMLButtonElement>('#save-key');
    if (saveKey) {
        saveKey.textContent = current.persisted ? 'Обновить копию ключа' : 'Сохранить ключ в браузере';
    }
}

/* --------------------------------------------------------------- майнинг и отправка */

interface PublishProgress {
    fill: HTMLElement | null;
    status: HTMLElement | null;
    rate: HTMLElement | null;
    box: HTMLElement | null;
}

function progressElements(): PublishProgress {
    return {
        box: document.querySelector('#mining'),
        fill: document.querySelector('#mining-fill'),
        status: document.querySelector('#mining-status'),
        rate: document.querySelector('#mining-rate'),
    };
}

function showMining(box: PublishProgress, visible: boolean): void {
    if (box.box) box.box.hidden = !visible;
    if (!visible && box.fill) box.fill.style.width = '0%';
}

/**
 * Публикация: собираем событие, считаем требуемую работу по текущему доверию,
 * майним во встроенном воркере, подписываем и отправляем.
 */
async function publishComment(event: UnsignedEvent, target: number): Promise<NostrEvent> {
    const ui = progressElements();
    showMining(ui, true);
    const startedAt = performance.now();

    const handle = miner.mine(event, target, (progress) => {
        const expected = 2 ** target;
        const ratio = Math.min(1, progress.attempts / expected);
        if (ui.fill) ui.fill.style.width = `${Math.round(ratio * 100)}%`;
        if (ui.status) ui.status.textContent = `Ищу nonce: ${target} бит, попытка ${groupDigits(progress.attempts)}`;
        if (ui.rate) ui.rate.textContent = hashRate(progress.hashesPerSecond);
    });

    let outcome: MineOutcome | null;
    try {
        outcome = await handle.promise;
    } finally {
        showMining(ui, false);
    }
    if (!outcome) throw new Error('Майнинг отменён');

    const withNonce = applyMined(event, {
        nonce: outcome.nonce,
        id: outcome.id,
        target: outcome.target,
        difficulty: outcome.difficulty,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
    });

    const profile = session.session;
    if (profile?.keyPair.publicKey !== event.pubkey) throw new Error('Сессия автора изменилась');
    const signed = signEvent(withNonce, profile.keyPair.secretKey);

    if (signed.id !== outcome.id) {
        throw new Error('Внутренняя ошибка: id после майнинга не совпал');
    }
    if (!verifyWork(signed, target)) {
        throw new Error('Внутренняя ошибка: доказательство работы не прошло проверку');
    }
    if (outcome.difficulty < target) {
        throw new Error('Доказательство работы слабее требуемого');
    }

    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(1);
    notify(`Работа найдена за ${elapsed} с (${outcome.difficulty} бит)`, 'success');
    return signed;
}

/* ---------------------------------------------------------------- делегирование */

document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const cyberCoreButton = target.closest<HTMLButtonElement>('[data-cybercore-login]');
    if (cyberCoreButton) {
        void startCyberCoreLogin(cyberCoreButton.dataset.cybercoreLogin === 'link');
        return;
    }

    const opener = target.closest<HTMLElement>('[data-open]');
    if (opener) {
        const which = opener.dataset.open;
        if (which === 'login') {
            prepareLoginDialog();
            openDialog('login');
        } else if (which === 'new-topic') {
            openDialog('new-topic');
        } else if (which) {
            openDialog(which);
        }
        return;
    }

    const replyButton = target.closest<HTMLElement>('[data-reply]');
    if (replyButton) {
        const id = replyButton.dataset.reply;
        if (!id) return;
        const view = findAllViews().find((candidate) => candidate.event.id === id);
        if (!view) return;
        const form = document.querySelector<HTMLFormElement>('#composer');
        if (!form) return;
        form.dataset.parent = view.event.id;
        form.dataset.parentPubkey = view.event.pubkey;
        const label = document.querySelector('#composer-label');
        const profile = store.profiles.get(view.event.pubkey);
        if (label) label.textContent = `Ответ для ${profile?.name ?? `${view.event.pubkey.slice(0, 6)}…`}`;
        const cancel = document.querySelector<HTMLButtonElement>('#cancel-reply');
        if (cancel) cancel.hidden = false;
        document.querySelector<HTMLTextAreaElement>('#comment-text')?.focus();
        return;
    }

    const reactionButton = target.closest<HTMLButtonElement>('[data-reaction]');
    if (reactionButton) {
        void submitReaction(reactionButton);
        return;
    }

    const removeRelay = target.closest<HTMLButtonElement>('[data-remove-relay]')?.dataset.removeRelay;
    if (removeRelay) {
        store.updateSettings({ relays: store.getSettings().relays.filter((url) => url !== removeRelay) });
        return;
    }
    const catalogRelay = target.closest<HTMLButtonElement>('[data-add-relay]')?.dataset.addRelay;
    if (catalogRelay) {
        addRelay(catalogRelay);
        document.querySelector<HTMLInputElement>('#relay-search')?.focus();
        return;
    }

    if (target.id === 'cancel-reply') {
        resetComposer();
        return;
    }
    if (target.closest('[data-show-all]')) {
        showAllComments = true;
        const route = parseRoute();
        if (route.name === 'thread' && route.topic) refreshThread(route.topic);
        return;
    }
    if (target.id === 'profile-logout') {
        session.logout();
        notify('Вы вышли из профиля. Ключ остался в сохранённой копии, если вы её делали.', 'info');
        location.hash = '#/';
        render();
        return;
    }
    if (target.id === 'share-topic') {
        void navigator.clipboard
            ?.writeText(location.href)
            .then(() => notify('Ссылка на обсуждение скопирована', 'success'))
            .catch(() => notify('Не удалось скопировать ссылку', 'error'));
        return;
    }
    if (target.id === 'copy-key') {
        const value = document.querySelector('#new-key-value')?.textContent ?? '';
        void navigator.clipboard
            ?.writeText(value)
            .then(() => notify('Секретный ключ скопирован. Храните его в надёжном месте.', 'success'))
            .catch(() => notify('Не удалось скопировать — выделите ключ вручную', 'error'));
        return;
    }
    if (target.id === 'download-key') {
        const value = document.querySelector('#new-key-value')?.textContent ?? '';
        downloadText('nsec.txt', `Ветка · секретный ключ Nostr\n\n${value}\n\nНикому не показывайте этот файл.\n`);
        return;
    }
    if (target.id === 'finish-login') {
        closeDialog('login');
        render();
        return;
    }
    if (target.id === 'refresh-trust') {
        void store.refreshCounterparties();
        return;
    }
    if (target.id === 'reset-filters') {
        store.updateSettings({ sort: 'trust' });
        closeDialog('filters');
        return;
    }
    if (target.id === 'save-key') {
        void saveKeyCopy();
    }
});

/** Все комментарии текущей темы в плоском виде — для поиска по id. */
function findAllViews(): ReturnType<Store['collectTopicViews']> {
    const route = parseRoute();
    if (route.name !== 'thread' || !route.topic) return [];
    return store.collectTopicViews(route.topic);
}

function resetComposer(): void {
    const form = document.querySelector<HTMLFormElement>('#composer');
    if (!form) return;
    form.dataset.parent = '';
    form.dataset.parentPubkey = '';
    const label = document.querySelector('#composer-label');
    if (label) label.textContent = 'Новый комментарий';
    const cancel = document.querySelector<HTMLButtonElement>('#cancel-reply');
    if (cancel) cancel.hidden = true;
}

async function submitReaction(button: HTMLButtonElement): Promise<void> {
    const current = session.session;
    if (!current) {
        prepareLoginDialog();
        openDialog('login');
        return;
    }
    const vote = button.dataset.reaction as Vote;
    const comment = store.comment(button.dataset.commentId ?? '');
    if (!comment || (vote !== '+' && vote !== '-')) return;
    if (store.getSettings().relays.length === 0) {
        openDialog('relays');
        return;
    }
    const author = current.keyPair.publicKey;
    const previous = store.reaction(comment.id, author);
    const key = comment.id + author;
    if (previous?.vote === vote || pendingVotes.has(key)) return;
    pendingVotes.add(key);
    button.disabled = true;
    try {
        const now = Math.floor(Date.now() / 1000);
        const createdAt = Math.max(now, (previous?.event.created_at ?? 0) + 1);
        const report = await store.publish(session.sign(buildReaction(comment, author, vote, createdAt)));
        if (!report.ok) notify('Ни один релей не принял реакцию', 'error');
    } catch {
        notify('Не удалось отправить реакцию', 'error');
    } finally {
        pendingVotes.delete(key);
        button.disabled = false;
    }
}

function saveKeyCopy(): Promise<void> {
    const passwordInput = document.querySelector<HTMLInputElement>('#profile-password');
    const password = passwordInput?.value ?? '';
    if (password.length < 8) {
        notify('Пароль для локальной копии — минимум 8 символов', 'error');
        return Promise.resolve();
    }
    return session.persist(password).then((ok) => {
        notify(ok ? 'Зашифрованная копия ключа сохранена в этом браузере' : 'Не удалось сохранить копию ключа', ok ? 'success' : 'error');
        if (passwordInput) passwordInput.value = '';
    });
}

function downloadText(filename: string, content: string): void {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------------------ формы */

document.addEventListener('submit', (event) => {
    const form = event.target as HTMLFormElement | null;
    if (!form) return;

    if (form.id === 'lookup-form') {
        event.preventDefault();
        const input = form.elements.namedItem('target') as HTMLInputElement | null;
        const topic = normaliseTopicUrl(input?.value ?? '');
        if (!topic) {
            input?.setCustomValidity('Введите полный адрес страницы, например https://example.com/article');
            input?.reportValidity();
            return;
        }
        location.hash = `#/thread/${encodeURIComponent(topic.id)}`;
        return;
    }

    if (form.id === 'new-topic-form') {
        event.preventDefault();
        const targetInput = form.elements.namedItem('target') as HTMLInputElement | null;
        const topic = normaliseTopicUrl(targetInput?.value ?? '');
        if (!topic) {
            targetInput?.setCustomValidity('Введите полный адрес страницы');
            targetInput?.reportValidity();
            return;
        }
        const titleInput = form.elements.namedItem('title') as HTMLInputElement | null;
        const title = titleInput?.value.trim() ?? '';
        closeDialog('new-topic');
        const destination = `#/thread/${encodeURIComponent(topic.id)}`;
        if (title) store.rememberTopic(topic, title);
        if (location.hash === destination) render();
        else location.hash = destination;
        form.reset();
        return;
    }

    if (form.id === 'composer') {
        event.preventDefault();
        void submitComment(form);
        return;
    }

    if (form.id === 'login-form') {
        event.preventDefault();
        const input = form.elements.namedItem('key') as HTMLInputElement | null;
        const parsed = parseKeyInput(input?.value ?? '', 'secret');
        if (!parsed || parsed.kind !== 'secret' || !selfTestKey(parsed.secretKey)) {
            input?.setCustomValidity('Это не похоже на секретный ключ. Нужен nsec… или 64 hex-символа.');
            input?.reportValidity();
            return;
        }
        session.login(parsed.secretKey, { name: '', about: '' });
        afterLogin();
        closeDialog('login');
        return;
    }

    if (form.id === 'create-form') {
        event.preventDefault();
        const nameInput = form.elements.namedItem('name') as HTMLInputElement | null;
        const aboutInput = form.elements.namedItem('about') as HTMLTextAreaElement | null;
        const name = nameInput?.value.trim() ?? '';
        if (!name) {
            nameInput?.setCustomValidity('Введите имя');
            nameInput?.reportValidity();
            return;
        }
        const created = session.create({ name, about: aboutInput?.value.trim() ?? '' });
        const panel = document.querySelector<HTMLElement>('#new-key-panel');
        const value = document.querySelector<HTMLElement>('#new-key-value');
        if (value) value.textContent = created.keyPair.nsec;
        if (panel) panel.hidden = false;
        const existing = document.querySelector<HTMLElement>('#login-form');
        const creating = document.querySelector<HTMLElement>('#create-form');
        if (existing) existing.hidden = true;
        if (creating) creating.hidden = true;
        const tabs = document.querySelector<HTMLElement>('.tabs');
        if (tabs) tabs.hidden = true;
        afterLogin(true);
        return;
    }

    if (form.id === 'restore-form') {
        event.preventDefault();
        const input = form.elements.namedItem('password') as HTMLInputElement | null;
        const password = input?.value ?? '';
        void session.restoreFromStorage(password).then((restored) => {
            if (!restored) {
                notify('Пароль не подошёл или копия повреждена', 'error');
                input?.select();
                return;
            }
            form.reset();
            afterLogin();
            closeDialog('login');
            notify('Ключ восстановлен из сохранённой копии', 'success');
        });
        return;
    }

    if (form.id === 'profile-form') {
        event.preventDefault();
        void submitProfile(form);
        return;
    }

    if (form.id === 'filter-form') {
        event.preventDefault();
        const sortSelect = form.elements.namedItem('sort') as HTMLSelectElement | null;
        const sort = (sortSelect?.value ?? 'trust') as SortMode;
        store.updateSettings({ sort });
        closeDialog('filters');
        render();
        return;
    }

    if (form.id === 'relay-form') {
        event.preventDefault();
        const input = form.elements.namedItem('url') as HTMLInputElement | null;
        const normalised = normaliseRelayUrl(input?.value ?? '');
        if (!normalised) {
            input?.setCustomValidity('Введите адрес wss:// или ws://');
            input?.reportValidity();
            return;
        }
        if (addRelay(normalised) && input) input.value = '';
        return;
    }
});

/** Сбрасываем пользовательские ошибки валидации при вводе. */
document.addEventListener('input', (event) => {
    const target = event.target as HTMLElement | null;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.setCustomValidity('');
    }
    if (target?.id === 'relay-search') syncRelayCatalog();
    if (target?.id === 'comment-text' && target instanceof HTMLTextAreaElement) {
        const counter = document.querySelector('#comment-counter');
        if (counter) {
            counter.textContent = `${target.value.length} / 2000`;
            counter.classList.toggle('over', target.value.length > 2000);
        }
    }
});

document.addEventListener('change', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.id === 'key-saved' && target instanceof HTMLInputElement) {
        const button = document.querySelector<HTMLButtonElement>('#finish-login');
        if (button) button.disabled = !target.checked;
    }
});

async function submitProfile(form: HTMLFormElement): Promise<void> {
    const current = session.session;
    if (!current) return;
    const data = new FormData(form);
    const name = String(data.get('displayName') ?? '').trim();
    if (!name) {
        notify('Введите имя', 'error');
        return;
    }
    const didInput = form.querySelector<HTMLInputElement>('#profile-did');
    const rawDid = didInput?.value.trim() ?? '';
    const agentDid = parseAgentDid(rawDid) ?? undefined;
    if (rawDid && !agentDid) {
        didInput?.setCustomValidity('Введите DID вида did:cybercore:… или ссылку на кибервизитку');
        didInput?.reportValidity();
        return;
    }
    const pubkey = current.keyPair.publicKey;
    const previous = store.profileEvent(pubkey);
    const profile: Profile = {
        ...(store.profiles.get(pubkey) ?? current.profile),
        name, about: String(data.get('bio') ?? '').trim(), agentDid,
    };
    const createdAt = Math.max(Math.floor(Date.now() / 1000), (previous?.created_at ?? 0) + 1);
    const event = session.buildProfileEvent(createdAt, profile, previous?.content);
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!event || !button || button.disabled) return;
    button.disabled = true;
    try {
        const report = await store.publish(session.sign(event));
        if (!report.ok) {
            notify('Релеи не приняли профиль. Проверьте подключения и повторите сохранение.', 'error');
            return;
        }
        if (session.session === current) {
            session.updateProfile(profile);
            closeDialog('profile');
        }
        notify('Профиль опубликован на релеях', 'success');
    } catch {
        notify('Не удалось опубликовать профиль', 'error');
    } finally {
        button.disabled = false;
    }
}

async function submitComment(form: HTMLFormElement): Promise<void> {
    const current = session.session;
    if (!current) return;
    const textarea = form.elements.namedItem('text') as HTMLTextAreaElement | null;
    const text = textarea?.value.trim() ?? '';
    if (!text) {
        textarea?.setCustomValidity('Введите текст комментария');
        textarea?.reportValidity();
        return;
    }
    const route = parseRoute();
    if (route.name !== 'thread' || !route.topic) return;
    if (store.getSettings().relays.length === 0) {
        openDialog('relays');
        return;
    }

    const parentId = form.dataset.parent || null;
    const parentPubkey = form.dataset.parentPubkey || null;
    const parent = parentId ? { id: parentId, pubkey: parentPubkey ?? '' } : null;

    const draft = {
        topic: route.topic,
        content: text,
        parent,
        createdAt: Math.floor(Date.now() / 1000),
    };
    const event = buildCommentEvent(draft, current.keyPair.publicKey);
    // Заголовок темы прикладываем к первому комментарию: так его увидят все, а не
    // только тот, кто открывал обсуждение.
    const title = store.topicTitle(route.topic);
    if (title && store.topicCount(route.topic) === 0) {
        event.tags.push(['title', title.slice(0, 100)]);
    }
    const target = COMMENT_WORK_BITS;

    const publishButton = document.querySelector<HTMLButtonElement>('#publish-button');
    if (publishButton) publishButton.disabled = true;
    try {
        const signed = target > 0 ? await publishComment(event, target) : signEvent(event, current.keyPair.secretKey);
        const report = await store.publish(signed);
        if (report.ok) {
            notify(`Опубликовано: приняли ${report.accepted} из ${report.total} релеев`, 'success');
            form.reset();
            resetComposer();
            const counter = document.querySelector('#comment-counter');
            if (counter) counter.textContent = '0 / 2000';
            render();
        } else {
            notify('Ни один релей не принял комментарий. Проверьте соединение на кнопке «Релеи».', 'error');
        }
    } catch (error) {
        notify(error instanceof Error ? error.message : 'Не удалось отправить комментарий', 'error');
    } finally {
        if (publishButton) publishButton.disabled = false;
    }
}

/* ------------------------------------------------------------------- вход */

function updateCyberCoreLogin(): void {
    document.querySelectorAll<HTMLButtonElement>('[data-cybercore-login]').forEach((button) => {
        button.disabled = !cyberCoreLogin || cyberCoreBusy;
    });
    const link = document.querySelector<HTMLButtonElement>('#link-cybercore');
    if (link) link.hidden = !cyberCoreLogin;
    const hint = document.querySelector<HTMLElement>('#cybercore-login-help');
    if (hint && cyberCoreLogin) hint.textContent = 'DID и пароль вводятся на странице CyberCore.';
}

async function startCyberCoreLogin(linking: boolean): Promise<void> {
    if (!cyberCoreLogin || cyberCoreBusy) return;
    const current = session.session;
    if (linking && !current) return;
    const didInput = document.querySelector<HTMLInputElement>('#profile-did');
    const enteredDid = linking ? didInput?.value.trim() : undefined;
    const expectedDid = parseAgentDid(enteredDid) ?? undefined;
    if (enteredDid && !expectedDid) {
        didInput?.setCustomValidity('Введите DID или ссылку на кибервизитку');
        didInput?.reportValidity();
        return;
    }
    cyberCoreBusy = true;
    updateCyberCoreLogin();
    try {
        const authorization = await beginCyberCoreLogin(cyberCoreLogin, new URL(location.href), sessionStorage, {
            linkPubkey: linking ? current?.keyPair.publicKey : undefined,
            expectedDid,
        });
        location.assign(authorization.href);
    } catch (error) {
        notify(error instanceof CyberCoreLoginError ? error.message
            : 'Не удалось открыть вход CyberCore. Проверьте настройки провайдера.', 'error');
    } finally {
        cyberCoreBusy = false;
        updateCyberCoreLogin();
    }
}

async function finishCyberCoreLogin(page: URL): Promise<void> {
    const current = session.session;
    try {
        if (!cyberCoreLogin) throw new CyberCoreLoginError('Вход через CyberCore в этой сборке не настроен');
        const identity = await completeCyberCoreLogin(cyberCoreLogin, page, sessionStorage);
        if (identity.linkPubkey && current?.keyPair.publicKey !== identity.linkPubkey) {
            throw new CyberCoreLoginError('Исходный профиль Nostr недоступен. Повторите привязку из профиля.');
        }
        const signingKey = await cyberCoreSigningKey(
            cache, cyberCoreLogin.issuer.href, identity.did,
            identity.linkPubkey ? current?.keyPair.secretKey : undefined,
        );
        if (session.session !== current) throw new CyberCoreLoginError('Профиль изменился во время входа. Повторите вход.');
        const profile: Profile = identity.linkPubkey && current
            ? { ...current.profile, agentDid: identity.did }
            : { name: identity.name, about: '', agentDid: identity.did };
        session.login(signingKey, profile, identity.did);
        const returned = withoutCyberCoreResponse(page);
        returned.hash = identity.hash;
        history.replaceState(history.state, '', returned);
        afterLogin();
        closeDialog('login');
        closeDialog('profile');
        notify('Вход через CyberCore подтверждён', 'success');
    } catch (error) {
        notify(error instanceof CyberCoreLoginError || error instanceof CyberCoreKeyConflict
            ? error.message : 'Не удалось проверить вход через CyberCore или открыть локальный ключ Nostr.', 'error');
    } finally {
        cyberCoreBusy = false;
        updateCyberCoreLogin();
    }
}

function prepareLoginDialog(): void {
    const panels = document.querySelectorAll<HTMLElement>('[data-panel]');
    panels.forEach((panel) => {
        panel.hidden = panel.dataset.panel !== 'existing';
    });
    const tabs = document.querySelector<HTMLElement>('.tabs');
    if (tabs) tabs.hidden = false;
    document.querySelectorAll<HTMLElement>('.tab').forEach((tab) => {
        const active = tab.dataset.tab === 'existing';
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
    });
    const newKeyPanel = document.querySelector<HTMLElement>('#new-key-panel');
    if (newKeyPanel) newKeyPanel.hidden = true;
    const restoreForm = document.querySelector<HTMLFormElement>('#restore-form');
    if (restoreForm) {
        restoreForm.hidden = true;
        restoreForm.reset();
    }
    const restore = document.querySelector<HTMLButtonElement>('#restore-link');
    if (restore) restore.hidden = !readStoredSession();
}

document.addEventListener('click', (event) => {
    const tab = (event.target as HTMLElement | null)?.closest<HTMLElement>('.tab');
    if (!tab) return;
    const which = tab.dataset.tab;
    document.querySelectorAll<HTMLElement>('.tab').forEach((item) => {
        const active = item === tab;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll<HTMLElement>('[data-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.panel !== which;
    });
});

document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.id !== 'restore-link') return;
    const form = document.querySelector<HTMLFormElement>('#restore-form');
    const loginForm = document.querySelector<HTMLElement>('#login-form');
    const tabs = document.querySelector<HTMLElement>('.tabs');
    if (loginForm) loginForm.hidden = true;
    if (tabs) tabs.hidden = true;
    if (form) {
        form.hidden = false;
        form.querySelector<HTMLInputElement>('#restore-password')?.focus();
    }
});

function afterLogin(created = false): void {
    const current = session.session;
    if (!current) return;
    const pubkey = current.keyPair.publicKey;
    void store.loadSavedProfile(pubkey);
    store.requestProfile(pubkey);

    if (created) {
        const profileEvent = session.buildProfileEvent();
        if (profileEvent) {
            const signed = signEvent(profileEvent, current.keyPair.secretKey);
            void store.publish(signed);
        }
    }

    render();
}

/* ----------------------------------------------------------------- запуск */

store.subscribe(render);
session.onChange(() => {
    syncHeader();
    // После входа/выхода нужно перерисовать страницу целиком: композер и подписи
    // зависят от сессии, а не только от списка комментариев.
    lastTopicKey = null;
    render();
});

window.addEventListener('hashchange', () => {
    render();
});

window.addEventListener('beforeunload', () => {
    store.stop();
    miner.terminate();
});

updateCyberCoreLogin();
render();

void store
    .start()
    .then(() => {
        // Разблокированный ключ живёт до закрытия вкладки: перезагрузка не
        // должна выкидывать из профиля.
        const restored = session.restoreFromTab();
        if (restored) afterLogin();
        if (cyberCoreCallback) void finishCyberCoreLogin(initialPage);
        const stored = readStoredSession();
        if (stored) {
            const restore = document.querySelector<HTMLButtonElement>('#restore-link');
            if (restore) restore.hidden = false;
        }
        render();
    })
    .catch((error: unknown) => {
        notify(error instanceof Error ? error.message : 'Не удалось запустить приложение', 'error');
    });

// Экспорт для отладки в консоли браузера.
declare global {
    interface Window {
        __akim?: { store: Store };
    }
}
window.__akim = { store };
