// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*', '.expo/*'],
  },
  {
    rules: {
      // useRemote(load, deps) takes a dependency list like useEffect: check it at every call site.
      'react-hooks/exhaustive-deps': ['warn', { additionalHooks: '(useRemote)' }],
    },
  },
]);
