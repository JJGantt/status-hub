// `npm run check`: the one rule is a name nothing defines. Run by the image build, so such a name cannot ship.
import globals from 'globals';
const rules = { 'no-undef': 'error' };
const linterOptions = { reportUnusedDisableDirectives: 'off' };
export default [
  { ignores: ['public/dist/**', 'node_modules/**'] },
  { files: ['public/**/*.js'], linterOptions, rules,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.browser, HUB_BUILD: 'readonly' } } },
  { files: ['public/*worker.js'], languageOptions: { globals: globals.worker } },
  { files: ['**/*.js'], ignores: ['public/**'], linterOptions, rules,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: globals.node } },
];
