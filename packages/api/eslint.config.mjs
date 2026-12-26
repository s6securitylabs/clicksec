import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';
import prettierPlugin from 'eslint-plugin-prettier';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import nodePlugin from 'eslint-plugin-n';
import securityPlugin from 'eslint-plugin-security';

import { CLICKSEC_RESTRICTED_IMPORT_PATTERNS } from '../../eslint.clicksec-architecture.mjs';

export default [
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettierConfig,
  {
    ignores: [
      'node_modules/**',
      'build/**',
      'dist/**',
      'coverage/**',
      'src/coverage/**',
      'migrations/**',
      'migrate-mongo-config.ts',
      '**/*.config.js',
      '**/*.config.mjs',
      'jest.config.js',
      'jest.setup.ts',
    ],
  },
  {
    files: ['src/**/*.ts', '!migrations/**'],
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'simple-import-sort': simpleImportSort,
      prettier: prettierPlugin,
      n: nodePlugin,
      security: securityPlugin,
    },
    rules: {
      ...nodePlugin.configs.recommended.rules,
      ...securityPlugin.configs['recommended-legacy'].rules,
      '@typescript-eslint/ban-ts-comment': 'warn',
      '@typescript-eslint/no-empty-interface': 'off',
      '@typescript-eslint/no-empty-object-type': 'warn',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'warn',
      '@typescript-eslint/no-namespace': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      'n/no-missing-require': [
        'error',
        {
          tryExtensions: ['.js', '.ts', '.json'],
        },
      ],
      'n/no-process-exit': 'warn',
      'n/no-missing-import': 'off',
      'n/no-unpublished-import': [
        'error',
        {
          allowModules: ['mongodb', 'supertest'],
        },
      ],
      'n/no-unsupported-features/es-syntax': [
        'error',
        {
          ignores: ['modules'],
        },
      ],
      'prettier/prettier': 'error',
      'simple-import-sort/imports': 'error',
      'simple-import-sort/exports': 'error',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^\\.\\.(/|$)',
              message:
                'Use the @/ path alias instead of parent-relative imports (../).',
            },
            ...CLICKSEC_RESTRICTED_IMPORT_PATTERNS,
          ],
        },
      ],
    },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        console: 'readonly',
        process: 'readonly',
        module: 'readonly',
        require: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        exports: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        setImmediate: 'readonly',
        clearImmediate: 'readonly',
        global: 'readonly',
      },
    },
  },
  // Root API lint reaches standalone .mjs scripts with parserOptions.project;
  // tsconfig.json excludes them. Keep JavaScript rules active while disabling
  // project-only TypeScript checks for these proof scripts.
  {
    files: ['scripts/**/*.mjs'],
    rules: tseslint.configs.disableTypeChecked.rules,
    languageOptions: {
      parserOptions: { project: false },
      globals: {
        URL: 'readonly',
        AbortSignal: 'readonly',
        AggregateError: 'readonly',
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
  // This proof indexes fixed two-team fixture data and opens only a path given
  // to it by the disposable fixture. The exception is here, not in the file,
  // because the commit hook's own lint does not know the security rules.
  {
    files: ['scripts/clicksec-managed-read-proof.mjs'],
    rules: {
      'security/detect-object-injection': 'off',
      'security/detect-non-literal-fs-filename': 'off',
    },
  },
  // This private cost-proof worker runs directly in an owned Node process;
  // it is not compiled by the TypeScript project. Keep its JavaScript,
  // Node and security rules while disabling project-only checks.
  {
    files: ['src/governance/testSupport/hotUsageReconciliationSetupWorker.cjs'],
    rules: tseslint.configs.disableTypeChecked.rules,
    languageOptions: {
      parserOptions: { project: false },
      globals: {
        AbortSignal: 'readonly',
        fetch: 'readonly',
      },
    },
  },
  // The cost fixture reserves a fresh UUID path before setup and pins its
  // opened directory descriptor. Later filesystem operations check that
  // exact directory's inode; changed directory identity remains unresolved.
  {
    files: ['src/governance/testSupport/hotUsageReconciliationFixture.ts'],
    rules: {
      'security/detect-non-literal-fs-filename': 'off',
    },
  },
  // Cleanup addresses only the validated private fixture directory and rechecks
  // its captured inode and the recorded container labels.
  {
    files: ['src/testSupport/genuineArchiveProductRuntime.ts'],
    rules: {
      'security/detect-non-literal-fs-filename': 'off',
    },
  },
  // The managed reader opens only an operator-configured path and checks the
  // opened descriptor before reading. Its test uses a disposable temp path.
  {
    files: [
      'src/services/clicksecManagedReadBinding.ts',
      'src/services/__tests__/clicksecManagedReadBinding.test.ts',
    ],
    rules: {
      'security/detect-non-literal-fs-filename': 'off',
    },
  },
];
