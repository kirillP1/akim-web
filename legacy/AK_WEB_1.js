"use strict";

const topics = [
    { id: "https://help.obsidian.md/", title: "Открытые заметки", kind: "Руководство", icon: "≋", color: "", description: "Как вести заметки и связывать их между собой." },
    { id: "https://www.rhs.org.uk/", title: "Городской сад", kind: "Сайт", icon: "✿", color: "mint", description: "Идеи для общего сада и планы на ближайшую встречу." },
    { id: "https://www.openstreetmap.org/", title: "Карта выходного дня", kind: "Карта", icon: "◇", color: "pink", description: "Любимые места для прогулок и коротких поездок." }
];

const comments = new Map([
    [topics[0].id, [
        { id: 1, parent: null, author: "Мила", text: "Мне понравилась идея делать ссылки между заметками. Так проще восстановить ход мысли спустя неделю." },
        { id: 2, parent: 1, author: "Лев", text: "Ещё полезно добавлять к каждой ссылке пару слов о том, зачем она здесь." },
        { id: 3, parent: 2, author: "Мила", text: "Попробую так оформить подборку на этой неделе." },
        { id: 4, parent: null, author: "Саша", text: "А кто-нибудь пробовал вести один общий список источников для всех заметок?" },
        { id: 5, parent: 4, author: "Лев", text: "Да, мне помогает группировка по темам." }
    ]],
    [topics[1].id, [
        { id: 6, parent: null, author: "Саша", text: "Давайте начнём с растений, которым подходит полутень." },
        { id: 7, parent: 6, author: "Мила", text: "Могу принести мяту в горшках." }
    ]],
    [topics[2].id, []]
]);

const app = document.querySelector("#app");
const filterDialog = document.querySelector("#filters");
const filterForm = document.querySelector("#filter-form");
const profileDialog = document.querySelector("#profile");
const profileForm = document.querySelector("#profile-form");
const profileButton = document.querySelector("#profile-button");
const profileLink = document.querySelector("#profile-link");
const newTopicDialog = document.querySelector("#new-topic");
const newTopicForm = document.querySelector("#new-topic-form");
const toast = document.querySelector("#toast");
const defaultSort = "oldest";
let sort = defaultSort;
let profile = null;
let nextProfileId = 1;
let currentThread = null;
let nextId = 8;
let toastTimer;
const invalidSource = "Введите полный HTTP- или HTTPS-адрес, например https://example.com.";

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);

function route(screen, id) {
    return `#/${screen}/${encodeURIComponent(id)}`;
}

