// Staging and production can coexist on a device without sharing credentials or deep links.
module.exports = ({ config }) => {
  if (process.env.VELTRIX_APP_VARIANT !== 'staging') return config;
  return {
    ...config,
    name: 'VeltriX Preview',
    scheme: 'veltrix-preview',
    android: { ...config.android, package: 'com.veltrix.app.staging' },
    ios: { ...config.ios, bundleIdentifier: 'com.veltrix.app.staging' },
  };
};
