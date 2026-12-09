import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VERSION } from './version.js';

const read = (file: string) => (JSON.parse(fs.readFileSync(path.resolve(__dirname, file), 'utf8')) as { version: string }).version;

describe('version', () => {
  it('is the same in the code, the packages and the changelog', () => {
    expect(read('../package.json')).toBe(VERSION);
    expect(read('../../web/package.json')).toBe(VERSION);
    expect(read('../../../package.json')).toBe(VERSION);
    expect(fs.readFileSync(path.resolve(__dirname, '../../../CHANGELOG.md'), 'utf8')).toContain(`## [${VERSION}]`);
  });
});
