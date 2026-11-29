'use strict';

const tseslint = require('@typescript-eslint/eslint-plugin');
const tsParser = require('@typescript-eslint/parser');
const js = require('@eslint/js');
const globals = require('globals');

const unusedVars = ['error', {
    argsIgnorePattern: '^_',
    caughtErrorsIgnorePattern: '^_',
}];

module.exports = [
    {
        ignores: ['out/**', 'node_modules/**'],
    },
    {
        files: ['src/**/*.ts'],
        languageOptions: {
            parser: tsParser,
            parserOptions: {
                project: './tsconfig.json',
                tsconfigRootDir: __dirname,
                sourceType: 'module',
            },
        },
        plugins: {
            '@typescript-eslint': tseslint,
        },
        rules: {
            ...tseslint.configs.recommended.rules,
            '@typescript-eslint/no-unused-vars': unusedVars,
        },
    },
    {
        files: ['test/**/*.js', 'eslint.config.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: globals.node,
        },
        rules: {
            ...js.configs.recommended.rules,
            'no-unused-vars': unusedVars,
        },
    },
    {
        files: ['media/**/*.js'],
        languageOptions: {
            sourceType: 'script',
            globals: { ...globals.browser, acquireVsCodeApi: 'readonly' },
        },
        rules: {
            ...js.configs.recommended.rules,
            'no-unused-vars': unusedVars,
        },
    },
];
