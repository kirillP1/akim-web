/**
 * Точка входа приложения: маршрутизация, диалоги, отправка комментариев.
 *
 * Рендер целиком на строках: этого достаточно для объёма интерфейса и исключает
 * целый класс ошибок с ручным обновлением DOM. Все значения проходят через
 * escapeHtml/attr, а обработчики навешиваются делегированием.
 */

import './styles.css';
import { normaliseTopicUrl, safeHostOf, type Topic } from './lib/topic';
import { buildCommentEvent } from './nostr/comments';
import { signEvent, type NostrEvent, type UnsignedEvent } from './nostr/event';
import { parseKeyInput, selfTestKey } from './nostr/keys';
import { applyMined, verifyWork } from './nostr/pow';
import { DEFAULT_RELAYS, loadSettings, Store, type SortMode } from './state/store';
import { Miner, type MineOutcome } from './state/miner';
import { SessionManager, readStoredSession, type Profile } from './state/session';
import { RelayPool } from './nostr/relay';
import { requiredDifficulty } from './trust/policy';
import type { ServerContext } from './ui/context';
import { escapeHtml, groupDigits, hashRate, plural } from './ui/format';
import {
    renderAbout,
    renderCommentList,
    renderComposer,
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
const store = new Store(loadSettings());
const miner = new Miner();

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

    switch (route.name) {
        case 'home':
            lastTopicKey = null;
            app!.innerHTML = renderHome(ctx);
            break;
        case 'about':
            lastTopicKey = null;
            app!.innerHTML = renderAbout(ctx);
            break;
        case 'profile':
            lastTopicKey = null;
            app!.innerHTML = renderProfile(ctx, route.pubkey!);
            break;
        case 'thread': {
            const topic = route.topic!;
            const key = topic.id;
            const changed = lastTopicKey !== key;
            lastTopicKey = key;
            if (changed) {
                app!.innerHTML = renderTopic(ctx, topic);
                void store.loadTopic(topic).then(() => {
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

    const countElement = document.querySelector<HTMLElement>('#comment-count');
    if (countElement) countElement.textContent = String(total);

    // Счётчик в карточке темы на этой же странице тоже должен совпадать.
    const topicTotal = document.querySelector<HTMLElement>('#topic-total');
    if (topicTotal) topicTotal.textContent = String(total);

    const budget = showAllComments ? Number.POSITIVE_INFINITY : RENDER_BUDGET;
    container.innerHTML = views.length
        ? renderCommentList(ctx, views, topic, budget)
        : `<div class="panel empty"><strong>Комментариев пока нет</strong><p>Начните обсуждение — комментарий уйдёт на релеи и станет виден всем.</p></div>`;

    if (focusCommentId) {
        const target = document.getElementById(`comment-${focusCommentId}`);
        target?.focus();
    }
    updateComposerHint();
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
        if (current) profileLink.textContent = current.profile.name || 'Мой профиль';
    }
}

function syncRelays(): void {
    const states = store.getRelayStates();
    const open = states.filter((state) => state.status === 'open').length;
    const dot = document.querySelector<HTMLElement>('#relay-dot');
    const label = document.querySelector<HTMLElement>('#relay-count');
    if (dot) {
        const status = open > 0 ? 'open' : states.some((state) => state.status === 'connecting') ? 'connecting' : states.some((state) => state.status === 'error') ? 'error' : 'idle';
        dot.dataset.status = status;
    }
    if (label) label.textContent = `Релеи ${open}/${states.length}`;

    const list = document.querySelector<HTMLElement>('#relay-list');
    if (list && document.querySelector('#relays')?.hasAttribute('open')) {
        list.innerHTML = states
            .map(
                (state) => `<li class="relay-item">
                    <span>${escapeHtml(state.url)}</span>
                    <span class="relay-state">${escapeHtml(relayStatusLabel(state.status))}</span>
                </li>`,
            )
            .join('');
    }

    const topicRelays = document.querySelector<HTMLElement>('#topic-relays');
    if (topicRelays) topicRelays.textContent = `${open} из ${states.length} подключено`;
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
    if (body) body.innerHTML = renderTrust(ctx);
}

/* -------------------------------------------------------------- диалог профиля */

function fillProfileDialog(): void {
    const current = session.session;
    if (!current) return;
    const nameInput = document.querySelector<HTMLInputElement>('#profile-name');
    const bioInput = document.querySelector<HTMLTextAreaElement>('#profile-bio');
    if (nameInput) nameInput.value = current.profile.name;
    if (bioInput) bioInput.value = current.profile.about;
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
    if (!profile) throw new Error('Нет активной сессии');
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

    const followButton = target.closest<HTMLElement>('[data-follow]');
    if (followButton) {
        void toggleFollow(followButton.dataset.follow, followButton);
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
        store.setRoot(null);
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
        const root = session.pubkey;
        if (!root) {
            notify('Войдите по ключу, чтобы построить сеть доверия', 'error');
            return;
        }
        notify('Запрашиваю списки подписок у релеев…', 'info');
        void store.loadTrustNetwork([root]).then(() => {
            renderTrustDialog();
            notify('Сеть доверия пересчитана', 'success');
        });
        return;
    }
    if (target.id === 'reset-relays') {
        store.updateSettings({ relays: DEFAULT_RELAYS });
        notify('Список релеев восстановлен по умолчанию', 'info');
        render();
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

async function toggleFollow(pubkey: string | undefined, button: HTMLElement): Promise<void> {
    if (!pubkey) return;
    if (!session.session) {
        notify('Войдите по ключу, чтобы управлять доверием', 'error');
        return;
    }
    const added = session.toggleFollow(pubkey);
    store.setOwnFollows(session.session.keyPair.publicKey, [...session.session.follows]);
    notify(added ? 'Добавлено в вашу сеть доверия' : 'Убрано из вашей сети доверия', 'success');

    // Публикуем обновлённый список подписок (NIP-02), чтобы сеть была общей для ваших устройств.
    const contactList = session.buildContactListEvent(store.getSettings().relays[0] ?? '');
    if (contactList) {
        const signed = session.sign(contactList);
        const report = await store.getPool().publish(signed);
        if (!report.ok) notify('Список подписок сохранён локально, но релеи его не приняли', 'error');
    }

    button.textContent = added ? 'Отписаться' : 'Доверять';
    render();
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
        if (title) sessionStorage.setItem(`topic-title:${topic.id}`, title);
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
        afterLogin();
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
        const nameInput = form.elements.namedItem('displayName') as HTMLInputElement | null;
        const bioInput = form.elements.namedItem('bio') as HTMLTextAreaElement | null;
        const name = nameInput?.value.trim() ?? '';
        if (!name) {
            nameInput?.setCustomValidity('Введите имя');
            nameInput?.reportValidity();
            return;
        }
        session.updateProfile({ name, about: bioInput?.value.trim() ?? '' });
        const profileEvent = session.buildProfileEvent();
        if (profileEvent) {
            void store.getPool().publish(session.sign(profileEvent)).then((report) => {
                notify(report.ok ? 'Профиль опубликован на релеях' : 'Профиль сохранён локально, релеи не ответили', report.ok ? 'success' : 'error');
            });
        }
        closeDialog('profile');
        render();
        return;
    }

    if (form.id === 'filter-form') {
        event.preventDefault();
        const sortSelect = form.elements.namedItem('sort') as HTMLSelectElement | null;
        const hideInput = form.elements.namedItem('hideUntrusted') as HTMLInputElement | null;
        const sort = (sortSelect?.value ?? 'trust') as SortMode;
        store.updateSettings({ sort, hideUntrusted: Boolean(hideInput?.checked) });
        closeDialog('filters');
        render();
        return;
    }

    if (form.id === 'relay-form') {
        event.preventDefault();
        const input = form.elements.namedItem('url') as HTMLInputElement | null;
        const normalised = RelayPool.normalise(input?.value ?? '');
        if (!normalised) {
            input?.setCustomValidity('Адрес релея должен начинаться с wss://');
            input?.reportValidity();
            return;
        }
        const added = store.getPool().addAndConnect(normalised);
        if (!added) {
            notify('Такой релей уже есть в списке', 'error');
            return;
        }
        store.updateSettings({ relays: [...store.getSettings().relays, normalised] });
        if (input) input.value = '';
        syncRelays();
        notify('Релей добавлен', 'success');
        return;
    }
});

/** Сбрасываем пользовательские ошибки валидации при вводе. */
document.addEventListener('input', (event) => {
    const target = event.target as HTMLElement | null;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.setCustomValidity('');
    }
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
    if (target?.id === 'hide-untrusted' && target instanceof HTMLInputElement) {
        store.updateSettings({ hideUntrusted: target.checked });
        render();
    }
    if (target?.id === 'key-saved' && target instanceof HTMLInputElement) {
        const button = document.querySelector<HTMLButtonElement>('#finish-login');
        if (button) button.disabled = !target.checked;
    }
});

function updateComposerHint(): void {
    const hint = document.querySelector<HTMLElement>('#compose-identity');
    if (!hint) return;
    const current = session.session;
    if (!current) return;
    const required = requiredDifficulty(store.trust, current.keyPair.publicKey);
    const elapsed = required <= 8 ? 0 : Math.max(1, Math.round(2 ** required / 150_000));
    hint.textContent =
        required <= 8
            ? 'Отправка мгновенная: вам доверяют, проверка не нужна'
            : required <= 10
              ? 'Отправка займёт мгновение: вы в сети доверия'
              : `Перед отправкой компьютер решит задачу, чтобы отсечь спам: примерно ${elapsed} с`;
    hint.title = `Требуется ${required} бит доказательства работы (NIP-13)`;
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
    const title = sessionStorage.getItem(`topic-title:${route.topic.id}`);
    if (title && store.topicCount(route.topic) === 0) {
        event.tags.push(['title', title.slice(0, 100)]);
    }
    const target = requiredDifficulty(store.trust, current.keyPair.publicKey);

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

/** После входа: профиль, граф подписок, корень доверия. */
function afterLogin(): void {
    const current = session.session;
    if (!current) return;
    const pubkey = current.keyPair.publicKey;
    store.setRoot(pubkey);
    store.requestProfile(pubkey);

    if (current.profile.name) {
        const profileEvent = session.buildProfileEvent();
        if (profileEvent) {
            const signed = signEvent(profileEvent, current.keyPair.secretKey);
            void store.getPool().publish(signed);
        }
    }

    // Свой профиль читаем из сети, если локально он пуст.
    if (current.follows.length > 0) store.setOwnFollows(pubkey, current.follows);
    void store.loadTrustNetwork([pubkey]);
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

render();

void store
    .start()
    .then(() => {
        // Разблокированный ключ живёт до закрытия вкладки: перезагрузка не
        // должна выкидывать из профиля.
        const restored = session.restoreFromTab();
        if (restored) {
            store.setRoot(restored.keyPair.publicKey);
            if (restored.profile.name || restored.follows.length > 0) {
                store.setOwnFollows(restored.keyPair.publicKey, restored.follows);
            }
            store.requestProfile(restored.keyPair.publicKey);
        }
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
        __akim?: { store: Store; session: SessionManager };
    }
}
window.__akim = { store, session };
