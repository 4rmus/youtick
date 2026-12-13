import { useSyncExternalStore } from 'react';

function subscribe(onChange: () => void) {
    window.addEventListener('languagechange', onChange);
    return () => window.removeEventListener('languagechange', onChange);
}

// A primitive snapshot stays stable across renders. Never guess payment availability on the server.
function snapshot() {
    return navigator.languages?.length ? navigator.languages.join(',') : navigator.language;
}

export function useBrowserLanguages() {
    const value = useSyncExternalStore(subscribe, snapshot, () => null);
    return { languages: value?.split(',') ?? null, turkish: /^tr(?:-|,|$)/i.test(value ?? '') };
}
