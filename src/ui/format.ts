/**
 * Безопасный HTML: значения экранируются, а строки интерфейса собираются
 * только через шаблоны из этого модуля. Никакой пользовательский текст не
 * попадает в разметку без экранирования.
 */

const ESCAPES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

export function escapeHtml(value: unknown): string {
    return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char] as string);
}

/** Экранирование для подстановки в атрибут. */
export const attr = escapeHtml;

/** Безопасная ссылка: только http(s), иначе null. */
export function safeUrl(raw: string): string | null {
    try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.toString();
    } catch {
        return null;
    }
}

/** Первая буква имени в верхнем регистре (для аватара-заглушки). */
export function initial(name: string): string {
    const trimmed = name.trim();
    if (!trimmed) return '·';
    const first = Array.from(trimmed)[0] ?? '·';
    return first.toUpperCase();
}

/** Относительное время по-русски, без внешних зависимостей. */
export function relativeTime(unixSeconds: number, now = Date.now()): string {
    const diffSeconds = Math.round(now / 1000 - unixSeconds);
    if (diffSeconds < 45) return 'только что';
    const minutes = Math.round(diffSeconds / 60);
    if (minutes < 60) return `${minutes} ${plural(minutes, 'минуту', 'минуты', 'минут')} назад`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} ${plural(hours, 'час', 'часа', 'часов')} назад`;
    const days = Math.round(hours / 24);
    if (days < 30) return `${days} ${plural(days, 'день', 'дня', 'дней')} назад`;
    const months = Math.round(days / 30);
    if (months < 12) return `${months} ${plural(months, 'месяц', 'месяца', 'месяцев')} назад`;
    const years = Math.round(months / 12);
    return `${years} ${plural(years, 'год', 'года', 'лет')} назад`;
}

export function plural(count: number, one: string, few: string, many: string): string {
    const mod100 = count % 100;
    const mod10 = count % 10;
    if (mod100 >= 11 && mod100 <= 14) return many;
    if (mod10 === 1) return one;
    if (mod10 >= 2 && mod10 <= 4) return few;
    return many;
}

/** Разбивает число на разряды для читаемости: 1 234 567. */
export function groupDigits(value: number): string {
    return value.toLocaleString('ru-RU');
}

/** Абсолютная дата для title. */
export function absoluteTime(unixSeconds: number): string {
    return new Date(unixSeconds * 1000).toLocaleString('ru-RU', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

/** Формат хешрейта майнера. */
export function hashRate(perSecond: number): string {
    if (!Number.isFinite(perSecond) || perSecond <= 0) return '0 хеш/с';
    if (perSecond >= 1_000_000) return `${(perSecond / 1_000_000).toFixed(1)} млн хеш/с`;
    if (perSecond >= 1_000) return `${(perSecond / 1_000).toFixed(0)} тыс. хеш/с`;
    return `${Math.round(perSecond)} хеш/с`;
}
