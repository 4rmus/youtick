// Let a per-second bucket refill. Never shorten a longer server cooldown to fit a request.
export function throttleDelay(response: Response): number {
    const value = response.headers.get('Retry-After')?.trim();
    const delay = !value ? 0 : /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Math.max(1_100, Number.isNaN(delay) ? 0 : delay);
}