function sourceId(value) {
    const text = value.trim();
    if (text.length > 2048 || !/^https?:\/\//i.test(text) || /[\s\\]/u.test(text)) return null;
    try {
        const url = new URL(text);
        if (url.username || url.password || !url.hostname.includes(".") || /[%](?![\da-f]{2})/i.test(text)) return null;
        if (!url.hostname.split(".").every(label => /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(label))) return null;
        return url.href;
    } catch {
        return null;
    }
}

function notify(message) {
    clearTimeout(toastTimer);
    toast.textContent = message;
    toastTimer = setTimeout(() => { toast.textContent = ""; }, 4200);
}

function createTopicButton() {
    return '<button class="button primary" type="button" data-open="new-topic">Создать обсуждение</button>';
}

function showHome() {
    app.innerHTML = `
        <section class="hero">
            <div>
                <h1>Откройте<br><span>обсуждение</span></h1>
                <p>Находите обсуждения по ссылке на статью, видео или другую страницу.</p>
                <form id="lookup-form">
                    <label for="target-link">Ссылка на источник</label>
                    <div class="lookup">
                        <input id="target-link" name="target" type="url" placeholder="https://…" maxlength="2048" required>
                        <button class="button primary" type="submit">Открыть <span aria-hidden="true">→</span></button>
                    </div>
                </form>
            </div>
            <div class="diagram" aria-hidden="true">
                <div class="bubble"><i></i><b></b></div>
                <div class="bubble"><i></i><b></b></div>
                <div class="bubble"><i></i><b></b></div>
            </div>
        </section>
        <section aria-labelledby="topics-title">
            <div class="section-head"><h2 id="topics-title">Обсуждения</h2>${createTopicButton()}</div>
            <div class="cards">${topics.map(topic => `
                <a class="card" href="${route("thread", topic.id)}">
                    <span class="topic-icon ${topic.color}" aria-hidden="true">${topic.icon}</span>
                    <small>${topic.kind}</small>
                    <h3>${escapeHtml(topic.title)}</h3>
                    ${topic.description ? `<p>${escapeHtml(topic.description)}</p>` : ""}
                    <div class="card-bottom"><small>Комментариев: ${comments.get(topic.id).length}</small><span aria-hidden="true">↗</span></div>
                </a>`).join("")}</div>
        </section>`;
}

function showTopic(screen, id) {
    const topic = topics.find(item => item.id === id);
    const title = topic.title;
    const description = topic.description;
    const isThread = screen === "thread";
    currentThread = isThread ? id : null;
    const targetLink = isThread ? "entity" : "thread";
    app.innerHTML = `
        <div class="page">
            <nav class="breadcrumb" aria-label="Путь">
                <a class="text-link" href="#/">Главная</a><span aria-hidden="true">/</span>
                <span aria-current="page">${isThread ? "Обсуждение" : "Сущность"}</span>
            </nav>
            <section class="panel details">
                <div>
                    ${topic ? `<span class="topic-icon ${topic.color}" aria-hidden="true">${topic.icon}</span>` : ""}
                    <h1 class="page-title">${escapeHtml(title)}</h1>
                    <p>${escapeHtml(description)}</p>
                </div>
                <dl>
                    <dt>Источник</dt><dd class="source-url"><a class="text-link" href="${escapeHtml(id)}" target="_blank" rel="noopener noreferrer">${escapeHtml(id)} ↗</a></dd>
                    ${isThread ? "" : `<dt>Тип</dt><dd>${topic.kind}</dd>
                    <dt>Комментариев</dt><dd>${comments.get(id)?.length ?? 0}</dd>`}
                </dl>
                <div class="row"><a class="button secondary" href="${route(targetLink, id)}">
                    ${isThread ? "О сущности" : "Открыть обсуждение"} <span aria-hidden="true">↗</span></a>
                    ${isThread ? '<button class="quiet" type="button" id="relay-button">Загрузить с релеев</button>' : ""}
                </div>
            </section>
            ${isThread ? `
                <section aria-labelledby="thread-title">
                    <div class="section-head">
                        <h2 id="thread-title">Комментарии</h2>
                        <button class="button secondary" type="button" data-open="filters" id="thread-filters">Фильтры</button>
                    </div>
                    <div class="panel composer row" id="registration-prompt">
                        <p>Зарегистрируйтесь, чтобы оставить комментарий.</p>
                        <button class="button secondary" type="button" data-open="profile">Зарегистрироваться</button>
                    </div>
                    <form id="composer" class="panel composer" hidden>
                        <label for="comment-text" id="composer-label">Новый комментарий</label>
                        <textarea id="comment-text" name="text" maxlength="2000" required placeholder="Поделитесь мыслью"></textarea>
                        <div class="row">
                            <button class="button primary" type="submit">Опубликовать</button>
                            <small id="compose-identity"></small>
                            <button class="quiet" id="cancel-reply" type="button" hidden>Отменить ответ</button>
                        </div>
                    </form>
                    <div id="thread-comments"></div>
                </section>` : ""}
        </div>`;
    if (isThread) {
        updateIdentity();
        renderComments();
    }
}

function showProfile() {
    if (!profile) {
        app.innerHTML = `
            <section class="page panel details">
                <h1>Мой профиль</h1>
                <p>Создайте профиль, чтобы публиковать комментарии и видеть их в одном месте.</p>
                <div><button class="button primary" type="button" data-open="profile">Зарегистрироваться</button></div>
            </section>`;
        return;
    }

    const ownComments = [...comments].flatMap(([target, items]) =>
        items.filter(item => item.profileId === profile.id).map(item => ({ target, item }))
    ).sort((a, b) => b.item.id - a.item.id);

    app.innerHTML = `
        <div class="page">
            <nav class="breadcrumb" aria-label="Путь">
                <a class="text-link" href="#/">Главная</a><span aria-hidden="true">/</span>
                <span aria-current="page">Мой профиль</span>
            </nav>
            <section class="panel details">
                <div class="row">
                    <span class="avatar profile-avatar" aria-hidden="true">${escapeHtml(Array.from(profile.name)[0])}</span>
                    <div><p>Мой профиль</p><h1 class="page-title">${escapeHtml(profile.name)}</h1></div>
                </div>
                <div><h2>О себе</h2><p class="profile-bio">${escapeHtml(profile.bio || "Вы пока ничего о себе не рассказали.")}</p></div>
                <div class="row">
                    <button class="button secondary" type="button" data-open="profile">Редактировать профиль</button>
                    <button class="quiet" id="profile-logout" type="button">Выйти</button>
                </div>
            </section>
            <section aria-labelledby="own-comments-title">
                <div class="section-head">
                    <h2 id="own-comments-title">Мои комментарии · ${ownComments.length}</h2>
                    <div class="row"><a class="button secondary" href="#/">Найти обсуждение</a>${createTopicButton()}</div>
                </div>
                ${ownComments.length ? `<ul class="profile-comments">${ownComments.map(({ target, item }) => {
                    const topic = topics.find(entry => entry.id === target);
                    return `<li class="comment">
                        <a class="text-link" href="${route("thread", target)}?comment=${item.id}">${escapeHtml(topic?.title ?? target)} ↗</a>
                        <p>${escapeHtml(item.text)}</p>
                        <small>${item.parent === null ? "Комментарий" : "Ответ"}</small>
                    </li>`;
                }).join("")}</ul>` : '<p class="panel empty">У вас пока нет опубликованных комментариев.</p>'}
            </section>
        </div>`;
}

function renderComments() {
    const items = comments.get(currentThread) ?? [];
    const branches = new Map();
    for (const item of items) {
        const { parent } = item;
        if (!branches.has(parent)) branches.set(parent, []);
        branches.get(parent).push(item);
    }
    function renderBranch(parent) {
        const branch = branches.get(parent);
        if (!branch) return "";
        const ordered = sort === "newest" ? [...branch].reverse() : branch;
        return `<ul>${ordered.map(item => `
            <li><article class="comment" id="comment-${item.id}" tabindex="-1">
                <div class="row"><span class="avatar" aria-hidden="true">${escapeHtml(Array.from(item.author)[0])}</span>
                    <strong>${escapeHtml(item.author)}</strong>
                </div>
                <p>${escapeHtml(item.text)}</p>
                ${profile ? `<button class="quiet" type="button" data-reply="${item.id}">Ответить</button>` : ""}
            </article>${renderBranch(item.id)}</li>`).join("")}</ul>`;
    }

    document.querySelector("#thread-title").textContent = `Комментарии · ${items.length}`;
    document.querySelector("#thread-filters").textContent = sort === "newest" ? "Сначала новые" : "Порядок";
    document.querySelector("#thread-comments").innerHTML = items.length
        ? `<div class="tree">${renderBranch(null)}</div>`
        : '<p class="panel empty">Комментариев пока нет. Начните обсуждение.</p>';
}

function renderRoute() {
    currentThread = null;
    const match = /^#\/(thread|entity)\/([^/?]+)(?:\?comment=(\d+))?$/.exec(location.hash);
    if (!location.hash || location.hash === "#/") {
        showHome();
    } else if (location.hash === "#/profile") {
        showProfile();
    } else {
        try {
            const id = match ? decodeURIComponent(match[2]) : "";
            if (!topics.some(topic => topic.id === id)) throw new URIError("Unknown topic");
            showTopic(match[1], id);
        } catch (error) {
            if (!(error instanceof URIError)) throw error;
            app.innerHTML = '<div class="page panel details"><h1>Страница не найдена</h1><a class="text-link" href="#/">Вернуться на главную</a></div>';
        }
    }
    if (window.scrollY) window.scrollTo(0, 0);
    if (currentThread && match?.[3]) document.getElementById(`comment-${match[3]}`)?.focus();
}

function setReply(item) {
    const composer = document.querySelector("#composer");
    composer.dataset.parent = item?.id ?? "";
    document.querySelector("#composer-label").textContent = item ? `Ответ для ${item.author}` : "Новый комментарий";
    document.querySelector("#cancel-reply").hidden = !item;
}

function updateIdentity() {
    profileButton.hidden = Boolean(profile);
    profileLink.hidden = !profile;
    if (!currentThread) return;
    document.querySelector("#registration-prompt").hidden = Boolean(profile);
    document.querySelector("#composer").hidden = !profile;
    document.querySelector("#compose-identity").textContent = profile ? `Вы пишете как «${profile.name}»` : "";
}

document.addEventListener("click", event => {
    const opener = event.target.closest("[data-open]");
    if (opener?.dataset.open === "new-topic" && profile) newTopicDialog.showModal();
    if (opener?.dataset.open === "profile" || (opener?.dataset.open === "new-topic" && !profile)) {
        profileForm.dataset.next = opener.dataset.open;
        profileForm.elements.displayName.value = profile?.name ?? "";
        profileForm.elements.bio.value = profile?.bio ?? "";
        profileForm.elements.displayName.setCustomValidity("");
        document.querySelector("#profile-title").textContent = profile ? "Редактировать профиль" : "Создать профиль";
        document.querySelector("#profile-submit").textContent = profile ? "Сохранить" : "Зарегистрироваться";
        profileDialog.showModal();
    }
    if (opener?.dataset.open === "filters") {
        filterForm.elements.sort.value = sort;
        filterDialog.showModal();
    }
    const reply = event.target.closest("[data-reply]");
    if (reply) {
        const item = comments.get(currentThread).find(entry => entry.id === Number(reply.dataset.reply));
        setReply(item);
        document.querySelector("#comment-text").focus();
    }
    if (event.target.id === "cancel-reply") {
        setReply();
        document.querySelector("#comment-text").focus();
    }
    if (event.target.id === "relay-button") notify("Релеи сейчас недоступны.");
    if (event.target.id === "profile-logout") {
        profile = null;
        updateIdentity();
        location.hash = "#/";
        notify("Вы вышли из профиля.");
    }
});

app.addEventListener("submit", event => {
    event.preventDefault();
    const form = event.target;
    if (form.id === "lookup-form") {
        const input = form.elements.target;
        const id = sourceId(input.value);
        if (!id) {
            input.setCustomValidity(invalidSource);
            input.reportValidity();
        } else if (topics.some(topic => topic.id === id)) {
            location.hash = route("thread", id);
        } else {
            const target = newTopicForm.elements.target;
            target.value = id;
            target.setCustomValidity("");
            app.querySelector("[data-open='new-topic']").click();
        }
    }
    if (form.id === "composer") {
        if (!profile) return;
        const textarea = form.elements.text;
        const text = textarea.value.trim();
        if (!text) {
            textarea.setCustomValidity("Введите текст комментария");
            textarea.reportValidity();
            return;
        }
        const items = comments.get(currentThread) ?? [];
        items.push({
            id: nextId++,
            parent: form.dataset.parent ? Number(form.dataset.parent) : null,
            author: profile.name,
            profileId: profile.id,
            text
        });
        comments.set(currentThread, items);
        form.reset();
        setReply();
        renderComments();
        notify("Комментарий опубликован.");
    }
});

app.addEventListener("input", event => event.target.setCustomValidity(""));
profileForm.addEventListener("input", event => event.target.setCustomValidity(""));
profileForm.addEventListener("submit", event => {
    event.preventDefault();
    const input = profileForm.elements.displayName;
    const name = input.value.trim();
    if (!name) {
        input.setCustomValidity("Введите имя или псевдоним");
        input.reportValidity();
        return;
    }
    const message = profile ? "Профиль обновлён." : "Профиль создан.";
    const id = profile?.id ?? nextProfileId++;
    profile = { id, name, bio: profileForm.elements.bio.value.trim() };
    for (const items of comments.values()) {
        for (const item of items) {
            if (item.profileId === id) item.author = name;
        }
    }
    updateIdentity();
    if (currentThread) renderComments();
    profileDialog.close();
    if (!currentThread && location.hash === "#/profile") showProfile();
    if (profileForm.dataset.next === "new-topic") newTopicDialog.showModal();
    notify(message);
});
newTopicForm.addEventListener("input", event => event.target.setCustomValidity(""));
newTopicForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!profile) return;
    const { title, target, description } = newTopicForm.elements;
    const name = title.value.trim();
    const id = sourceId(target.value);
    if (!name || !id || topics.some(topic => topic.id === id)) {
        const field = name ? target : title;
        const message = !name ? "Введите название" : !id ? invalidSource : "Обсуждение по этой ссылке уже есть.";
        field.setCustomValidity(message);
        field.reportValidity();
        return;
    }

    topics.unshift({ id, title: name, description: description.value.trim(), kind: "Обсуждение", icon: "≋", color: "" });
    if (!comments.has(id)) comments.set(id, []);
    newTopicForm.reset();
    newTopicDialog.close();
    const destination = route("thread", id);
    if (location.hash === destination) renderRoute();
    else location.hash = destination;
    notify("Обсуждение создано.");
});
filterForm.addEventListener("submit", event => {
    event.preventDefault();
    sort = filterForm.elements.sort.value;
    filterDialog.close();
    if (currentThread) renderComments();
});
document.querySelector("#reset-filters").addEventListener("click", () => {
    filterForm.elements.sort.value = defaultSort;
    filterForm.requestSubmit();
});
window.addEventListener("hashchange", renderRoute);
updateIdentity();
renderRoute();
