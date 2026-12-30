// next/font accepts mocked CSS keyed by the Google Fonts request URL.
module.exports = new Proxy({}, {
    get: (_, url) => String(url).includes('Instrument+Sans')
        ? "@font-face { font-family: 'Instrument Sans'; src: local('Arial'); }"
        : "@font-face { font-family: 'Inter'; font-weight: 700; src: local('Arial Bold'); }",
});
