// Permite HTTP sin TLS en el APK de release SOLO cuando se pide (ALLOW_CLEARTEXT=1): lo usa la
// CI para que la app del emulador hable con el backend local en http://10.0.2.2:3000.
// En producción la API va por HTTPS y esta opción no se activa. Expo Go no la necesita.
const { withAndroidManifest } = require('expo/config-plugins');

module.exports = function withCleartext(config) {
  if (process.env.ALLOW_CLEARTEXT !== '1') return config;
  return withAndroidManifest(config, (c) => {
    c.modResults.manifest.application[0].$['android:usesCleartextTraffic'] = 'true';
    return c;
  });
};
