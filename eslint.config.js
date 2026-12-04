import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'uploads/**/*', 'processed/**/*', 'thumbnails/**/*', 'music/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
